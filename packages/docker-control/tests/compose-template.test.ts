import { describe, expect, test, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  renderInstanceEnv,
  renderVectorConfig,
  setVectorLogVolume,
  type ComposeTemplateInputs,
} from '../src/compose-template.js';

/**
 * Anti-Multibase regression test suite. Three concrete failures we observed:
 *  1. The dashboard provisioner produced an .env missing ~20 variables that
 *     the upstream Compose references (e.g., DOCKER_SOCKET_LOCATION).
 *  2. `POSTGRES_PASSWORD=...$GINIWZBA8` — Docker Compose substituted $GINIWZBA8
 *     to empty.
 *  3. DOCKER_SOCKET_LOCATION env was empty → `:/var/run/docker.sock:ro,z:
 *     empty section between colons` on `compose up`.
 *
 * These tests guarantee none of those can ship.
 */

let templateDir: string;

const baseInputs = (overrides: Partial<ComposeTemplateInputs> = {}): ComposeTemplateInputs => ({
  ref: 'abcdefghij0123456789',
  name: 'test',
  apex: 'selfbase.example.com',
  ports: {
    kong: 30000,
    studio: 30001,
    postgres: 30002,
    pooler: 30003,
    analytics: 30004,
    dbDirect: 30005,
  },
  secrets: {
    jwtSecret: 'AAAA1111BBBB2222CCCC3333DDDD4444',
    anonKey: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.x',
    serviceRoleKey: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.y',
    postgresPassword: 'SafeAlphaNum123',
    dashboardPassword: 'AlsoSafe9876',
    secretKeyBase: 'BaseAlphaNum0123456789',
    vaultEncKey: 'VaultKey0123456789ABCDEF',
    logflarePublicAccessToken: 'LFP0123456789',
    logflarePrivateAccessToken: 'LFR0123456789',
    pgMetaCryptoKey: 'PGM0123456789ABCDEF',
    s3ProtocolAccessKeyId: 'S3KEY0123456789',
    s3ProtocolAccessKeySecret: 'S3SECRET0123456789',
    minioRootPassword: 'MINIO0123456789',
  },
  config: { enableSignup: true, jwtExpirySec: 3600 },
  telemetry: { endpoint: 'http://store:8123', database: 'p_x', user: 'p_x_w', password: 'pw' },
  templateDir,
  outDir: '/tmp/unused',
  ...overrides,
});

