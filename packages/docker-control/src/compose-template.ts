import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { INSTANCE_COMPOSE_FILE } from './dockerode.js';
import { HONORED_SHORT_TO_FINAL } from './config-final-names.js';
import { renderEnvFile, renderOperatorEnv } from './env-writer.js';
import { toSigningKeyEnv, type Jwk } from '@supastack/shared';

/**
 * Inputs accepted by the per-instance .env generator. Every value is typed
 * — the templater never accepts a free-form string→string map.
 */
export interface ComposeTemplateInputs {
  /** 20-char ref */
  ref: string;
  name: string;
  apex: string; // e.g., "selfbase.example.com"
  /** Allocated host ports */
  ports: {
    kong: number;
    studio: number;
    postgres: number;
    pooler: number;
    analytics: number;
    /** Host port for the per-instance db (feature 005). The top-level
     *  pg-edge-proxy in the api container connects via host.docker.internal:<port>. */
    dbDirect: number;
  };
  /** Decrypted per-instance secrets */
  secrets: {
    jwtSecret: string;
    anonKey: string;
    serviceRoleKey: string;
    postgresPassword: string;
    dashboardPassword: string;
    secretKeyBase: string;
    vaultEncKey: string;
    logflarePublicAccessToken: string;
    logflarePrivateAccessToken: string;
    pgMetaCryptoKey: string;
    s3ProtocolAccessKeyId: string;
    s3ProtocolAccessKeySecret: string;
    minioRootPassword: string;
    /** Gateway key for publishable/secret API keys; absent on older projects. */
    gateway?: {
      publicJwk: Jwk;
      anonKey: string;
      serviceRoleKey: string;
    };
  };
  config: {
    enableSignup: boolean;
    jwtExpirySec: number;
  };
  /** Optional SMTP config from create-time form */
  smtp?: {
    host: string;
    port: number;
    user: string;
    password: string;
  };
  /**
   * Writer login for this project's database in the telemetry store. Vector sends
   * logs and trace spans there and nowhere else, so a stack cannot be written
   * without it.
   */
  telemetry: VectorTelemetry;
  /** Path to the vendored supabase template directory */
  templateDir: string;
  /** Output directory where the per-instance compose stack will live */
  outDir: string;
}

/**
 * Generate the per-instance .env from a typed input struct. Strict checks:
 *  - every variable referenced in the upstream `.env.example` MUST be present
 *  - EVERY value — not only the generated secrets — passes the shared env
 *    safety rule via the unified writer, and the rendered file is parsed back
 *    to confirm it delivers exactly the pairs it was given (feature 121,
 *    FR-001/FR-006). Operator-supplied values may contain a space; generated
 *    secrets may not.
 *  - `docker compose --env-file <env> config -q` must round-trip cleanly
 *
 * Nothing is written to disk here; a rejected value therefore leaves no
 * directory and no partial file behind (FR-003).
 */
