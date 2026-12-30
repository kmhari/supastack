import { errors } from '@supastack/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  project: null as null | { orgId: string; status: string; logDebugMode: string },
  composePs: vi.fn(),
  queryLogs: vi.fn(),
  pgRows: vi.fn(),
}));
vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (h.project ? [h.project] : []) }) }),
    }),
  }),
  schema: { supabaseInstances: {} },
}));
vi.mock('@supastack/docker-control', () => ({ composePs: h.composePs }));
vi.mock('../../src/services/telemetry-query.js', () => ({ queryTelemetry: h.queryLogs }));
vi.mock('../../src/services/per-instance-pg.js', () => {
  class PerInstancePgConnectError extends Error {}
  return {
    PerInstancePgConnectError,
    withPerInstancePg: async (_ref: string, fn: (c: unknown) => unknown) =>
      fn({ query: async () => ({ rows: await h.pgRows() }) }),
  };
});

import { v2AdvisorsRoutes } from '../../src/routes/v2-advisors.js';

const REF = 'abcdefghijklmnopqrst';
const URL = `/v2/projects/${REF}/advisors/run`;
const up = (service: string) => ({ name: service, service, state: 'running', health: 'healthy' });
const doc = (...names: string[]) => ({
  data: { type: 'project_advisors', attributes: { lints: names.map((name) => ({ name })) } },
});
let auth: 'member' | 'anonymous' | 'outsider';
let app: FastifyInstance;
const run = (payload: unknown) =>
  app.inject({ method: 'POST', url: URL, payload: payload as object });
const lintNames = (res: { json: () => any }) =>
  res.json().data.attributes.lints.map((l: any) => l.name);

beforeEach(async () => {
  vi.clearAllMocks();
  auth = 'member';
  h.project = { orgId: 'org-1', status: 'running', logDebugMode: 'all' };
  h.composePs.mockResolvedValue([up('db'), up('kong')]);
  h.queryLogs.mockResolvedValue([]);
  h.pgRows.mockResolvedValue([{ connections: 5, max_connections: 100 }]);
  app = Fastify();
  app.decorate('requireAuth', () => {
    if (auth === 'anonymous') throw errors.unauthenticated();
    return { id: 'user-1', email: 'user@example.test', role: 'owner' as const };
  });
  app.decorate('authorizeOrg', async () => {
    if (auth === 'outsider') throw errors.forbidden('not a member');
    return 'owner' as const;
  });
  await app.register(v2AdvisorsRoutes);
});

describe('POST /v2/projects/:ref/advisors/run', () => {
  it('happy: a healthy project answers the JSON:API envelope with no lints', async () => {
    const res = await run(
      doc('instance_db_down', 'db_connection_limit_reached', 'log_auth_error_rate_high'),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { type: 'project_advisors', attributes: { lints: [] } } });
  });

  it('happy: failing inputs come back as findings', async () => {
    h.composePs.mockResolvedValue([{ ...up('db'), state: 'exited' }]);
    // the store prints map values as strings
    h.queryLogs.mockResolvedValue(
      Array.from({ length: 30 }, () => ({ status_code: '503', path: '/auth/v1/token' })),
    );
    const res = await run(doc('instance_db_down', 'log_auth_error_rate_high'));
    expect(lintNames(res)).toEqual(['instance_db_down', 'log_auth_error_rate_high']);
    // read from the project's gateway rows in the telemetry store
    expect(h.queryLogs).toHaveBeenCalledWith(REF, expect.stringContaining("source = 'edge_logs'"));
  });

  it('happy: only the inputs the requested checks need are fetched', async () => {
    await run(doc('instance_db_down'));
    expect(h.composePs).toHaveBeenCalledTimes(1);
    expect(h.queryLogs).not.toHaveBeenCalled();
    expect(h.pgRows).not.toHaveBeenCalled();
  });

  it('happy: a paused project answers project_not_active and probes nothing', async () => {
    h.project!.status = 'paused';
    const res = await run(doc('instance_db_down'));
    expect(res.statusCode).toBe(200);
    expect(lintNames(res)).toEqual(['project_not_active']);
    expect(h.composePs).not.toHaveBeenCalled();
  });

  it('sad: an input that cannot be fetched is "unavailable", never a 5xx', async () => {
    h.composePs.mockRejectedValue(new Error('docker socket gone'));
    h.queryLogs.mockRejectedValue(new Error('this project has no telemetry store'));
    const res = await run(doc('instance_db_down', 'log_auth_error_rate_high'));
    expect(res.statusCode).toBe(200);
    expect(lintNames(res)).toEqual(['advisor_check_unavailable', 'advisor_check_unavailable']);
  });

  it('sad: with errors-only logging there is no error rate to compute', async () => {
    h.project!.logDebugMode = 'errors_only';
    const res = await run(doc('log_auth_error_rate_high'));
    expect(lintNames(res)).toEqual(['advisor_check_unavailable']);
    expect(h.queryLogs).not.toHaveBeenCalled();
  });

  it('sad: a bad document or an unknown lint name is a 400', async () => {
    for (const body of [
      {},
      { data: { type: 'other', attributes: { lints: [] } } },
      doc('not_a_real_check'),
      { data: { type: 'project_advisors', attributes: { lints: 'all' } } },
    ]) {
      expect((await run(body)).statusCode).toBe(400);
    }
    expect(h.composePs).not.toHaveBeenCalled();
  });

  it('sad: no session is a 401, another organization a 403, an unknown project a 404', async () => {
    auth = 'anonymous';
    expect((await run(doc('instance_db_down'))).statusCode).toBe(401);
    auth = 'outsider';
    expect((await run(doc('instance_db_down'))).statusCode).toBe(403);
    auth = 'member';
    h.project = null;
    expect((await run(doc('instance_db_down'))).statusCode).toBe(404);
    expect(h.composePs).not.toHaveBeenCalled();
  });
});