beforeAll(async () => {
  // Stand up a minimal upstream-shaped .env.example that references a small
  // set of vars (incl. DOCKER_SOCKET_LOCATION) so we can assert completeness.
  templateDir = await mkdtemp(path.join(tmpdir(), 'compose-tmpl-'));
  const envExample = [
    '# Test fixture mimicking upstream supabase/docker/.env.example',
    'POSTGRES_PASSWORD=your-super-secret-password',
    'JWT_SECRET=your-jwt-secret',
    'ANON_KEY=your-anon-key',
    'SERVICE_ROLE_KEY=your-service-role-key',
    'DASHBOARD_USERNAME=supabase',
    'DASHBOARD_PASSWORD=this_password_is_insecure_and_should_be_updated',
    'SECRET_KEY_BASE=UpNgUHJtAUS6/Sg3RUTzVAlb4hT8GTRX3GjEoCZeyM4ZkFvuO9oa9zCBKQyMtmGhfhpcjOu/0FzWcrCYbCxnIA==',
    'VAULT_ENC_KEY=your-encryption-key-32-chars-min',
    'POSTGRES_HOST=db',
    'POSTGRES_DB=postgres',
    'POSTGRES_PORT=5432',
    'POSTGRES_USER=postgres',
    'POOLER_PROXY_PORT_TRANSACTION=6543',
    'POOLER_DEFAULT_POOL_SIZE=20',
    'POOLER_MAX_CLIENT_CONN=100',
    'POOLER_TENANT_ID=your-tenant-id',
    'KONG_HTTP_PORT=8000',
    'KONG_HTTPS_PORT=8443',
    'PGRST_DB_SCHEMAS=public,storage,graphql_public',
    'SITE_URL=http://localhost:3000',
    'ADDITIONAL_REDIRECT_URLS=',
    'JWT_EXPIRY=3600',
    'DISABLE_SIGNUP=false',
    'API_EXTERNAL_URL=http://localhost:8000',
    'MAILER_URLPATHS_CONFIRMATION=/auth/v1/verify',
    'MAILER_URLPATHS_INVITE=/auth/v1/verify',
    'MAILER_URLPATHS_RECOVERY=/auth/v1/verify',
    'MAILER_URLPATHS_EMAIL_CHANGE=/auth/v1/verify',
    'ENABLE_EMAIL_SIGNUP=true',
    'ENABLE_EMAIL_AUTOCONFIRM=false',
    'SMTP_ADMIN_EMAIL=admin@example.com',
    'SMTP_HOST=supabase-mail',
    'SMTP_PORT=2500',
    'SMTP_USER=fake_mail_user',
    'SMTP_PASS=fake_mail_password',
    'SMTP_SENDER_NAME=fake_sender',
    'ENABLE_ANONYMOUS_USERS=false',
    'ENABLE_PHONE_SIGNUP=true',
    'ENABLE_PHONE_AUTOCONFIRM=true',
    'STUDIO_DEFAULT_ORGANIZATION=Default Organization',
    'STUDIO_DEFAULT_PROJECT=Default Project',
    'STUDIO_PORT=3000',
    'SUPABASE_PUBLIC_URL=http://localhost:8000',
    'IMGPROXY_ENABLE_WEBP_DETECTION=true',
    'FUNCTIONS_VERIFY_JWT=false',
    'LOGFLARE_PUBLIC_ACCESS_TOKEN=your-super-secret-and-long-logflare-key-public',
    'LOGFLARE_PRIVATE_ACCESS_TOKEN=your-super-secret-and-long-logflare-key-private',
    'DOCKER_SOCKET_LOCATION=/var/run/docker.sock',
    'GOOGLE_PROJECT_ID=GOOGLE_PROJECT_ID',
    'GOOGLE_PROJECT_NUMBER=GOOGLE_PROJECT_NUMBER',
    'PG_META_CRYPTO_KEY=your-pg-meta-crypto-key',
    'S3_PROTOCOL_ACCESS_KEY_ID=your-s3-access-key',
    'S3_PROTOCOL_ACCESS_KEY_SECRET=your-s3-secret',
    'MINIO_ROOT_PASSWORD=your-super-secret-minio-pw',
    '',
  ].join('\n');

  await writeFile(path.join(templateDir, '.env.example'), envExample);
});

describe('renderInstanceEnv — happy path', () => {
  test('emits all referenced variables with non-undefined values', async () => {
    const out = await renderInstanceEnv(baseInputs());
    // Every line is KEY=VALUE.
    const keys = out
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => l.slice(0, l.indexOf('=')));
    expect(keys).toContain('DOCKER_SOCKET_LOCATION');
    expect(keys).toContain('POSTGRES_PASSWORD');
    expect(keys).toContain('ANON_KEY');
    expect(keys).toContain('SERVICE_ROLE_KEY');
    expect(keys).toContain('PGRST_DB_SCHEMAS');
  });

  test('DOCKER_SOCKET_LOCATION is /var/run/docker.sock (anti-Multibase empty-value bug)', async () => {
    const out = await renderInstanceEnv(baseInputs());
    expect(out).toMatch(/^DOCKER_SOCKET_LOCATION=\/var\/run\/docker\.sock$/m);
  });

  test('SUPABASE_PUBLIC_URL uses https://<ref>.<apex>', async () => {
    const out = await renderInstanceEnv(baseInputs({ ref: 'aaaaaaaaaaaaaaaaaaaa', apex: 'x.io' }));
    expect(out).toMatch(/^SUPABASE_PUBLIC_URL=https:\/\/aaaaaaaaaaaaaaaaaaaa\.x\.io$/m);
  });

  test('POSTGRES_HOST is internal "db" (feature 005: sibling containers connect direct)', async () => {
    const out = await renderInstanceEnv(
      baseInputs({ ref: 'abcdefghijklmnopqrst', apex: 'selfbase.example.com' }),
    );
    expect(out).toMatch(/^POSTGRES_HOST=db$/m);
  });

  test('POSTGRES_DIRECT_HOST_PORT is set from ports.dbDirect (feature 005)', async () => {
    const out = await renderInstanceEnv(baseInputs());
    expect(out).toMatch(/^POSTGRES_DIRECT_HOST_PORT=30005$/m);
  });

  test('output is sorted (deterministic diffs)', async () => {
    const out = await renderInstanceEnv(baseInputs());
    const keys = out
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => l.slice(0, l.indexOf('=')));
    const sorted = [...keys].sort();
    expect(keys).toEqual(sorted);
  });
});

