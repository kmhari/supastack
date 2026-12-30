/**
 * A credential with a scope is held to it in one hook (rbac plugin):
 *   route not mapped to permission ids        → 403 (so /platform and /api/v1 too)
 *   mapped, permission missing                → 403
 *   mapped, permission held                   → the handler runs
 *   project outside its org/project limits    → 404, same as an unknown project
 *   org outside its limits (authorizeOrg)     → 403
 * A credential with no scope is untouched. The real rbac plugin runs here; the
 * auth hook is a stub that reads the scope from a header, and db is mocked.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  holdsPermissions,
  orgInScope,
  projectInScope,
  requiredPermissions,
  scopeFromRow,
  type CredentialScope,
} from '../../src/services/credential-scope.js';

const ORG_A = 'orgaaaaaaaaaaaaaaaaa';
const ORG_B = 'orgbbbbbbbbbbbbbbbbb';
const REF_A = 'projaaaaaaaaaaaaaaaa'; // in ORG_A
const REF_A2 = 'projaaaaaaaaaaaaaaa2'; // in ORG_A
const REF_B = 'projbbbbbbbbbbbbbbbb'; // in ORG_B
const PROJECT_ORG: Record<string, string> = { [REF_A]: ORG_A, [REF_A2]: ORG_A, [REF_B]: ORG_B };

vi.mock('@supastack/db', () => {
  // `eq(column, value)` is mocked to hand back the value, so `.where()` sees
  // the ref (project lookup) or `and(orgId, userId)` (membership lookup).
  const chain = (): Record<string, unknown> => {
    let arg: unknown;
    const c: Record<string, unknown> = {
      from: () => c,
      where: (a: unknown) => ((arg = a), c),
      limit: async () =>
        typeof arg === 'string'
          ? PROJECT_ORG[arg]
            ? [{ orgId: PROJECT_ORG[arg] }]
            : []
          : [{ role: 'owner' }], // the user is an owner of every org
    };
    return c;
  };
  return {
    db: () => ({ select: () => chain() }),
    schema: new Proxy({}, { get: () => new Proxy({}, { get: (_t, k) => String(k) }) }),
  };
});
vi.mock('drizzle-orm', () => ({ eq: (_col: unknown, v: unknown) => v, and: () => ({}) }));

const { rbacPlugin } = await import('../../src/plugins/rbac.js');

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  app.decorate('requireAuth', (req: any) => req.user);
  app.addHook('preHandler', async (req) => {
    const scope = req.headers['x-scope'];
    req.user = {
      id: 'u1',
      email: 'u1@example.test',
      role: 'owner',
      ...(scope ? { scope: JSON.parse(String(scope)) as CredentialScope } : {}),
    };
  });
  await app.register(rbacPlugin);
  const ok = async () => ({ ok: true });
  app.get('/v1/projects/:ref/secrets', async (req: any) => {
    await app.authorizeOrg(req, 'instance.secrets.read', PROJECT_ORG[req.params.ref]!);
    return { ok: true };
  });
  app.post('/v1/projects/:ref/secrets', ok);
  app.post('/v2/projects/:project/advisors/run', ok); // the project under another name
  app.get('/v1/projects/:ref/config/auth/reveal', ok); // ours only: upstream maps no ids
  app.get('/platform/projects/:ref', ok);
  app.get('/api/v1/instances', ok);
  app.get('/v1/organizations', async (req: any) => {
    await app.authorizeOrg(req, 'org.read', String(req.query.org));
    return { ok: true };
  });
});
afterAll(() => app.close());

const call = (method: 'GET' | 'POST' | 'HEAD', url: string, scope?: CredentialScope) =>
  app.inject({ method, url, headers: scope ? { 'x-scope': JSON.stringify(scope) } : {} });

const READ: CredentialScope = { permissions: ['edge_functions_secrets_read'] };

describe('route to permission ids', () => {
  it('finds upstream ids by our route pattern', () => {
    expect(requiredPermissions('GET', '/v1/projects/:ref/secrets')).toEqual([
      ['edge_functions_secrets_read'],
    ]);
    expect(requiredPermissions('HEAD', '/v1/projects')).toEqual([['projects_read']]);
    expect(requiredPermissions('POST', '/v2/projects/:ref/advisors/run')).toEqual([
      ['advisors_read'],
    ]);
  });

  it('maps nothing outside /v1 and /v2, and nothing upstream does not name', () => {
    expect(requiredPermissions('GET', '/v2/projects/:scopeId/webhooks/endpoints')).toBeUndefined();
    // upstream names ids for this /platform route; a limited credential still may not use it
    expect(
      requiredPermissions('DELETE', '/platform/organizations/:slug/members/invitations/:id'),
    ).toBeUndefined();
    expect(requiredPermissions('GET', '/v1/projects/:ref/config/auth/reveal')).toBeUndefined();
    expect(requiredPermissions('GET', '/v1/*')).toBeUndefined();
  });

  it('needs every id of one group', () => {
    const groups = [['a', 'b'], ['c']];
    expect(holdsPermissions({ permissions: ['c'] }, groups)).toBe(true);
    expect(holdsPermissions({ permissions: ['a', 'b'] }, groups)).toBe(true);
    expect(holdsPermissions({ permissions: ['a'] }, groups)).toBe(false);
    expect(holdsPermissions({ permissions: [] }, groups)).toBe(false);
  });
});

describe('scope stored on a token row', () => {
  it('a classic token (no permissions) has none; a scoped one keeps only the lists it has', () => {
    expect(
      scopeFromRow({ permissions: null, organizationIds: null, projectRefs: null }),
    ).toBeUndefined();
    expect(scopeFromRow({ permissions: [], organizationIds: null, projectRefs: null })).toEqual({
      permissions: [],
    });
    expect(
      scopeFromRow({ permissions: ['projects_read'], organizationIds: [ORG_A], projectRefs: null }),
    ).toEqual({ permissions: ['projects_read'], organizationIds: [ORG_A] });
  });
});

describe('org and project limits', () => {
  it('no scope, or a scope with no lists, covers everything', () => {
    expect(orgInScope(undefined, ORG_A)).toBe(true);
    expect(projectInScope({ permissions: [] }, { ref: REF_B, orgId: ORG_B })).toBe(true);
  });

  it('an org list covers the org and its projects only', () => {
    const scope: CredentialScope = { permissions: [], organizationIds: [ORG_A] };
    expect(orgInScope(scope, ORG_A)).toBe(true);
    expect(orgInScope(scope, ORG_B)).toBe(false);
    expect(projectInScope(scope, { ref: REF_A, orgId: ORG_A })).toBe(true);
    expect(projectInScope(scope, { ref: REF_B, orgId: ORG_B })).toBe(false);
  });

  it('a project list covers those projects, not their org', () => {
    const scope: CredentialScope = { permissions: [], projectRefs: [REF_A] };
    expect(projectInScope(scope, { ref: REF_A, orgId: ORG_A })).toBe(true);
    expect(projectInScope(scope, { ref: REF_A2, orgId: ORG_A })).toBe(false);
    expect(orgInScope(scope, ORG_A)).toBe(false);
  });
});

describe('the hook', () => {
  it('leaves a credential with no scope alone, on every surface', async () => {
    for (const url of [
      `/v1/projects/${REF_A}/secrets`,
      `/v1/projects/${REF_A}/config/auth/reveal`,
      `/platform/projects/${REF_A}`,
      '/api/v1/instances',
    ]) {
      expect((await call('GET', url)).statusCode, url).toBe(200);
    }
    expect((await call('POST', `/v1/projects/${REF_A}/secrets`)).statusCode).toBe(200);
  });

  it('lets a held permission through and refuses a missing one', async () => {
    expect((await call('GET', `/v1/projects/${REF_A}/secrets`, READ)).statusCode).toBe(200);
    expect((await call('HEAD', `/v1/projects/${REF_A}/secrets`, READ)).statusCode).toBe(200);
    const res = await call('POST', `/v1/projects/${REF_A}/secrets`, READ);
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain('edge_functions_secrets_write');
  });

  it('refuses routes with no mapping: ours-only /v1, /platform, /api/v1, unknown', async () => {
    const all: CredentialScope = { permissions: ['edge_functions_secrets_read', 'projects_read'] };
    for (const url of [
      `/v1/projects/${REF_A}/config/auth/reveal`,
      `/platform/projects/${REF_A}`,
      '/api/v1/instances',
      '/v1/no-such-route',
    ]) {
      expect((await call('GET', url, all)).statusCode, url).toBe(403);
    }
  });

  it('holds a project list to its projects', async () => {
    const scope: CredentialScope = { ...READ, projectRefs: [REF_A] };
    // the handler's own authorizeOrg passes for the org of the project let through
    expect((await call('GET', `/v1/projects/${REF_A}/secrets`, scope)).statusCode).toBe(200);
    for (const ref of [REF_A2, REF_B, 'projnosuchprojectxxx']) {
      expect((await call('GET', `/v1/projects/${ref}/secrets`, scope)).statusCode, ref).toBe(404);
    }
  });

  it('holds /v2 to the same limits, whatever the route calls the project', async () => {
    const scope: CredentialScope = { permissions: ['advisors_read'], projectRefs: [REF_A] };
    const run = (ref: string, s: CredentialScope) =>
      call('POST', `/v2/projects/${ref}/advisors/run`, s);
    expect((await run(REF_A, scope)).statusCode).toBe(200);
    expect((await run(REF_B, scope)).statusCode).toBe(404);
    expect((await run(REF_A, { ...READ, projectRefs: [REF_A] })).statusCode).toBe(403);
  });

  it('holds an org list to its orgs', async () => {
    const scope: CredentialScope = { ...READ, organizationIds: [ORG_A] };
    expect((await call('GET', `/v1/projects/${REF_A2}/secrets`, scope)).statusCode).toBe(200);
    expect((await call('GET', `/v1/projects/${REF_B}/secrets`, scope)).statusCode).toBe(404);
  });
});

describe('authorizeOrg with a scope', () => {
  const orgRead = (extra: Partial<CredentialScope>): CredentialScope => ({
    permissions: ['organizations_read'],
    ...extra,
  });

  it('allows a listed org and a scope with no lists', async () => {
    const url = `/v1/organizations?org=${ORG_A}`;
    expect((await call('GET', url, orgRead({}))).statusCode).toBe(200);
    expect((await call('GET', url, orgRead({ organizationIds: [ORG_A] }))).statusCode).toBe(200);
  });

  it('refuses an org that is not listed, and any org for a project-only scope', async () => {
    const other = await call('GET', `/v1/organizations?org=${ORG_B}`, {
      ...orgRead({ organizationIds: [ORG_A] }),
    });
    expect(other.statusCode).toBe(403);
    const projectOnly = await call(
      'GET',
      `/v1/organizations?org=${ORG_A}`,
      orgRead({ projectRefs: [REF_A] }),
    );
    expect(projectOnly.statusCode).toBe(403);
  });
});
