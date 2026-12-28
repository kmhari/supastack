/**
 * Reads a project's logs and trace spans from the telemetry store (ClickHouse).
 * Every query runs as the project's own reader login, which can only SELECT in
 * that project's database under a capped settings profile — so SQL that came
 * from the dashboard cannot reach another project or change anything.
 */
import { telemetryCredentials } from '@supastack/crypto';

/** The store is off, down, or has nothing for this project (created before the store existed). */
export class TelemetryUnavailableError extends Error {}

/** The store refused the SQL; the message is ClickHouse's own and safe to show the caller. */
export class TelemetryQueryError extends Error {}

export interface TelemetryQueryOptions {
  /** Values for `{name:Type}` placeholders in the SQL. */
  params?: Record<string, string>;
  /** Only rows of `logs` inside this time window are visible to the query. */
  logsWindow?: { start?: Date; end?: Date };
}

// 516 wrong login, 192 unknown user: the project has no store yet
const NOT_PROVISIONED = new Set(['516', '192']);

/** With a JSON output format the store answers an error as `{ ..., "exception": "…" }`. */
function exceptionText(body: string): string {
  try {
    const exception = (JSON.parse(body) as { exception?: unknown }).exception;
    if (typeof exception === 'string') return exception;
  } catch {
    // plain text
  }
  return body.trim();
}

export async function queryTelemetry(
  ref: string,
  sql: string,
  opts: TelemetryQueryOptions = {},
): Promise<Record<string, unknown>[]> {
  const base = process.env.CLICKHOUSE_URL;
  const secret = process.env.CLICKHOUSE_PASSWORD;
  if (!base || !secret) throw new TelemetryUnavailableError('telemetry store is not configured');
  const c = telemetryCredentials(secret, ref);

  const url = new URL(base);
  url.searchParams.set('database', c.database);
  url.searchParams.set('default_format', 'JSON');
  // counts as JSON numbers, not strings
  url.searchParams.set('output_format_json_quote_64bit_integers', '0');
  for (const [name, value] of Object.entries(opts.params ?? {})) {
    url.searchParams.set(`param_${name}`, value);
  }
  const bounds: string[] = [];
  if (opts.logsWindow?.start)
    bounds.push(`timestamp >= fromUnixTimestamp64Milli(${opts.logsWindow.start.getTime()})`);
  if (opts.logsWindow?.end)
    bounds.push(`timestamp <= fromUnixTimestamp64Milli(${opts.logsWindow.end.getTime()})`);
  if (bounds.length) {
    url.searchParams.set(
      'additional_table_filters',
      `{'${c.database}.logs':'${bounds.join(' AND ')}'}`,
    );
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': c.reader.user, 'X-ClickHouse-Key': c.reader.password },
      body: sql,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new TelemetryUnavailableError(`telemetry store unreachable: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    const code = res.headers.get('x-clickhouse-exception-code') ?? '';
    if (NOT_PROVISIONED.has(code)) {
      throw new TelemetryUnavailableError('this project has no telemetry store');
    }
    if (res.status >= 500 && code === '') {
      throw new TelemetryUnavailableError(`telemetry store answered ${res.status}`);
    }
    throw new TelemetryQueryError(exceptionText(text).slice(0, 2000));
  }
  return (JSON.parse(text) as { data?: Record<string, unknown>[] }).data ?? [];
}