describe('renderInstanceEnv — anti-Multibase regressions', () => {
  test('rejects POSTGRES_PASSWORD containing $ (the huntvox failure)', async () => {
    const bad = baseInputs();
    bad.secrets.postgresPassword = 'UcCyyUTjHzqFxigbFiME5u$GINIWZBA8';
    await expect(renderInstanceEnv(bad)).rejects.toThrow(/POSTGRES_PASSWORD/);
  });

  test('rejects DASHBOARD_PASSWORD containing backtick', async () => {
    const bad = baseInputs();
    bad.secrets.dashboardPassword = 'has`tick';
    await expect(renderInstanceEnv(bad)).rejects.toThrow();
  });

  test('rejects JWT_SECRET containing whitespace', async () => {
    const bad = baseInputs();
    bad.secrets.jwtSecret = 'has space';
    await expect(renderInstanceEnv(bad)).rejects.toThrow();
  });
});

describe('renderInstanceEnv — completeness assertion', () => {
  test('throws if upstream .env.example references a variable we did not provide', async () => {
    // Add a fake variable to the template that the templater doesn't know.
    const tmpTemplate = await mkdtemp(path.join(tmpdir(), 'tmpl-extra-'));
    await writeFile(
      path.join(tmpTemplate, '.env.example'),
      'DOCKER_SOCKET_LOCATION=/var/run/docker.sock\nA_BRAND_NEW_FAKE_VAR=hello\n',
    );

    await expect(renderInstanceEnv(baseInputs({ templateDir: tmpTemplate }))).rejects.toThrow(
      /A_BRAND_NEW_FAKE_VAR/,
    );

    await rm(tmpTemplate, { recursive: true });
  });
});

// Minimal slice of the vendored vanilla vector.yml (source + router) — the parts
// renderVectorConfig rewrites. Mirrors infra/supabase-template/volumes/logs/vector.yml.
const VANILLA_VECTOR = `sources:
  docker_host:
    type: docker_logs
    exclude_containers:
      - supabase-vector

transforms:
  project_logs:
    type: remap
    inputs:
      - docker_host
    source: |-
      .appname = del(.container_name)
  router:
    type: route
    inputs:
      - project_logs
    route:
      kong: '.appname == "supabase-kong" || .appname == "supabase-envoy"'
      auth: '.appname == "supabase-auth"'
      rest: '.appname == "supabase-rest"'
      realtime: '.appname == "realtime-dev.supabase-realtime"'
      storage: '.appname == "supabase-storage"'
      functions: '.appname == "supabase-edge-functions"'
      db: '.appname == "supabase-db"'
`;

