import { errors } from '@supastack/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ project: null as null | { orgId: string } }));
vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (h.project ? [h.project] : []) }) }),
    }),
  }),
  schema: { supabaseInstances: {} },
}));

import { platformTelemetryRoutes, toSpan } from '../../src/routes/platform-telemetry.js';

const REF = 'abcdefghijklmnopqrst';
const LOGS = `/platform/projects/${REF}/analytics/endpoints/logs.all.otel`;
const TRACE_ID = '047270a19c87c7120a98a82effafade6';
const TRACE = `/v2/projects/${REF}/analytics/traces/${TRACE_ID}`;

let auth: 'member' | 'anonymous' | 'outsider';
let app: FastifyInstance;
const store = vi.fn();
/** What the store answers: rows, or a ClickHouse error with its exception code. */
const answer = (rows: unknown[]) =>
  store.mockResolvedValue(new Response(JSON.stringify({ data: rows }), { status: 200 }));
const refuse = (status: number, code: string, text: string) =>
  store.mockResolvedValue(
    new Response(text, { status, headers: { 'x-clickhouse-exception-code': code } }),
  );
const sent = () => {
  const [url, init] = store.mock.calls[0] as [
    URL,
    { headers: Record<string, string>; body: string },
  ];
  return { url, headers: init.headers, sql: init.body };
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', store);
  process.env.CLICKHOUSE_URL = 'http://clickhouse:8123';
  process.env.CLICKHOUSE_PASSWORD = 'admin-secret';
  auth = 'member';
  h.project = { orgId: 'org-1' };
  answer([]);
  app = Fastify();
  app.decorate('requireAuth', () => {
    if (auth === 'anonymous') throw errors.unauthenticated();
    return { id: 'user-1', email: 'user@example.test', role: 'owner' as const };
  });
  app.decorate('authorizeOrg', async () => {
    if (auth === 'outsider') throw errors.forbidden('not a member');
    return 'owner' as const;
  });
  await app.register(platformTelemetryRoutes);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CLICKHOUSE_URL;
  delete process.env.CLICKHOUSE_PASSWORD;
});