export async function renderInstanceEnv(inputs: ComposeTemplateInputs): Promise<string> {
  const { secrets, ports, config, smtp, ref, name, apex } = inputs;

  // 1. Read upstream .env.example as the source-of-truth for required vars.
  const envExamplePath = path.join(inputs.templateDir, '.env.example');
  const envExample = await fs.readFile(envExamplePath, 'utf8');
  const referencedVars = parseEnvKeys(envExample);

  // 2. Server-minted values. Held to the strict rule — no whitespace at all.
  //    This list used to be the ONLY thing checked, and it was maintained by
  //    hand next to a ~60-entry map that was not. The writer now checks both;
  //    the split here selects the rule, it does not grant an exemption.
  const generated: Record<string, string | number> = {
    JWT_SECRET: secrets.jwtSecret,
    ANON_KEY: secrets.anonKey,
    SERVICE_ROLE_KEY: secrets.serviceRoleKey,
    POSTGRES_PASSWORD: secrets.postgresPassword,
    DASHBOARD_PASSWORD: secrets.dashboardPassword,
    SECRET_KEY_BASE: secrets.secretKeyBase,
    VAULT_ENC_KEY: secrets.vaultEncKey,
    // No service reads the LOGFLARE_* values since the analytics container was
    // removed. Kept as dead values, like POOLER_PROXY_PORT_TRANSACTION below.
    LOGFLARE_PUBLIC_ACCESS_TOKEN: secrets.logflarePublicAccessToken,
    LOGFLARE_PRIVATE_ACCESS_TOKEN: secrets.logflarePrivateAccessToken,
    PG_META_CRYPTO_KEY: secrets.pgMetaCryptoKey,
    S3_PROTOCOL_ACCESS_KEY_ID: secrets.s3ProtocolAccessKeyId,
    S3_PROTOCOL_ACCESS_KEY_SECRET: secrets.s3ProtocolAccessKeySecret,
    MINIO_ROOT_PASSWORD: secrets.minioRootPassword,
    ...gatewayEnv(ref, secrets),
  };

  // 3. Everything else: platform constants and operator-supplied values.
  //    KEY: every var the upstream compose references MUST have an entry
  //    (even empty string).
  const url = `https://${ref}.${apex}`;
  const operator: Record<string, string | number> = {
    // Identity
    PROJECT_REF: ref,
    STUDIO_DEFAULT_ORGANIZATION: name,
    STUDIO_DEFAULT_PROJECT: name,

    DASHBOARD_USERNAME: 'supabase',

    // Ports
    // Caddy terminates TLS for every per-instance subdomain, so Kong only
    // needs its HTTP port published. The HTTPS port (8443) used to be
    // mapped to STUDIO_PORT's numeric slot, swallowing Studio's host
    // binding and producing "400 Bad Request — plain HTTP sent to HTTPS
    // port" when Caddy proxied /studio to it.
    KONG_HTTP_PORT: ports.kong,
    // We don't publish Kong's HTTPS port (Caddy fronts TLS for everyone),
    // but the upstream .env.example declares the key and the completeness
    // assertion below requires every declared key to have a value. Stick
    // with the upstream default; nothing reaches the container on this
    // port from outside.
    KONG_HTTPS_PORT: 8443,
    // Reserved only: the template runs no Studio container, so nothing binds it.
    STUDIO_PORT: ports.studio,
    // POSTGRES_PORT is the INTERNAL Docker network port — all sibling
    // containers (auth, rest, etc.) connect to db:5432 via this.
    POSTGRES_PORT: 5432,
    // Host port where db:5432 is published, used by the top-level
    // pg-edge-proxy in the api container (feature 005).
    POSTGRES_DIRECT_HOST_PORT: ports.dbDirect,
    // POOLER_PROXY_PORT_TRANSACTION is referenced by upstream .env.example;
    // unused now that the per-instance supavisor service is removed
    // (feature 005). Kept as a dead value to satisfy completeness check.
    POOLER_PROXY_PORT_TRANSACTION: ports.pooler,
    LOGFLARE_PORT: ports.analytics,

    // URLs
    SUPABASE_PUBLIC_URL: url,
    API_EXTERNAL_URL: url,
    SITE_URL: url,
    ADDITIONAL_REDIRECT_URLS: '',

    // Auth / feature flags
    DISABLE_SIGNUP: config.enableSignup ? 'false' : 'true',
    JWT_EXPIRY: config.jwtExpirySec,
    ENABLE_EMAIL_SIGNUP: 'true',
    ENABLE_EMAIL_AUTOCONFIRM: 'false',
    ENABLE_ANONYMOUS_USERS: 'false',
    ENABLE_PHONE_SIGNUP: 'false',
    ENABLE_PHONE_AUTOCONFIRM: 'false',

    // SMTP — use upstream stub values when not configured so gotrue's
    // envconfig (which int-parses SMTP_PORT) doesn't refuse to boot. SMTP
    // send attempts will fail gracefully when the user triggers auth flows,
    // but the rest of the instance (REST/Realtime/Studio) runs fine.
    SMTP_ADMIN_EMAIL: smtp?.user ?? 'admin@example.com',
    SMTP_HOST: smtp?.host ?? 'supabase-mail',
    SMTP_PORT: smtp?.port ?? 2500,
    SMTP_USER: smtp?.user ?? 'fake_mail_user',
    SMTP_PASS: smtp?.password ?? 'fake_mail_password',
    SMTP_SENDER_NAME: name,
    MAILER_URLPATHS_INVITE: '/auth/v1/verify',
    MAILER_URLPATHS_CONFIRMATION: '/auth/v1/verify',
    MAILER_URLPATHS_RECOVERY: '/auth/v1/verify',
    MAILER_URLPATHS_EMAIL_CHANGE: '/auth/v1/verify',

    // DB — internal Docker network hostname. ALL per-instance containers
    // (supavisor, auth, rest, storage, etc.) use this to connect to the
    // per-instance Postgres on the docker network.
    //
    // NOTE: this also drives Studio's Direct Connection panel display, which
    // means Studio shows 'db:5432' (internal). Fixing the display to show
    // the public 'db.<ref>.<apex>:5432' requires a separate env var that
    // the upstream Studio image reads — tracked as a follow-up issue. The
    // initial attempt to set POSTGRES_HOST=db.<ref>.<apex> broke supavisor
    // and all sibling container connections.
    POSTGRES_HOST: 'db',
    POSTGRES_DB: 'postgres',
    POSTGRES_USER: 'postgres',
    PGRST_DB_SCHEMAS: 'public,storage,graphql_public',
    POOLER_DEFAULT_POOL_SIZE: '20',
    POOLER_MAX_CLIENT_CONN: '100',
    POOLER_TENANT_ID: ref,

    // Docker / system
    DOCKER_SOCKET_LOCATION: '/var/run/docker.sock', // the var Multibase forgot
    FUNCTIONS_VERIFY_JWT: 'false',
    IMGPROXY_ENABLE_WEBP_DETECTION: 'true',

    // Optional integrations — present but empty by default (operators configure later).
    GOOGLE_PROJECT_ID: '',
    GOOGLE_PROJECT_NUMBER: '',

    // Newer upstream additions (post-vendor refresh) — empty/sane defaults.
    // Empty on purpose: every publishable/secret key is a line under the
    // gateway config's `### extra-…-keys` markers, written by the worker.
    SUPABASE_PUBLISHABLE_KEY: '',
    SUPABASE_SECRET_KEY: '',
    CERTBOT_EMAIL: '',
    GLOBAL_S3_BUCKET: 'local',
    MINIO_ROOT_USER: 'supabase',
    STORAGE_TENANT_ID: ref,
    IMGPROXY_AUTO_WEBP: 'true',
    OPENAI_API_KEY: '',
    PGRST_DB_EXTRA_SEARCH_PATH: 'public',
    PGRST_DB_MAX_ROWS: '1000',
    POOLER_DB_POOL_SIZE: '5',
    PROXY_DOMAIN: '',
    REGION: 'local',
  };

  // 4. Completeness assertion (anti-Multibase missing-vars regression).
  const missing = [...referencedVars].filter((v) => !(v in generated) && !(v in operator));
  if (missing.length > 0) {
    throw new Error(
      `compose-template: ${missing.length} variable(s) referenced by the upstream template have no value: ${missing.sort().join(', ')}`,
    );
  }

  // 5. Emit through the single writer: rule applied to every value, keys
  //    sorted for deterministic diffs, output parsed back before it is
  //    returned.
  return renderEnvFile({ generated, operator });
}

