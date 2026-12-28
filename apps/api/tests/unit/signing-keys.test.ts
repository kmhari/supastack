/**
 * /v1/projects/:ref/config/auth/signing-keys* routes: shapes, status codes,
 * validation, RBAC and org scoping. The store is mocked here; its write flow
 * is covered by signing-key-store.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { AppError, errors, type Action } from '@supastack/shared';

const h = vi.hoisted(() => ({
  row: null as unknown,
  role: 'owner' as 'owner' | 'developer' | 'read_only' | null,
  authorizeCalls: [] as Array<{ action: string; orgId: string }>,
  stored: [] as unknown[],
  writes: [] as unknown[],
  writeResult: null as unknown,
  writeError: null as Error | null,
}));

vi.mock('../../src/services/project-store.js', () => ({
  getProjectByRef: vi.fn(async () => h.row),
}));
vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  decryptJson: () => ({ jwtSecret: 'the-jwt-secret' }),
}));
vi.mock('../../src/services/signing-key-store.js', () => ({
  listAppliedSigningKeys: vi.fn(async () => h.stored),
  toSigningKeyResponse: (r: { id: string; status: string; createdAt: Date; updatedAt: Date }) => ({
    id: r.id,
    algorithm: 'ES256',
    status: r.status,
    public_jwk: { kty: 'EC' },
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  }),
  writeSigningKeys: vi.fn(async (_project: unknown, write: unknown) => {
    h.writes.push(write);
    if (h.writeError) throw h.writeError;
    return h.writeResult;
  }),
}));

const REF = 'abcdefghijklmnopqrst';
const ROW = {
  ref: REF,
  orgId: 'org-1',
  encryptedSecrets: Buffer.from('blob'),
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
};
const LEGACY = {
  id: REF,
  algorithm: 'HS256',
  status: 'in_use',
  public_jwk: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};
const BASE = `/v1/projects/${REF}/config/auth/signing-keys`;

async function buildApp(authenticated = true): Promise<FastifyInstance> {
  const app = Fastify();
  const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
  const { can } = await import('@supastack/shared');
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
  const { signingKeysRoutes } = await import('../../src/routes/management/signing-keys.js');
  await app.register(
    async (mgmt) => {
      await mgmt.register(mgmtApiErrorsPlugin);
      await mgmt.register(fp(async (scope) => scope.register(signingKeysRoutes)));
    },
    { prefix: '/v1' },
  );
  return app;
}

const storedKey = (id: string, status: string) => ({
  id,
  status,
  createdAt: new Date('2026-02-01T00:00:00Z'),
  updatedAt: new Date('2026-02-02T00:00:00Z'),
});

beforeEach(() => {
  h.row = ROW;
  h.role = 'owner';
  h.authorizeCalls = [];
  h.stored = [];
  h.writes = [];
  h.writeResult = { id: 'new', status: 'standby' };
  h.writeError = null;
});

describe('GET …/signing-keys', () => {
  it('a project with no stored keys answers exactly as before', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: BASE });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      signing_keys: [{ algorithm: 'HS256', status: 'active', secret: 'the-jwt-secret' }],
      keys: [LEGACY],
    });
    expect(h.authorizeCalls).toEqual([{ action: 'signing_keys.read', orgId: 'org-1' }]);
  });

  it('a project with stored keys lists them, without any secret', async () => {
    h.stored = [storedKey(REF, 'previously_used'), storedKey('k1', 'in_use')];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: BASE });
    expect(res.statusCode).toBe(200);
    expect(res.json().keys.map((k: { id: string; status: string }) => [k.id, k.status])).toEqual([
      [REF, 'previously_used'],
      ['k1', 'in_use'],
    ]);
    expect(res.body).not.toContain('the-jwt-secret');
  });

  it('lets a read_only member read', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: BASE })).statusCode).toBe(200);
  });

  it('404s a project in an org the caller is not in, before any authorization', async () => {
    h.row = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: BASE });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', message: 'Project not found' });
    expect(h.authorizeCalls).toEqual([]);
  });

  it('401s without a session', async () => {
    const app = await buildApp(false);
    expect((await app.inject({ method: 'GET', url: BASE })).statusCode).toBe(401);
  });
});

describe('GET …/signing-keys/legacy', () => {
  it('no stored keys: the original secret as one key, with `secret`', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/legacy` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...LEGACY, secret: 'the-jwt-secret' });
  });

  it('stored keys: the legacy row with its current status', async () => {
    h.stored = [storedKey(REF, 'previously_used'), storedKey('k1', 'in_use')];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/legacy` });
    expect(res.json()).toMatchObject({
      id: REF,
      status: 'previously_used',
      secret: 'the-jwt-secret',
    });
  });

  it('403s when the org check fails, without the secret', async () => {
    h.role = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/legacy` });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('the-jwt-secret');
  });
});

describe('GET …/signing-keys/:id', () => {
  it('no stored keys: the legacy key by the project ref, without `secret`', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/${REF}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(LEGACY);
  });

  it('stored keys: the key by id', async () => {
    h.stored = [storedKey(REF, 'previously_used'), storedKey('k1', 'in_use')];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/k1` });
    expect(res.json()).toMatchObject({ id: 'k1', status: 'in_use' });
  });

  it('404s an unknown id', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `${BASE}/nope` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', message: 'Signing key not found' });
  });
});

describe('POST …/signing-keys', () => {
  it('201 with the created key; status defaults to standby', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload: { algorithm: 'ES256' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id: 'new', status: 'standby' });
    expect(h.writes).toEqual([
      { kind: 'create', algorithm: 'ES256', status: 'standby', privateJwk: undefined },
    ]);
    expect(h.authorizeCalls).toEqual([{ action: 'signing_keys.write', orgId: 'org-1' }]);
  });

  it('passes an imported private_jwk and an in_use status through', async () => {
    const app = await buildApp();
    const jwk = { kty: 'RSA', n: 'n', e: 'AQAB', d: 'd' };
    await app.inject({
      method: 'POST',
      url: BASE,
      payload: { algorithm: 'RS256', status: 'in_use', private_jwk: jwk },
    });
    expect(h.writes).toEqual([
      { kind: 'create', algorithm: 'RS256', status: 'in_use', privateJwk: jwk },
    ]);
  });

  it.each(['HS256', 'EdDSA'])('400s a %s key: not supported on this platform yet', async (alg) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload: { algorithm: alg } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'validation_failed' });
    expect(res.json().message).toMatch(/not supported on this platform yet/);
    expect(h.writes).toEqual([]);
  });

  it.each([
    ['no algorithm', {}],
    ['an unknown algorithm', { algorithm: 'HS512' }],
    ['a status upstream does not allow on create', { algorithm: 'ES256', status: 'revoked' }],
    ['a non-object private_jwk', { algorithm: 'ES256', private_jwk: 'pem' }],
  ])('400s %s', async (_name, payload) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('validation_failed');
    expect(h.writes).toEqual([]);
  });

  it('403s a read_only member', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload: { algorithm: 'ES256' } });
    expect(res.statusCode).toBe(403);
    expect(h.writes).toEqual([]);
  });

  it('lets a developer write', async () => {
    h.role = 'developer';
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload: { algorithm: 'ES256' } });
    expect(res.statusCode).toBe(201);
  });

  it('passes a store error through in the management envelope', async () => {
    const { ManagementApiError } = await import('../../src/plugins/mgmt-api-errors.js');
    h.writeError = new ManagementApiError(409, 'busy', 'signing_key_change_in_progress', {});
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: BASE, payload: { algorithm: 'ES256' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'signing_key_change_in_progress' });
  });
});

describe('POST …/signing-keys/legacy', () => {
  it('201 with the legacy key', async () => {
    h.writeResult = LEGACY;
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: `${BASE}/legacy` });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(LEGACY);
    expect(h.writes).toEqual([{ kind: 'legacy' }]);
  });

  it('404s a project in another org', async () => {
    h.row = null;
    const app = await buildApp();
    expect((await app.inject({ method: 'POST', url: `${BASE}/legacy` })).statusCode).toBe(404);
    expect(h.writes).toEqual([]);
  });
});

describe('PATCH …/signing-keys/:id', () => {
  it('200 with the key after the status change', async () => {
    h.writeResult = { id: 'k1', status: 'in_use' };
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `${BASE}/k1`,
      payload: { status: 'in_use' },
    });
    expect(res.statusCode).toBe(200);
    expect(h.writes).toEqual([{ kind: 'update', id: 'k1', status: 'in_use' }]);
  });

  it.each([{}, { status: 'active' }])('400s a bad body %j', async (payload) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PATCH', url: `${BASE}/k1`, payload });
    expect(res.statusCode).toBe(400);
    expect(h.writes).toEqual([]);
  });

  it('403s a read_only member', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `${BASE}/k1`,
      payload: { status: 'revoked' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('DELETE …/signing-keys/:id', () => {
  it('200 with the deleted key', async () => {
    h.writeResult = { id: 'k1', status: 'revoked' };
    const app = await buildApp();
    const res = await app.inject({ method: 'DELETE', url: `${BASE}/k1` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'k1', status: 'revoked' });
    expect(h.writes).toEqual([{ kind: 'delete', id: 'k1' }]);
  });

  it('403s when the caller is not in the org', async () => {
    h.role = null;
    const app = await buildApp();
    expect((await app.inject({ method: 'DELETE', url: `${BASE}/k1` })).statusCode).toBe(403);
    expect(h.writes).toEqual([]);
  });
});
