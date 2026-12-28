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