/**
 * Rewrite the vendored vanilla `vector.yml` for supastack's container naming.
 *
 * The upstream vector config routes docker logs per service by matching exact
 * vanilla container names (`.appname == "supabase-auth"`, …). But supastack runs
 * each project's containers as `supastack-<ref>-<svc>-1`, so the vanilla
 * conditions NEVER match → every log event falls through unrouted and is
 * silently dropped (the Logs pages go dark). This rewrites the route conditions
 * to the ref-qualified names and scopes the docker_logs source to this project's
 * containers (each instance's vector otherwise reads the entire docker host →
 * cross-tenant ingest).
 *
 * Throws if any expected vanilla condition is missing, or if any vanilla
 * `supabase-*` appname condition survives — a silent miss would re-break logging.
 *
 * The template has no sinks of its own: `telemetry` adds the two ClickHouse
 * sinks, and a file rendered without it is not one vector can start with.
 */
export function renderVectorConfig(
  content: string,
  ref: string,
  telemetry?: VectorTelemetry,
): string {
  const p = `supastack-${ref}`;
  const routeSubs: [string, string][] = [
    [
      `'.appname == "supabase-kong" || .appname == "supabase-envoy"'`,
      `'.appname == "${p}-kong-1"'`,
    ],
    [`'.appname == "supabase-auth"'`, `'.appname == "${p}-auth-1"'`],
    [`'.appname == "supabase-rest"'`, `'.appname == "${p}-rest-1"'`],
    [`'.appname == "realtime-dev.supabase-realtime"'`, `'.appname == "${p}-realtime-1"'`],
    [`'.appname == "supabase-storage"'`, `'.appname == "${p}-storage-1"'`],
    [`'.appname == "supabase-edge-functions"'`, `'.appname == "${p}-functions-1"'`],
    [`'.appname == "supabase-db"'`, `'.appname == "${p}-db-1"'`],
  ];
  let out = content;
  for (const [from, to] of routeSubs) {
    if (!out.includes(from)) {
      throw new Error(`renderVectorConfig: expected route condition not found: ${from}`);
    }
    out = out.replace(from, to);
  }

  // Scope docker_logs to this project's containers and exclude vector's own logs.
  const srcFrom = `    type: docker_logs\n    exclude_containers:\n      - supabase-vector`;
  const srcTo =
    `    type: docker_logs\n    include_containers:\n      - ${p}-\n` +
    `    exclude_containers:\n      - ${p}-vector-1`;
  if (!out.includes(srcFrom)) {
    throw new Error('renderVectorConfig: expected docker_logs source block not found');
  }
  out = out.replace(srcFrom, srcTo);

  if (/\.appname == "(supabase-|realtime-dev)/.test(out)) {
    throw new Error(
      'renderVectorConfig: a vanilla supabase-* appname condition survived substitution',
    );
  }
  if (telemetry) {
    // `sinks:` is the last section of the file, so the two sinks are appended to it.
    // The template already carries their inputs (`telemetry_logs`, `telemetry_spans`).
    if (!/\n {2}telemetry_logs:\n[\s\S]*\nsinks:\n/.test(out)) {
      throw new Error('renderVectorConfig: telemetry transforms or trailing sinks section missing');
    }
    for (const [key, value] of Object.entries(telemetry)) {
      if (!/^[\w.:/-]+$/.test(value))
        throw new Error(`renderVectorConfig: unsafe telemetry ${key}`);
    }
    const sink = (table: string) =>
      `  telemetry_${table}_out:\n    type: clickhouse\n    inputs:\n      - telemetry_${table}\n` +
      `    endpoint: ${telemetry.endpoint}\n    database: ${telemetry.database}\n    table: ${table}\n` +
      `    date_time_best_effort: true\n    auth:\n      strategy: basic\n` +
      `      user: ${telemetry.user}\n      password: ${telemetry.password}\n`;
    out = out.replace(/\n*$/, '\n') + sink('logs') + sink('spans');
  }
  return out;
}

