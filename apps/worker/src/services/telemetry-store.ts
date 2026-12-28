/**
 * The telemetry store (control-plane ClickHouse) holds each project's logs and
 * trace spans in its own database `p_<ref>`. The worker owns the DDL; the
 * project's vector writes with the writer login and the api reads with the
 * reader login. Every statement is safe to run again.
 */
import { telemetryCredentials, type TelemetryCredentials } from '@supastack/crypto';
import { fetch } from 'undici';

/** Host name vector uses: the store's alias on the shared `supastack-telemetry` network. */
export const TELEMETRY_VECTOR_ENDPOINT = 'http://supastack-clickhouse:8123';

const READER_PROFILE = 'supastack_reader';

function config(): { url: string; password: string } | null {
  const url = process.env.CLICKHOUSE_URL;
  const password = process.env.CLICKHOUSE_PASSWORD;
  return url && password ? { url, password } : null;
}

export function telemetryDdl(c: TelemetryCredentials): string[] {
  const db = c.database;
  return [
    `CREATE DATABASE IF NOT EXISTS ${db}`,
    // the columns Studio's unified-logs SQL reads
    `CREATE TABLE IF NOT EXISTS ${db}.logs (
       id String, timestamp DateTime64(6, 'UTC'), source LowCardinality(String),
       event_message String, severity_text LowCardinality(String),
       log_attributes Map(String, String)
     ) ENGINE = MergeTree ORDER BY timestamp TTL toDateTime(timestamp) + INTERVAL 7 DAY`,
    `CREATE TABLE IF NOT EXISTS ${db}.spans (
       trace_id String, span_id String, parent_span_id String,
       service_name LowCardinality(String), span_name String,
       span_kind LowCardinality(String), status_code LowCardinality(String),
       start_time DateTime64(9, 'UTC'), duration_ns UInt64,
       span_attributes Map(String, String)
     ) ENGINE = MergeTree ORDER BY (trace_id, start_time) TTL toDateTime(start_time) + INTERVAL 3 DAY`,
    // readonly = 2: SELECT only, but per-query settings (the time-window filter) still allowed
    `CREATE SETTINGS PROFILE IF NOT EXISTS ${READER_PROFILE} SETTINGS readonly = 2,
       max_execution_time = 15 MAX 15, max_result_rows = 10000 MAX 10000,
       result_overflow_mode = 'break', max_memory_usage = 500000000 MAX 500000000`,
    `CREATE USER OR REPLACE ${c.writer.user} IDENTIFIED WITH sha256_password BY '${c.writer.password}'`,
    `GRANT INSERT ON ${db}.* TO ${c.writer.user}`,
    `CREATE USER OR REPLACE ${c.reader.user} IDENTIFIED WITH sha256_password BY '${c.reader.password}' SETTINGS PROFILE '${READER_PROFILE}'`,
    `GRANT SELECT ON ${db}.* TO ${c.reader.user}`,
  ];
}

async function run(cfg: { url: string; password: string }, statements: string[]): Promise<void> {
  for (const sql of statements) {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': 'default', 'X-ClickHouse-Key': cfg.password },
      body: sql,
      signal: AbortSignal.timeout(15_000),
    });
    await res.text();
    if (!res.ok) {
      // the statement can hold a password, so name it by its first words only
      const what = sql.split(/\s+/).slice(0, 3).join(' ');
      const code = res.headers.get('x-clickhouse-exception-code') ?? res.status;
      throw new Error(`telemetry store: ${what} failed (code ${code})`);
    }
  }
}

/**
 * Create the project's database, tables and logins. Returns the writer login
 * for vector, or null when no telemetry store is configured.
 */
export async function ensureTelemetryStore(
  ref: string,
): Promise<{ endpoint: string; database: string; user: string; password: string } | null> {
  const cfg = config();
  if (!cfg) return null;
  const c = telemetryCredentials(cfg.password, ref);
  await run(cfg, telemetryDdl(c));
  return { endpoint: TELEMETRY_VECTOR_ENDPOINT, database: c.database, ...c.writer };
}

/** Drop everything a deleted project had in the store. */
export async function dropTelemetryStore(ref: string): Promise<void> {
  const cfg = config();
  if (!cfg) return;
  const c = telemetryCredentials(cfg.password, ref);
  await run(cfg, [
    `DROP DATABASE IF EXISTS ${c.database}`,
    `DROP USER IF EXISTS ${c.writer.user}`,
    `DROP USER IF EXISTS ${c.reader.user}`,
  ]);
}
