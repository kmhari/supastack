/**
 * Per-project logins for the telemetry store (ClickHouse): one database per
 * project, a writer that can only INSERT (the project's vector) and a reader
 * that can only SELECT (the api, running Studio's SQL). Derived from the
 * store's admin password so nothing extra is stored, and a master-key rekey
 * leaves them alone.
 */
import { createHmac } from 'node:crypto';

export interface TelemetryCredentials {
  database: string;
  writer: { user: string; password: string };
  reader: { user: string; password: string };
}

export function telemetryCredentials(secret: string, ref: string): TelemetryCredentials {
  // the names go into DDL unquoted
  if (!/^[a-z0-9]{1,40}$/.test(ref)) throw new Error('telemetryCredentials: bad project ref');
  if (!secret) throw new Error('telemetryCredentials: empty secret');
  const password = (role: string) =>
    createHmac('sha256', secret).update(`supastack-telemetry-v1:${ref}:${role}`).digest('hex');
  return {
    database: `p_${ref}`,
    writer: { user: `p_${ref}_w`, password: password('w') },
    reader: { user: `p_${ref}_r`, password: password('r') },
  };
}