export interface VectorTelemetry {
  endpoint: string;
  database: string;
  user: string;
  password: string;
}

const ERRORS_ONLY_MARK = ' # supastack:errors-only';
const DB_SEVERITY_ANCHOR =
  '      .metadata.parsed.error_severity = upcase!(.metadata.parsed.error_severity)\n';
const KONG_END_ANCHOR =
  '  # Ignores non nginx errors since they are related with kong booting up\n  kong_err:';

/**
 * Log volume control on an instance's (already rendered) vector.yml. `errors_only`
 * adds one marked VRL line to each of two transforms so vector drops Postgres
 * lines below ERROR and gateway responses below 400 before they are stored;
 * `all` removes those lines. Other services are left alone, as upstream does.
 * Safe to apply any number of times. Throws if the file has lost an anchor: a
 * silently unfiltered (or broken) config is worse than a failed job.
 */
export function setVectorLogVolume(content: string, mode: 'all' | 'errors_only'): string {
  const out = content
    .split('\n')
    .filter((line) => !line.endsWith(ERRORS_ONLY_MARK))
    .join('\n');
  if (mode === 'all') return out;
  for (const anchor of [DB_SEVERITY_ANCHOR, KONG_END_ANCHOR]) {
    if (out.split(anchor).length !== 2) {
      throw new Error(`setVectorLogVolume: expected anchor not found once: ${anchor.trim()}`);
    }
  }
  return out
    .replace(
      DB_SEVERITY_ANCHOR,
      `${DB_SEVERITY_ANCHOR}      if !includes(["ERROR", "FATAL", "PANIC"], .metadata.parsed.error_severity) { abort }${ERRORS_ONLY_MARK}\n`,
    )
    .replace(
      KONG_END_ANCHOR,
      `      if (to_int(.metadata.response.status_code) ?? 0) < 400 { abort }${ERRORS_ONLY_MARK}\n${KONG_END_ANCHOR}`,
    );
}

/**
 * Seed `.env.operator` for a new project from the `.env` just rendered.
 *
 * Feature 124 moved the free-text auth fields out of the compose `environment:`
 * block into this raw file, but only a config save wrote it — a fresh project
 * booted GoTrue without GOTRUE_SITE_URL and crash-looped. A final name the
 * template no longer sets is one this file owes, so the list is derived, not
 * kept by hand. Empty values are omitted by renderOperatorEnv (absent ≠ empty).
 */
