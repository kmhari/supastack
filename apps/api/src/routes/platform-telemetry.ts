/**
 * Studio's Logs page on the telemetry store (docs/traces.md):
 *
 *   GET|POST /platform/projects/:ref/analytics/endpoints/logs.all.otel
 *   GET|POST /platform/projects/:ref/analytics/endpoints/logs.all
 *     Runs Studio's ClickHouse SQL over the project's `logs` table.
 *   GET|POST /v1/projects/:ref/analytics/endpoints/logs
 *     The same query through the Management API (`v1-get-project-logs`,
 *     `v1-post-project-logs`) — what the MCP `query_logs` tool calls.
 *   GET /v2/projects/:ref/analytics/traces/:trace_id
 *     The spans of one trace, for the Trace tab (`enableTracesWaterfall` flag).
 */
import { db, schema } from '@supastack/db';
import { errors } from '@supastack/shared';
import { eq } from 'drizzle-orm';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  RouteHandlerMethod,
} from 'fastify';
import { z } from 'zod';
import {
  queryTelemetry,
  TelemetryQueryError,
  TelemetryUnavailableError,
} from '../services/telemetry-query.js';

const isoDate = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));

// Studio's log pages send an open end as `iso_timestamp_end=`: empty means "not set"
const optionalIsoDate = z.preprocess((v) => (v === '' ? undefined : v), isoDate.optional());

const LogsQuery = z.object({
  sql: z.string().trim().min(1).max(100_000),
  iso_timestamp_start: optionalIsoDate,
  iso_timestamp_end: optionalIsoDate,
});

const SPANS_SQL = `SELECT span_id, parent_span_id, service_name, span_name, span_kind, status_code,
  start_time, duration_ns, span_attributes
FROM spans WHERE trace_id = {trace_id:String} ORDER BY start_time LIMIT 2000`;

/** One `spans` row in the shape of the Management API's `v2-get-trace`. */
export function toSpan(row: Record<string, unknown>) {
  return {
    type: 'span' as const,
    id: String(row.span_id),
    attributes: {
      // Studio also reads the span's own attributes (http.route, url.path, …) from here
      ...((row.span_attributes as Record<string, string> | null) ?? {}),
      parent_span_id: row.parent_span_id ? String(row.parent_span_id) : null,
      service_name: String(row.service_name ?? ''),
      span_name: String(row.span_name ?? ''),
      span_kind: String(row.span_kind ?? ''),
      status_code: String(row.status_code ?? ''),
      // ClickHouse prints `2026-01-02 03:04:05.123456789` in UTC; Studio wants ISO
      start_time: `${String(row.start_time).replace(' ', 'T')}Z`,
      duration_ns: Number(row.duration_ns),
    },
  };
}

async function authorizeProjectRead(
  app: FastifyInstance,
  req: FastifyRequest,
  ref: string,
): Promise<void> {
  app.requireAuth(req);
  const [row] = await db()
    .select({ orgId: schema.supabaseInstances.orgId })
    .from(schema.supabaseInstances)
    .where(eq(schema.supabaseInstances.ref, ref))
    .limit(1);
  if (!row) throw errors.notFound('project not found');
  await app.authorizeOrg(req, 'instance.read', row.orgId);
}

export const platformTelemetryRoutes: FastifyPluginAsync = async (app) => {
  const logsHandler: RouteHandlerMethod = async (req, reply) => {
    const { ref } = req.params as { ref: string };
    await authorizeProjectRead(app, req, ref);
    const parsed = LogsQuery.safeParse((req.method === 'GET' ? req.query : req.body) ?? {});
    // Studio reads `error` from the body, and `message` when the status is not 2xx
    const fail = (status: number, message: string) =>
      reply.status(status).send({
        message,
        error: { code: status, errors: [], message, status: 'ERROR' },
      });
    if (!parsed.success) {
      return fail(400, 'expected { sql, iso_timestamp_start?, iso_timestamp_end? }');
    }
    try {
      const result = await queryTelemetry(ref, parsed.data.sql, {
        logsWindow: {
          start: parsed.data.iso_timestamp_start,
          end: parsed.data.iso_timestamp_end,
        },
      });
      // Studio's route answers a POST with 201; the Management API declares 200 for both verbs
      const created = req.method === 'POST' && req.url.startsWith('/platform/');
      return reply.status(created ? 201 : 200).send({ result });
    } catch (err) {
      if (err instanceof TelemetryQueryError) return fail(400, err.message);
      if (err instanceof TelemetryUnavailableError) {
        req.log.warn({ ref, err: err.message }, 'telemetry store unavailable');
        return fail(503, 'Logs are not available for this project yet');
      }
      throw err;
    }
  };
  for (const url of [
    '/platform/projects/:ref/analytics/endpoints/logs.all.otel',
    // what Studio calls with the otel flags off: same store, so it must send ClickHouse SQL
    '/platform/projects/:ref/analytics/endpoints/logs.all',
    '/v1/projects/:ref/analytics/endpoints/logs',
  ]) {
    app.route({ method: ['GET', 'POST'], url, handler: logsHandler });
  }

  app.get<{ Params: { ref: string; trace_id: string } }>(
    '/v2/projects/:ref/analytics/traces/:trace_id',
    async (req) => {
      const { ref, trace_id } = req.params;
      await authorizeProjectRead(app, req, ref);
      // The contract declares 200/401/403/429 only: an unknown or malformed id,
      // or a store that cannot answer, is an empty trace.
      const reply = (rows: Record<string, unknown>[]) => ({
        data: rows.map(toSpan),
        meta: { partial: true as const },
      });
      if (!/^[0-9a-f]{32}$/i.test(trace_id)) return reply([]);
      try {
        return reply(
          await queryTelemetry(ref, SPANS_SQL, { params: { trace_id: trace_id.toLowerCase() } }),
        );
      } catch (err) {
        req.log.warn({ ref, err: (err as Error).message }, 'trace lookup failed');
        return reply([]);
      }
    },
  );
};
