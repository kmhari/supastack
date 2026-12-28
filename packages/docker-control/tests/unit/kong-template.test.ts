import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The per-project gateway config. No YAML parser is installed here, so each
// service is cut out as text: from its `- name:` line to the next service.
const kong = readFileSync(
  new URL('../../../../infra/supabase-template/volumes/api/kong.yml', import.meta.url),
  'utf8',
);

function service(name: string): string {
  const start = kong.indexOf(`\n  - name: ${name}\n`);
  if (start < 0) return '';
  const next = kong.indexOf('\n  - name: ', start + 1);
  return kong.slice(start, next < 0 ? undefined : next);
}

describe('kong template: Realtime internal endpoints', () => {
  it('answers 403 for the tenant and OpenAPI paths without forwarding them', () => {
    for (const [name, path] of [
      ['realtime-v1-rest-tenants', '/realtime/v1/api/tenants'],
      ['realtime-v1-rest-openapi', '/realtime/v1/api/openapi'],
    ] as const) {
      const svc = service(name);
      expect(svc).toContain(`- ${path}\n`);
      expect(svc).toContain('name: request-termination');
      expect(svc).toContain('status_code: 403');
    }
  });

  it('keeps the tenant health check, for the service_role key only', () => {
    const svc = service('realtime-v1-rest-tenant-health');
    // Exact-match regex, GET only: nothing else under /tenants is reachable.
    expect(svc).toContain('- /realtime/v1/api/tenants/realtime-dev/health$\n');
    expect(svc).toMatch(/methods:\n\s+- GET\n\s+paths:/);
    expect(svc).toContain('name: key-auth');
    expect(svc).toMatch(/allow:\n\s+- admin\n/);
  });

  it('sad: the health exception never admits the anon key', () => {
    expect(service('realtime-v1-rest-tenant-health')).not.toMatch(/- anon\b/);
  });

  it('sad: a missing service is reported as empty, not matched by a neighbour', () => {
    expect(service('realtime-v1-rest-nope')).toBe('');
  });
});

describe('kong template: publishable and secret API keys', () => {
  const entrypoint = readFileSync(
    new URL('../../../../infra/supabase-template/volumes/api/kong-entrypoint.sh', import.meta.url),
    'utf8',
  );
  const consumer = (name: string) => {
    const start = kong.indexOf(`\n  - username: ${name}\n`);
    const next = kong.indexOf('\n  - username: ', start + 1);
    return start < 0 ? '' : kong.slice(start, next < 0 ? kong.indexOf('\n###', start) : next);
  };

  it('has each marker exactly once, inside the matching consumer', () => {
    for (const [marker, name] of [
      ['### extra-publishable-keys', 'anon'],
      ['### extra-secret-keys', 'service_role'],
    ] as const) {
      expect(kong.split(marker).length - 1).toBe(1);
      expect(consumer(name)).toContain(`\n      ${marker}`);
    }
  });

  it('sad: no publishable key line can land under service_role, nor a secret one under anon', () => {
    expect(consumer('anon')).not.toContain('extra-secret-keys');
    expect(consumer('service_role')).not.toContain('extra-publishable-keys');
  });

  it('storage resolves keys to their consumer, and lets requests without one through', () => {
    const svc = service('storage-v1');
    expect(svc).toMatch(
      /- name: key-auth\n\s+config:\n\s+hide_credentials: false\n\s+anonymous: storage_anonymous\n/,
    );
    expect(kong).toContain('\n  - username: storage_anonymous\n');
    // key-auth runs before the transformer that reads the consumer
    expect(svc.indexOf('name: key-auth')).toBeLessThan(svc.indexOf('name: request-transformer'));
  });

  it('functions swap a key for sb-api-key, after dropping any the client sent', () => {
    const svc = service('functions-v1');
    expect(svc).toContain('anonymous: functions_anonymous');
    expect(svc).toMatch(
      /remove:\n\s+headers:\n\s+- "sb-api-key"\n\s+add:\n\s+headers:\n\s+- "sb-api-key:\$LUA_FUNCTIONS_EXPR"/,
    );
    expect(svc).toContain('kong.service.request.clear_header("sb-api-key")');
    expect(kong).toContain('\n  - username: functions_anonymous\n');
  });

  it('the entrypoint keys the expressions off the consumer, for sb_ keys only', () => {
    for (const name of ['LUA_AUTH_EXPR', 'LUA_RT_WS_EXPR', 'LUA_FUNCTIONS_EXPR']) {
      const line = entrypoint
        .split('\n')
        .find((l) => l.includes(`export ${name}=`) && l.includes('x-consumer-username'));
      expect(line, name).toBeDefined();
      expect(line).toContain(":sub(1, 3) == 'sb_'");
      // never compares against one fixed key value
      expect(line).not.toContain('$SUPABASE_SECRET_KEY');
      expect(line).not.toContain('$SUPABASE_PUBLISHABLE_KEY');
    }
    expect(entrypoint).toMatch(
      /if \[ -n "\$SERVICE_ROLE_KEY_ASYMMETRIC" \] && \[ -n "\$ANON_KEY_ASYMMETRIC" \]/,
    );
    expect(entrypoint).toContain('export LUA_FUNCTIONS_EXPR="\\$(nil)"');
  });

  it('the entrypoint has a render mode that stops before starting Kong', () => {
    const render = entrypoint.indexOf('[ "$1" = "render" ] && exit 0');
    expect(render).toBeGreaterThan(entrypoint.indexOf('sed -i'));
    expect(render).toBeLessThan(entrypoint.indexOf('exec /entrypoint.sh kong docker-start'));
  });
});
