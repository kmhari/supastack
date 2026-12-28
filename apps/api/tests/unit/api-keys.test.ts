/**
 * GET /v1/projects/:ref/api-keys/:id and PUT /v1/projects/:ref/api-keys/legacy
 * (upstream `v1-get-project-api-key` / `v1-update-project-legacy-api-keys`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ApiKeySchema, AppError, errors, type Action } from '@supastack/shared';

const h = vi.hoisted(() => ({
  row: null as unknown,
  // role the caller holds in the project's org; null = not a member
  role: 'owner' as 'owner' | 'developer' | 'read_only' | null,
  authorizeCalls: [] as Array<{ action: string; orgId: string }>,
}));

vi.mock('../../src/services/project-store.js', () => ({
  getProjectByRef: vi.fn(async () => h.row),
}));

vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  decryptJson: () => ({ anonKey: 'ANON.JWT', serviceRoleKey: 'SERVICE.JWT', jwtSecret: 'x' }),
}));

const ROW = { ref: 'ref123', orgId: 'org-1', encryptedSecrets: 'blob' };

async function buildApp(authenticated = true): Promise<FastifyInstance> {
  const app = Fastify();
  const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
  const { can } = await import('@supastack/shared');
  await app.register(mgmtApiErrorsPlugin);
  app.decorate('requireAuth', (_req: FastifyRequest) => {
    if (!authenticated) throw new AppError(401, 'unauthenticated', 'Unauthorized');
    return { id: 'user-1', email: 'u@example.com', role: 'owner' as const };
  });
  app.decorate('authorize', () => {});
  app.decorate('authorizeOrg', async (_req: FastifyRequest, action: Action, orgId: string) => {
    h.authorizeCalls.push({ action, orgId });
    if (!h.role) throw errors.forbidden(`not a member of organization '${orgId}'`);
    if (!can(h.role, action)) throw errors.forbidden(`role '${h.role}' is not allowed`);
    return h.role;
  });
  const { apiKeysRoutes } = await import('../../src/routes/management/api-keys.js');
  await app.register(fp(async (scope) => scope.register(apiKeysRoutes)));
  return app;
}

beforeEach(() => {
  h.row = ROW;
  h.role = 'owner';
  h.authorizeCalls = [];
});

describe('GET /projects/:ref/api-keys lists legacy keys with ids', () => {
  it('each key carries id = name and type legacy', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys' });
    expect(res.statusCode).toBe(200);
    expect(res.json().map((k: { id: string; type: string }) => [k.id, k.type])).toEqual([
      ['anon', 'legacy'],
      ['service_role', 'legacy'],
    ]);
  });
});

describe('GET /projects/:ref/api-keys/:id', () => {
  it.each([
    ['anon', 'ANON.JWT'],
    ['service_role', 'SERVICE.JWT'],
  ])('returns the %s key in the upstream ApiKeyResponse shape', async (id, apiKey) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/projects/ref123/api-keys/${id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(ApiKeySchema.parse(body)).toEqual({ name: id, id, type: 'legacy', api_key: apiKey });
    expect(h.authorizeCalls).toEqual([{ action: 'instance.reveal-credentials', orgId: 'org-1' }]);
  });

  it('returns legacy keys whole with reveal=false too (reveal masks secret keys only)', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/projects/ref123/api-keys/service_role?reveal=false',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().api_key).toBe('SERVICE.JWT');
  });

  it('lets a read_only member read a key (same as the list)', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/anon' });
    expect(res.statusCode).toBe(200);
  });

  it('404s an unknown key id without echoing any key', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/publishable' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', message: 'API key not found' });
    expect(res.body).not.toContain('JWT');
  });

  it('404s an unknown project, or one in an org the caller is not in', async () => {
    h.row = null; // getProjectByRef joins on org membership
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/other/api-keys/anon' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', message: 'Project not found' });
    expect(h.authorizeCalls).toEqual([]);
  });

  it('403s when the org check fails', async () => {
    h.role = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/anon' });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('JWT');
  });

  it('401s without auth', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/anon' });
    expect(res.statusCode).toBe(401);
  });
});
