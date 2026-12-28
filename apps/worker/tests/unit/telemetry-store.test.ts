import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; user: string; key: string; body: string }>,
  failOn: null as null | RegExp,
}));
vi.mock('undici', () => ({
  fetch: vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    h.calls.push({
      url,
      user: init.headers['X-ClickHouse-User']!,
      key: init.headers['X-ClickHouse-Key']!,
      body: init.body,
    });
    const failed = h.failOn?.test(init.body) ?? false;
    return {
      ok: !failed,
      status: failed ? 500 : 200,
      headers: { get: () => (failed ? '62' : null) },
      text: async () => (failed ? `Code: 62. Syntax error near ${init.body}` : ''),
    };
  }),
}));

import {
  dropTelemetryStore,
  ensureTelemetryStore,
  TELEMETRY_VECTOR_ENDPOINT,
} from '../../src/services/telemetry-store.js';

const REF = 'abcdefghijklmnopqrst';

beforeEach(() => {
  h.calls.length = 0;
  h.failOn = null;
  process.env.CLICKHOUSE_URL = 'http://clickhouse:8123';
  process.env.CLICKHOUSE_PASSWORD = 'admin-secret';
});
afterEach(() => {
  delete process.env.CLICKHOUSE_URL;
  delete process.env.CLICKHOUSE_PASSWORD;
});

describe('ensureTelemetryStore', () => {
  it('happy: creates the database, both tables and both logins as the admin, and returns the writer', async () => {
    const writer = await ensureTelemetryStore(REF);
    expect(writer).toMatchObject({
      endpoint: TELEMETRY_VECTOR_ENDPOINT,
      database: `p_${REF}`,
      user: `p_${REF}_w`,
    });
    expect(writer!.password).toMatch(/^[0-9a-f]{64}$/);
    expect(h.calls.every((c) => c.user === 'default' && c.key === 'admin-secret')).toBe(true);
    const sql = h.calls.map((c) => c.body.replace(/\s+/g, ' '));
    expect(sql[0]).toBe(`CREATE DATABASE IF NOT EXISTS p_${REF}`);
    expect(sql.some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS p_${REF}.logs`))).toBe(true);
    expect(sql.some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS p_${REF}.spans`))).toBe(true);
    expect(sql).toContain(`GRANT INSERT ON p_${REF}.* TO p_${REF}_w`);
    expect(sql).toContain(`GRANT SELECT ON p_${REF}.* TO p_${REF}_r`);
    // the reader is capped and read-only; the writer gets no SELECT
    expect(sql.find((s) => s.includes(`USER OR REPLACE p_${REF}_r`))).toContain(
      "SETTINGS PROFILE 'supastack_reader'",
    );
    expect(sql.find((s) => s.includes('SETTINGS PROFILE IF NOT EXISTS'))).toContain('readonly = 2');
    expect(sql.filter((s) => s.startsWith('GRANT')).join(' ')).not.toMatch(/ALL|SELECT ON \*/);
  });

  it('happy: with no store configured it does nothing and returns null', async () => {
    delete process.env.CLICKHOUSE_PASSWORD;
    expect(await ensureTelemetryStore(REF)).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it('sad: a refused statement stops the run and the error holds no password', async () => {
    h.failOn = /CREATE USER/;
    const err = await ensureTelemetryStore(REF).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('telemetry store: CREATE USER OR failed (code 62)');
    expect(h.calls.some((c) => c.body.startsWith('GRANT'))).toBe(false);
  });

  it('sad: a ref that is not a plain identifier never reaches the store', async () => {
    await expect(ensureTelemetryStore('x; DROP DATABASE default')).rejects.toThrow(
      /bad project ref/,
    );
    expect(h.calls).toHaveLength(0);
  });
});

describe('dropTelemetryStore', () => {
  it('happy: drops the database and both logins', async () => {
    await dropTelemetryStore(REF);
    expect(h.calls.map((c) => c.body)).toEqual([
      `DROP DATABASE IF EXISTS p_${REF}`,
      `DROP USER IF EXISTS p_${REF}_w`,
      `DROP USER IF EXISTS p_${REF}_r`,
    ]);
  });

  it('sad: a store error is thrown for the caller to log', async () => {
    h.failOn = /DROP DATABASE/;
    await expect(dropTelemetryStore(REF)).rejects.toThrow('DROP DATABASE IF failed');
  });
});