describe('logs.all.otel', () => {
  const body = {
    sql: 'SELECT id FROM logs ORDER BY timestamp DESC LIMIT 50',
    iso_timestamp_start: '2026-12-28T06:00:00.000Z',
    iso_timestamp_end: '2026-12-28T07:00:00.000Z',
  };

  it("happy: POST runs the SQL as the project's reader, inside the time window", async () => {
    answer([{ id: 'a' }, { id: 'b' }]);
    const res = await app.inject({ method: 'POST', url: LOGS, payload: body });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ result: [{ id: 'a' }, { id: 'b' }] });
    const { url, headers, sql } = sent();
    expect(sql).toBe(body.sql);
    expect(url.searchParams.get('database')).toBe(`p_${REF}`);
    expect(headers['X-ClickHouse-User']).toBe(`p_${REF}_r`);
    expect(headers['X-ClickHouse-Key']).not.toBe('admin-secret');
    expect(url.searchParams.get('additional_table_filters')).toBe(
      `{'p_${REF}.logs':'timestamp >= fromUnixTimestamp64Milli(${Date.parse(body.iso_timestamp_start)})` +
        ` AND timestamp <= fromUnixTimestamp64Milli(${Date.parse(body.iso_timestamp_end)})'}`,
    );
  });

  it('happy: GET takes the same fields from the query string and answers 200', async () => {
    const res = await app.inject({ method: 'GET', url: LOGS, query: { sql: 'SELECT 1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: [] });
    expect(sent().url.searchParams.has('additional_table_filters')).toBe(false);
  });

  it('happy: an empty timestamp, as the log pages send for an open end, means "not set"', async () => {
    const res = await app.inject({
      method: 'GET',
      url: LOGS,
      query: {
        sql: 'SELECT 1',
        iso_timestamp_start: body.iso_timestamp_start,
        iso_timestamp_end: '',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(sent().url.searchParams.get('additional_table_filters')).toBe(
      `{'p_${REF}.logs':'timestamp >= fromUnixTimestamp64Milli(${Date.parse(body.iso_timestamp_start)})'}`,
    );
  });

  it('sad: no SQL or a bad timestamp is a 400 and never reaches the store', async () => {
    for (const payload of [
      {},
      { sql: '  ' },
      { sql: 'SELECT 1', iso_timestamp_start: "x' OR 1" },
    ]) {
      const res = await app.inject({ method: 'POST', url: LOGS, payload });
      expect(res.statusCode).toBe(400);
    }
    expect(store).not.toHaveBeenCalled();
  });

  it("sad: SQL the store refuses is a 400 carrying the store's message", async () => {
    refuse(400, '62', 'Code: 62. DB::Exception: Syntax error: failed at position 8');
    const res = await app.inject({ method: 'POST', url: LOGS, payload: { sql: 'SELEC 1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Syntax error');
    expect(res.json().message).toContain('Syntax error');
  });

  it("sad: the store's JSON error body is reduced to its exception text", async () => {
    refuse(
      403,
      '497',
      JSON.stringify({
        meta: [],
        data: [],
        rows: 0,
        exception: 'Code: 497. Not enough privileges',
      }),
    );
    const res = await app.inject({ method: 'POST', url: LOGS, payload: { sql: 'SELECT 1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe('Code: 497. Not enough privileges');
  });

  it("sad: SQL naming a database that does not exist is the caller's error, not a missing store", async () => {
    refuse(404, '81', 'Code: 81. DB::Exception: Database p_other does not exist');
    const res = await app.inject({
      method: 'POST',
      url: LOGS,
      payload: { sql: 'SELECT 1 FROM p_other.logs' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('sad: a project with no store, or a store that is down or off, is a 503', async () => {
    refuse(403, '516', 'Code: 516. Authentication failed');
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(503);
    store.mockRejectedValue(new Error('connect ECONNREFUSED'));
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(503);
    delete process.env.CLICKHOUSE_PASSWORD;
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(503);
  });

  it('sad: no session is a 401, another organization a 403, an unknown project a 404', async () => {
    auth = 'anonymous';
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(401);
    auth = 'outsider';
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(403);
    auth = 'member';
    h.project = null;
    expect((await app.inject({ method: 'POST', url: LOGS, payload: body })).statusCode).toBe(404);
    expect(store).not.toHaveBeenCalled();
  });
});

describe('logs.all on /platform', () => {
  const url = `/platform/projects/${REF}/analytics/endpoints/logs.all`;

  it('happy: runs ClickHouse SQL on the same store as logs.all.otel', async () => {
    answer([{ id: 'a' }]);
    const res = await app.inject({ method: 'GET', url, query: { sql: 'select id from logs' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: [{ id: 'a' }] });
    expect(sent().url.searchParams.get('database')).toBe(`p_${REF}`);
  });

  it('sad: SQL in another dialect comes back as a 400 with the reason, never as empty', async () => {
    refuse(400, '62', 'Code: 62. DB::Exception: Syntax error');
    const res = await app.inject({
      method: 'GET',
      url,
      query: { sql: 'select t.id from edge_logs t cross join unnest(t.metadata) as m' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Syntax error');
  });
});

describe('GET|POST /v1/projects/:ref/analytics/endpoints/logs', () => {
  const V1_LOGS = `/v1/projects/${REF}/analytics/endpoints/logs`;
  // the query the MCP `get_logs`/`query_logs` tools send for the api service
  const sql = "select id, timestamp, event_message from logs where source = 'edge_logs' limit 100";

  it("happy: GET runs the SQL as the project's reader and answers { result }", async () => {
    answer([{ id: 'a' }]);
    const res = await app.inject({
      method: 'GET',
      url: V1_LOGS,
      query: { sql, iso_timestamp_start: '2026-12-28T06:00:00.000Z' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: [{ id: 'a' }] });
    const { url, headers } = sent();
    expect(sent().sql).toBe(sql);
    expect(url.searchParams.get('database')).toBe(`p_${REF}`);
    expect(headers['X-ClickHouse-User']).toBe(`p_${REF}_r`);
  });

  it('happy: POST answers 200, as the Management API declares', async () => {
    const res = await app.inject({ method: 'POST', url: V1_LOGS, payload: { sql } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: [] });
  });

  it('sad: no SQL is a 400, a refused query a 400, a project with no store a 503', async () => {
    expect((await app.inject({ method: 'GET', url: V1_LOGS })).statusCode).toBe(400);
    expect(store).not.toHaveBeenCalled();
    refuse(400, '62', 'Code: 62. DB::Exception: Syntax error');
    const bad = await app.inject({ method: 'GET', url: V1_LOGS, query: { sql: 'SELEC 1' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toContain('Syntax error');
    refuse(403, '516', 'Code: 516. Authentication failed');
    expect((await app.inject({ method: 'GET', url: V1_LOGS, query: { sql } })).statusCode).toBe(
      503,
    );
  });

  it('sad: no session is a 401, another organization a 403, an unknown project a 404', async () => {
    auth = 'anonymous';
    expect((await app.inject({ method: 'GET', url: V1_LOGS, query: { sql } })).statusCode).toBe(
      401,
    );
    auth = 'outsider';
    expect((await app.inject({ method: 'GET', url: V1_LOGS, query: { sql } })).statusCode).toBe(
      403,
    );
    auth = 'member';
    h.project = null;
    expect((await app.inject({ method: 'GET', url: V1_LOGS, query: { sql } })).statusCode).toBe(
      404,
    );
    expect(store).not.toHaveBeenCalled();
  });
});

describe('GET /v2/projects/:ref/analytics/traces/:trace_id', () => {
  const row = {
    span_id: '6be5e6b5ac501448',
    parent_span_id: '',
    service_name: 'kong',
    span_name: 'kong',
    span_kind: 'server',
    status_code: 'unset',
    start_time: '2026-12-28 06:10:45.407018424',
    duration_ns: 9543680,
    span_attributes: { 'http.route': '/auth/v1/signup' },
  };

  it('happy: answers the spans in the v2 shape, with the id bound as a parameter', async () => {
    answer([row, { ...row, span_id: 'child', parent_span_id: row.span_id, service_name: 'auth' }]);
    // an upper-case id is the same trace
    const res = await app.inject({
      method: 'GET',
      url: `/v2/projects/${REF}/analytics/traces/${TRACE_ID.toUpperCase()}`,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.meta).toEqual({ partial: true });
    expect(json.data[0]).toEqual({
      type: 'span',
      id: '6be5e6b5ac501448',
      attributes: {
        'http.route': '/auth/v1/signup',
        parent_span_id: null,
        service_name: 'kong',
        span_name: 'kong',
        span_kind: 'server',
        status_code: 'unset',
        start_time: '2026-12-28T06:10:45.407018424Z',
        duration_ns: 9543680,
      },
    });
    expect(json.data[1].attributes.parent_span_id).toBe('6be5e6b5ac501448');
    const { url, sql } = sent();
    expect(url.searchParams.get('param_trace_id')).toBe(TRACE_ID);
    expect(sql).toContain('{trace_id:String}');
    expect(sql).not.toContain(TRACE_ID);
  });

  it('happy: a span attribute cannot overwrite a fixed field', () => {
    const span = toSpan({ ...row, span_attributes: { span_name: 'spoofed', duration_ns: '1' } });
    expect(span.attributes.span_name).toBe('kong');
    expect(span.attributes.duration_ns).toBe(9543680);
  });

  it('sad: a malformed trace id is an empty trace and never reaches the store', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v2/projects/${REF}/analytics/traces/not-a-trace-id`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], meta: { partial: true } });
    expect(store).not.toHaveBeenCalled();
  });

  it('sad: a store that cannot answer is an empty trace, not a 5xx', async () => {
    store.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const res = await app.inject({ method: 'GET', url: TRACE });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], meta: { partial: true } });
  });

  it('sad: no session is a 401, another organization a 403, an unknown project a 404', async () => {
    auth = 'anonymous';
    expect((await app.inject({ method: 'GET', url: TRACE })).statusCode).toBe(401);
    auth = 'outsider';
    expect((await app.inject({ method: 'GET', url: TRACE })).statusCode).toBe(403);
    auth = 'member';
    h.project = null;
    expect((await app.inject({ method: 'GET', url: TRACE })).statusCode).toBe(404);
    expect(store).not.toHaveBeenCalled();
  });
});