describe('renderVectorConfig — supastack container-name routing', () => {
  const REF = 'abcdefghij0123456789';
  const out = () => renderVectorConfig(VANILLA_VECTOR, REF);

  test('rewrites every route condition to ref-qualified container names', () => {
    const o = out();
    expect(o).toContain(`kong: '.appname == "supastack-${REF}-kong-1"'`);
    expect(o).toContain(`auth: '.appname == "supastack-${REF}-auth-1"'`);
    expect(o).toContain(`rest: '.appname == "supastack-${REF}-rest-1"'`);
    expect(o).toContain(`realtime: '.appname == "supastack-${REF}-realtime-1"'`);
    expect(o).toContain(`storage: '.appname == "supastack-${REF}-storage-1"'`);
    // vanilla service "edge-functions" → supastack container "functions"
    expect(o).toContain(`functions: '.appname == "supastack-${REF}-functions-1"'`);
    expect(o).toContain(`db: '.appname == "supastack-${REF}-db-1"'`);
  });

  test('scopes docker_logs to this project + excludes its own vector', () => {
    const o = out();
    expect(o).toContain(`include_containers:\n      - supastack-${REF}-`);
    expect(o).toContain(`exclude_containers:\n      - supastack-${REF}-vector-1`);
  });

  test('leaves NO vanilla supabase-*/realtime-dev appname condition behind', () => {
    expect(out()).not.toMatch(/\.appname == "(supabase-|realtime-dev)/);
  });

  test('throws if an expected route condition is missing (guards silent log-drop)', () => {
    const broken = VANILLA_VECTOR.replace(`auth: '.appname == "supabase-auth"'`, 'auth: removed');
    expect(() => renderVectorConfig(broken, REF)).toThrow(/route condition not found/);
  });

  test('throws if the docker_logs source block is missing', () => {
    const broken = VANILLA_VECTOR.replace('      - supabase-vector', '      - other');
    expect(() => renderVectorConfig(broken, REF)).toThrow(/docker_logs source block not found/);
  });

  // Drift guard: runs against the ACTUAL vendored template. If a future re-vendor
  // changes the vector.yml route/source strings, renderVectorConfig throws here —
  // failing CI loudly instead of silently re-dropping every project's logs.
  test('transforms the real vendored template without leaving vanilla names', async () => {
    const real = await readFile(
      new URL('../../../infra/supabase-template/volumes/logs/vector.yml', import.meta.url),
      'utf8',
    );
    const o = renderVectorConfig(real, REF);
    expect(o).toContain(`auth: '.appname == "supastack-${REF}-auth-1"'`);
    expect(o).toContain(`functions: '.appname == "supastack-${REF}-functions-1"'`);
    expect(o).toContain(`include_containers:\n      - supastack-${REF}-`);
    expect(o).not.toMatch(/\.appname == "(supabase-|realtime-dev)/);
  });

  // The gateway parser and Kong's log format are two files that must agree: a line
  // the parser cannot read is dropped from both log stores.
  describe('kong access-log parser', () => {
    const tail = async () => {
      const vector = await readFile(
        new URL('../../../infra/supabase-template/volumes/logs/vector.yml', import.meta.url),
        'utf8',
      );
      const source = /parse_regex\(\.event_message, r'(\^\(\?P<line>.*)'\)/.exec(vector)?.[1];
      expect(source).toBeDefined();
      return new RegExp(source!.replaceAll('(?P<', '(?<'));
    };
    const combined =
      '10.0.0.1 - - [30/Dec/2026:13:12:13 +0000] "POST /a?b=1 HTTP/1.1" 400 81 "-" "-"';
    const trace = '0af7651916cd43dd8448eb211c80319c';

    test('happy: reads the trace id, request size and upstream time the template logs', async () => {
      const compose = await readFile(
        new URL('../../../infra/supabase-template/docker-compose.yml', import.meta.url),
        'utf8',
      );
      expect(compose).toContain(
        `"$$sent_http_x_trace_id" cl="$$http_content_length" ot="$$upstream_response_time"'`,
      );
      const m = (await tail()).exec(`${combined} "${trace}" cl="60" ot="0.023"`);
      expect(m?.groups).toMatchObject({
        line: combined,
        trace_id: trace,
        content_length: '60',
        origin_time: '0.023',
      });
    });

    test('happy: a request with no body and no upstream still parses', async () => {
      const m = (await tail()).exec(`${combined} "-" cl="-" ot="-"`);
      expect(m?.groups).toMatchObject({ line: combined, trace_id: '-', origin_time: '-' });
    });

    test('happy: a line in the older format, ending at the trace id, still parses', async () => {
      const m = (await tail()).exec(`${combined} "${trace}"`);
      expect(m?.groups).toMatchObject({ line: combined, trace_id: trace });
      expect(m?.groups?.origin_time).toBeUndefined();
    });

    test('sad: a plain combined line with no trace id is not matched', async () => {
      expect(
        (await tail()).exec(
          '10.0.0.1 - - [30/Dec/2026:13:12:13 +0000] "GET / HTTP/1.1" 200 5 "x" "y"',
        ),
      ).toBeNull();
    });
  });
});

describe('renderVectorConfig — telemetry sinks', () => {
  const REF = 'abcdefghij0123456789';
  const telemetry = {
    endpoint: 'http://supastack-clickhouse:8123',
    database: `p_${REF}`,
    user: `p_${REF}_w`,
    password: 'a'.repeat(64),
  };
  const template = () =>
    readFile(
      new URL('../../../infra/supabase-template/volumes/logs/vector.yml', import.meta.url),
      'utf8',
    );

  test('happy: appends one ClickHouse sink per table, fed by the template transforms', async () => {
    const o = renderVectorConfig(await template(), REF, telemetry);
    for (const table of ['logs', 'spans']) {
      expect(o).toContain(
        `  telemetry_${table}_out:\n    type: clickhouse\n    inputs:\n      - telemetry_${table}\n` +
          `    endpoint: http://supastack-clickhouse:8123\n    database: p_${REF}\n    table: ${table}\n`,
      );
      // the sink's input exists as a transform
      expect(o).toMatch(new RegExp(`\\n  telemetry_${table}:\\n    type: remap`));
    }
    expect(o.match(/password: a{64}\n/g)).toHaveLength(2);
    // appended inside the trailing sinks section, and they are its only sinks
    expect(o.indexOf('telemetry_logs_out:')).toBeGreaterThan(o.indexOf('\nsinks:\n'));
    expect(o.slice(o.indexOf('\nsinks:\n')).match(/^ {2}\w+:$/gm)).toEqual([
      '  telemetry_logs_out:',
      '  telemetry_spans_out:',
    ]);
    expect(o.endsWith('\n')).toBe(true);
  });

  test('happy: the template sends nothing to Logflare and reads no env var', async () => {
    const t = await template();
    expect(t).not.toMatch(/logflare|analytics:4000|\$\{/i);
    // every log transform still reaches the store through telemetry_logs
    for (const name of ['kong_logs', 'auth_logs', 'rest_logs', 'db_logs', 'storage_logs']) {
      expect(t.slice(t.indexOf('  telemetry_logs:'), t.indexOf('  project_logs:'))).toContain(
        `      - ${name}\n`,
      );
    }
  });

  test('sad: a value that could break out of its YAML line is refused', async () => {
    const real = await template();
    for (const bad of ['pw\n  evil: 1', 'pw # x', 'a b', '${HOME}', "it's"]) {
      expect(() => renderVectorConfig(real, REF, { ...telemetry, password: bad })).toThrow(
        /unsafe telemetry password/,
      );
    }
  });

  test('sad: a template without the telemetry transforms is refused, not half-wired', () => {
    expect(() => renderVectorConfig(VANILLA_VECTOR, REF, telemetry)).toThrow(
      /telemetry transforms or trailing sinks section missing/,
    );
  });
});

describe('setVectorLogVolume — log volume control on an instance vector.yml', () => {
  // the real template, rendered the way an instance has it on disk
  const instanceFile = async () =>
    renderVectorConfig(
      await readFile(
        path.resolve(__dirname, '../../../infra/supabase-template/volumes/logs/vector.yml'),
        'utf8',
      ),
      'abcdefghij0123456789',
    );
  const marked = (s: string) => s.split('\n').filter((l) => l.includes('supastack:errors-only'));

  test('happy: errors_only adds one filter to the Postgres and the gateway transform', async () => {
    const out = setVectorLogVolume(await instanceFile(), 'errors_only');
    expect(marked(out)).toHaveLength(2);
    const dbLogs = out.slice(out.indexOf('  db_logs:'), out.indexOf('\nsinks:'));
    expect(dbLogs).toContain('if !includes(["ERROR", "FATAL", "PANIC"]');
    const kongLogs = out.slice(out.indexOf('  kong_logs:'), out.indexOf('  kong_err:'));
    expect(kongLogs).toContain('< 400 { abort }');
    // the filters come after the fields they read are set
    expect(dbLogs.indexOf('upcase!')).toBeLessThan(dbLogs.indexOf('includes('));
    expect(kongLogs.indexOf('status_code = req.status')).toBeLessThan(kongLogs.indexOf('< 400'));
  });

  test('happy: all leaves an untouched file alone and undoes errors_only exactly', async () => {
    const original = await instanceFile();
    expect(setVectorLogVolume(original, 'all')).toBe(original);
    expect(setVectorLogVolume(setVectorLogVolume(original, 'errors_only'), 'all')).toBe(original);
  });

  test('happy: applying errors_only twice is the same as once', async () => {
    const once = setVectorLogVolume(await instanceFile(), 'errors_only');
    expect(setVectorLogVolume(once, 'errors_only')).toBe(once);
  });

  test('sad: a file that lost an anchor is refused instead of half-filtered', async () => {
    const original = await instanceFile();
    expect(() =>
      setVectorLogVolume(original.replace('upcase!', 'downcase!'), 'errors_only'),
    ).toThrow(/anchor not found/);
    expect(() =>
      setVectorLogVolume(original.replace('  kong_err:', '  kong_errors:'), 'errors_only'),
    ).toThrow(/anchor not found/);
    // turning it off never needs the anchors
    expect(setVectorLogVolume('sources: {}', 'all')).toBe('sources: {}');
  });
});