export function renderSeedOperatorEnv(env: string, compose: string): string {
  // `.env` came from renderEnvFile: one unquoted KEY=value per line.
  const values = new Map(
    env
      .split('\n')
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const owed = Object.entries(HONORED_SHORT_TO_FINAL).filter(
    ([, final]) => !new RegExp(`^\\s+${final}:`, 'm').test(compose),
  );
  return renderOperatorEnv(Object.fromEntries(owed.map(([k, final]) => [final, values.get(k)])));
}

/**
 * Write the per-instance compose stack to disk and run `docker compose config -q`
 * to verify it parses. Returns the resolved instance directory.
 */
export async function writeInstanceStack(inputs: ComposeTemplateInputs): Promise<string> {
  const env = await renderInstanceEnv(inputs);
  await fs.mkdir(inputs.outDir, { recursive: true });

  // Copy the entire template directory into the per-instance dir.
  await copyDir(inputs.templateDir, inputs.outDir, ['.env.example']); // we replace .env.example

  // Write the rendered .env (mode 0600 — secrets at rest on disk).
  await fs.writeFile(path.join(inputs.outDir, '.env'), env, { mode: 0o600 });
  const compose = await fs.readFile(path.join(inputs.outDir, INSTANCE_COMPOSE_FILE), 'utf8');
  await fs.writeFile(
    path.join(inputs.outDir, '.env.operator'),
    renderSeedOperatorEnv(env, compose),
    { mode: 0o600 },
  );

  // Rewrite vector.yml for supastack container naming (vanilla matches supabase-*).
  const vectorPath = path.join(inputs.outDir, 'volumes', 'logs', 'vector.yml');
  try {
    const vectorRaw = await fs.readFile(vectorPath, 'utf8');
    await fs.writeFile(vectorPath, renderVectorConfig(vectorRaw, inputs.ref, inputs.telemetry));
    // holds the telemetry writer password
    await fs.chmod(vectorPath, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  // Round-trip with `docker compose config -q`.
  await dockerComposeConfigCheck(inputs.outDir);

  return inputs.outDir;
}

// ─── helpers ────────────────────────────────────────────────────────────────

/**
 * The gateway's internal JWTs and the key sets that trust their key. With a
 * gateway key the services verify it next to the legacy secret (which still
 * signs); without one all four stay empty, as before.
 */
export function gatewayEnv(
  ref: string,
  secrets: Pick<ComposeTemplateInputs['secrets'], 'jwtSecret' | 'gateway'>,
): Record<string, string> {
  if (!secrets.gateway) {
    return { ANON_KEY_ASYMMETRIC: '', SERVICE_ROLE_KEY_ASYMMETRIC: '', JWT_KEYS: '', JWT_JWKS: '' };
  }
  const keys = toSigningKeyEnv({
    legacySecret: secrets.jwtSecret,
    gatewayJwk: secrets.gateway.publicJwk,
    keys: [
      {
        id: ref,
        algorithm: 'HS256',
        status: 'in_use',
        legacy: true,
        createdAt: new Date(0),
        privateJwk: null,
      },
    ],
  });
  return {
    ANON_KEY_ASYMMETRIC: secrets.gateway.anonKey,
    SERVICE_ROLE_KEY_ASYMMETRIC: secrets.gateway.serviceRoleKey,
    ...keys,
  };
}

function parseEnvKeys(envExampleContent: string): Set<string> {
  const out = new Set<string>();
  for (const line of envExampleContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    out.add(trimmed.slice(0, eq).trim());
  }
  return out;
}

async function copyDir(src: string, dst: string, skipFiles: string[]): Promise<void> {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (skipFiles.includes(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, dstPath, []);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
    // Symlinks intentionally skipped
  }
}

/**
 * Parse-check the written stack. Note what this does NOT do: it is not a
 * security control. Compose validates whichever file it was pointed at, so
 * before `-f` was pinned it would validate an attacker's stack as readily as
 * ours (research.md Q1). The pin is what makes the check meaningful; the check
 * is what catches an ordinary malformed template.
 */
async function dockerComposeConfigCheck(dir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'docker',
      ['compose', '-f', INSTANCE_COMPOSE_FILE, '--env-file', '.env', 'config', '-q'],
      {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (b) => (stderr += b.toString()));
    child.on('error', (err) => reject(new Error(`docker compose not available: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker compose config -q failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}
