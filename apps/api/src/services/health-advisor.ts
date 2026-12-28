/**
 * Health advisor rules (Studio: Advisors > Health). Upstream's rules run on
 * Supabase's own servers and are not published, so the thresholds here are
 * ours. Pure: the route fetches the inputs, this decides.
 */
import type { ContainerSnapshot } from '@supastack/docker-control';

const DOCS = 'https://supabase.com/docs/guides/observability/advisors';

/** Every name upstream's contract allows in a request (api-v2.d.ts, v2-run-project-advisors). */
export const ADVISOR_LINT_NAMES = [
  'unindexed_foreign_keys',
  'auth_users_exposed',
  'auth_rls_initplan',
  'no_primary_key',
  'unused_index',
  'multiple_permissive_policies',
  'policy_exists_rls_disabled',
  'rls_enabled_no_policy',
  'duplicate_index',
  'security_definer_view',
  'function_search_path_mutable',
  'rls_disabled_in_public',
  'extension_in_public',
  'rls_references_user_metadata',
  'materialized_view_in_api',
  'foreign_table_in_api',
  'unsupported_reg_types',
  'auth_otp_long_expiry',
  'auth_otp_short_length',
  'ssl_not_enforced',
  'log_connections_not_enabled',
  'network_restrictions_not_set',
  'password_requirements_min_length',
  'pitr_not_enabled',
  'auth_leaked_password_protection',
  'auth_insufficient_mfa_options',
  'auth_password_policy_missing',
  'leaked_service_key',
  'no_backup_admin',
  'vulnerable_postgres_version',
  'db_not_reachable',
  'db_connection_failing',
  'db_connection_limit_reached',
  'instance_telemetry_lost',
  'instance_db_down',
  'instance_alert_firing',
  'log_data_api_error_rate_high',
  'log_auth_error_rate_high',
  'log_storage_error_rate_high',
  'log_edge_function_error_rate_high',
  'realtime_authorization_timeouts',
  'realtime_postgres_changes_spike',
  'realtime_concurrent_users_near_limit',
] as const;
export type AdvisorLintName = (typeof ADVISOR_LINT_NAMES)[number];

export type HealthGroup = 'containers' | 'pg' | 'logs';
const ERROR_RATE_PATHS = {
  log_data_api_error_rate_high: { prefix: '/rest/v1', entity: 'Data API' },
  log_auth_error_rate_high: { prefix: '/auth/v1', entity: 'Auth' },
  log_storage_error_rate_high: { prefix: '/storage/v1', entity: 'Storage' },
  log_edge_function_error_rate_high: { prefix: '/functions/v1', entity: 'Edge Functions' },
} as const;

/** Which input each check we can evaluate needs. Any other name is "unavailable". */
export const HEALTH_CHECK_GROUP: Partial<Record<AdvisorLintName, HealthGroup>> = {
  instance_db_down: 'containers',
  instance_alert_firing: 'containers',
  db_not_reachable: 'pg',
  db_connection_limit_reached: 'pg',
  log_data_api_error_rate_high: 'logs',
  log_auth_error_rate_high: 'logs',
  log_storage_error_rate_high: 'logs',
  log_edge_function_error_rate_high: 'logs',
};

export const CONNECTION_LIMIT_RATIO = 0.9;
export const ERROR_RATE_MIN_REQUESTS = 20;
export const ERROR_RATE_THRESHOLD = 0.1;
export const ERROR_RATE_WINDOW_MINUTES = 60;

export type PgProbe =
  | { ok: true; connections: number; maxConnections: number }
  | { ok: false; tooManyConnections: boolean; message: string };
export interface GatewayRequest {
  status: number;
  path: string;
}
/** `null` = that input could not be fetched (or was not asked for). */
export interface HealthInputs {
  containers: ContainerSnapshot[] | null;
  pg: PgProbe | null;
  logs: GatewayRequest[] | null;
}

export interface AdvisorLint {
  name: AdvisorLintName | 'project_not_active' | 'advisor_check_unavailable';
  title: string;
  level: 'ERROR' | 'WARN' | 'INFO';
  facing: 'EXTERNAL';
  categories: ['HEALTH'];
  description: string;
  detail: string;
  remediation: string;
  metadata: { type: 'health'; entity: string };
  cache_key: string;
  observed_at: string;
}

