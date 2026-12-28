/**
 * POST /v2/projects/:ref/advisors/run — Studio's Advisors > Health page
 * (`healthAdvisor` flag). Runs only the checks asked for. A check that cannot
 * be evaluated answers `advisor_check_unavailable`, never a 5xx: the contract
 * declares 200/401/403/429 only.
 */
import { db, schema } from '@supastack/db';
import { composePs } from '@supastack/docker-control';
import { errors } from '@supastack/shared';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  ADVISOR_LINT_NAMES,
  ERROR_RATE_WINDOW_MINUTES,
  evaluateHealth,
  HEALTH_CHECK_GROUP,
  projectNotActive,
  type GatewayRequest,
  type HealthGroup,
  type PgProbe,
} from '../services/health-advisor.js';
import { queryLogs } from '../services/logflare-client.js';
import { PerInstancePgConnectError, withPerInstancePg } from '../services/per-instance-pg.js';

const Body = z.object({
  data: z.object({
    type: z.literal('project_advisors'),
    attributes: z.object({
      lints: z.array(z.object({ name: z.enum(ADVISOR_LINT_NAMES) })).max(100),
    }),
  }),
});

// shortcut: the newest 1000 gateway requests of the window, counted here, because
// the analytics SQL translator rejects GROUP BY. Enough for a rate; switch to an
// aggregate if a project outgrows it.
const GATEWAY_SQL = `select r.status_code, rq.path from edge_logs t cross join unnest(t.metadata) as m cross join unnest(m.response) as r cross join unnest(m.request) as rq where t.timestamp > timestamp_sub(current_timestamp(), interval ${ERROR_RATE_WINDOW_MINUTES} minute) order by t.timestamp desc limit 1000`;

async function probePg(ref: string): Promise<PgProbe> {
  try {
    return await withPerInstancePg(
      ref,
      async (pg) => {
        const { rows } = await pg.query(
          `select (select count(*) from pg_stat_activity)::int as connections,
                  current_setting('max_connections')::int as max_connections`,
        );
        return {
          ok: true,
          connections: rows[0].connections,
          maxConnections: rows[0].max_connections,
        };
      },
      { timeoutMs: 5000 },
    );
  } catch (err) {
    const message = (err as Error).message;
    return {
      ok: false,
      tooManyConnections:
        err instanceof PerInstancePgConnectError &&
        /too many clients|connection slots/i.test(message),
      message,
    };
  }
}

async function gatewayRequests(ref: string): Promise<GatewayRequest[]> {
  const rows = await queryLogs(ref, { sql: GATEWAY_SQL });
  return rows.map((r) => ({ status: Number(r.status_code), path: String(r.path ?? '') }));
}

export const v2AdvisorsRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Params: { ref: string } }>('/v2/projects/:ref/advisors/run', async (req) => {
    app.requireAuth(req);
    const { ref } = req.params;
    const [project] = await db()
      .select({
        orgId: schema.supabaseInstances.orgId,
        status: schema.supabaseInstances.status,
        logDebugMode: schema.supabaseInstances.logDebugMode,
      })
      .from(schema.supabaseInstances)
      .where(eq(schema.supabaseInstances.ref, ref))
      .limit(1);
    if (!project) throw errors.notFound('project not found');
    await app.authorizeOrg(req, 'advisors.run', project.orgId);

    const body = Body.safeParse(req.body);
    if (!body.success)
      throw errors.invalidInput('expected a project_advisors document with known lint names');
    const names = body.data.data.attributes.lints.map((l) => l.name);
    const now = new Date();
    const reply = (lints: unknown[]) => ({
      data: { type: 'project_advisors', attributes: { lints } },
    });
    if (project.status !== 'running') return reply([projectNotActive(now)]);

    const wanted = new Set<HealthGroup>();
    for (const name of names) {
      const group = HEALTH_CHECK_GROUP[name];
      if (group) wanted.add(group);
    }
    // a failed fetch makes its checks "unavailable"; it never fails the request
    const orNull = <T>(p: Promise<T>): Promise<T | null> =>
      p.catch((err) => {
        req.log.warn({ err, ref }, 'health advisor input unavailable');
        return null;
      });
    const [containers, pg, logs] = await Promise.all([
      wanted.has('containers')
        ? orNull(composePs({ projectName: `supastack-${ref}`, dir: '' }))
        : null,
      wanted.has('pg') ? probePg(ref) : null,
      // with errors_only the gateway log holds failures only, so there is no rate
      wanted.has('logs') && project.logDebugMode === 'all' ? orNull(gatewayRequests(ref)) : null,
    ]);
    return reply(evaluateHealth(names, { containers, pg, logs }, now));
  });
};