function lint(
  name: AdvisorLint['name'],
  level: AdvisorLint['level'],
  title: string,
  entity: string,
  description: string,
  detail: string,
  now: Date,
  cacheKey: string = name,
): AdvisorLint {
  return {
    name,
    title,
    level,
    facing: 'EXTERNAL',
    categories: ['HEALTH'],
    description,
    detail,
    remediation: DOCS,
    metadata: { type: 'health', entity },
    cache_key: cacheKey,
    observed_at: now.toISOString(),
  };
}

export function unavailable(name: AdvisorLintName, now: Date): AdvisorLint {
  return lint(
    'advisor_check_unavailable',
    'INFO',
    'Check unavailable',
    'Advisor',
    'This check could not be evaluated on this installation.',
    `No data for \`${name}\`.`,
    now,
    `advisor_check_unavailable:${name}`,
  );
}

export function projectNotActive(now: Date): AdvisorLint {
  return lint(
    'project_not_active',
    'INFO',
    'Project is not active',
    'Project',
    'Health checks run only on a running project.',
    'The project is paused or not running.',
    now,
  );
}

const down = (c: ContainerSnapshot) => c.state !== 'running' || c.health === 'unhealthy';

/** One finding per requested check that fails; `advisor_check_unavailable` where we cannot tell. */
export function evaluateHealth(
  names: readonly AdvisorLintName[],
  inputs: HealthInputs,
  now: Date = new Date(),
): AdvisorLint[] {
  const out: AdvisorLint[] = [];
  const db = inputs.containers?.find((c) => c.service === 'db');
  const dbDown = inputs.containers ? !db || down(db) : false;

  for (const name of new Set(names)) {
    const group = HEALTH_CHECK_GROUP[name];
    if (!group || inputs[group] === null) {
      out.push(unavailable(name, now));
      continue;
    }

    if (name === 'instance_db_down' && dbDown) {
      out.push(
        lint(
          name,
          'ERROR',
          'Database process is down',
          'Database',
          "The project's Postgres container is not running or is failing its health check.",
          db
            ? `Container \`${db.name}\` is ${db.state} (${db.health}).`
            : 'No db container exists.',
          now,
        ),
      );
    }

    if (name === 'instance_alert_firing') {
      const failing = inputs.containers!.filter((c) => c.service !== 'db' && down(c));
      if (failing.length) {
        out.push(
          lint(
            name,
            'WARN',
            'Infrastructure alerts firing',
            'Infrastructure',
            'One or more of the project services is not running or is failing its health check.',
            failing.map((c) => `\`${c.service}\` is ${c.state} (${c.health})`).join(', '),
            now,
          ),
        );
      }
    }

    const pg = inputs.pg;
    // a down container is reported once, as instance_db_down
    if (name === 'db_not_reachable' && pg && !pg.ok && !pg.tooManyConnections && !dbDown) {
      out.push(
        lint(
          name,
          'ERROR',
          'Database not usable',
          'Database',
          'The database container is running but a connection could not be opened.',
          pg.message,
          now,
        ),
      );
    }

    if (name === 'db_connection_limit_reached' && pg) {
      const full = pg.ok
        ? pg.connections >= pg.maxConnections * CONNECTION_LIMIT_RATIO
        : pg.tooManyConnections;
      if (full) {
        out.push(
          lint(
            name,
            'WARN',
            'Database connection limit reached',
            'Database',
            `Open connections are at or above ${CONNECTION_LIMIT_RATIO * 100}% of max_connections.`,
            pg.ok
              ? `${pg.connections} of ${pg.maxConnections} connections are in use.`
              : 'Postgres refused a new connection: too many clients.',
            now,
          ),
        );
      }
    }

    if (name in ERROR_RATE_PATHS) {
      const { prefix, entity } = ERROR_RATE_PATHS[name as keyof typeof ERROR_RATE_PATHS];
      const requests = inputs.logs!.filter((r) => r.path.startsWith(prefix));
      const errors = requests.filter((r) => r.status >= 500).length;
      if (
        requests.length >= ERROR_RATE_MIN_REQUESTS &&
        errors / requests.length >= ERROR_RATE_THRESHOLD
      ) {
        out.push(
          lint(
            name,
            'WARN',
            `${entity} error rate is persistently high`,
            entity,
            `At least ${ERROR_RATE_THRESHOLD * 100}% of requests to \`${prefix}\` answered with a 5xx status in the last ${ERROR_RATE_WINDOW_MINUTES} minutes.`,
            `${errors} of ${requests.length} requests failed.`,
            now,
          ),
        );
      }
    }
  }
  return out;
}
