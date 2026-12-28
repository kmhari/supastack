import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const proxyMock = vi.hoisted(() => ({
  listBuckets: vi.fn(),
  createBucket: vi.fn(),
  getBucket: vi.fn(),
  updateBucket: vi.fn(),
  deleteBucket: vi.fn(),
  emptyBucket: vi.fn(),
  StorageUnreachableError: class StorageUnreachableError extends Error {
    code = 'storage_unreachable' as const;
  },
  StorageBadGatewayError: class StorageBadGatewayError extends Error {
    code = 'storage_bad_gateway' as const;
  },
}));
vi.mock('../../src/services/storage-buckets-proxy.js', () => proxyMock);

const serviceRoleMock = vi.hoisted(() => ({
  mintServiceRoleJwt: vi.fn(),
  InstanceNotFoundForServiceRoleError: class InstanceNotFoundForServiceRoleError extends Error {
    code = 'instance_not_found' as const;
  },
  _clearServiceRoleCache: () => {},
}));
vi.mock('../../src/services/service-role-jwt.js', () => serviceRoleMock);

const projectStoreMock = vi.hoisted(() => ({ getProjectByRef: vi.fn() }));
vi.mock('../../src/services/project-store.js', () => projectStoreMock);

const dbStatus = { value: 'running' as string };
vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (dbStatus.value ? [{ status: dbStatus.value, portKong: 30006 }] : []),
        }),
      }),
    }),
  }),
  schema: { supabaseInstances: { ref: 'ref', status: 'status', portKong: 'pk' } },
}));

vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));

const { storageBucketsRoutes } = await import('../../src/routes/management/storage-buckets.js');
const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
const { AppError, can } = await import('@supastack/shared');
type Action = import('@supastack/shared').Action;

const REF = 'bbbbbbbbbbbbbbbbbbbb';

// The caller's role in the project's org (what authorizeOrg resolves).
let orgRole: 'owner' | 'administrator' | 'developer' | 'read_only' = 'owner';

async function buildApp(authed = true): Promise<FastifyInstance> {
  const user = authed ? { id: 'u1', email: 'a@b.c', role: 'owner' as const } : null;
  const app = Fastify();
  app.decorate('requireAuth', () => {
    if (!user) throw new AppError(401, 'unauthenticated', 'PAT required');
    return user;
  });
  app.decorate('authorizeOrg', async (_req: unknown, action: Action) => {
    if (!can(orgRole, action)) throw new AppError(403, 'forbidden', `cannot ${action}`);
    return orgRole;
  });
  await app.register(
    async (mgmt) => {
      await mgmt.register(mgmtApiErrorsPlugin);
      await mgmt.register(storageBucketsRoutes);
    },
    { prefix: '/v1' },
  );
  return app;
}

beforeEach(() => {
  proxyMock.listBuckets.mockReset();
  proxyMock.createBucket.mockReset();
  proxyMock.getBucket.mockReset();
  proxyMock.updateBucket.mockReset();
  proxyMock.deleteBucket.mockReset();
  proxyMock.emptyBucket.mockReset();
  projectStoreMock.getProjectByRef.mockReset();
  projectStoreMock.getProjectByRef.mockResolvedValue({ ref: REF, orgId: 'org-a' });
  dbStatus.value = 'running';
  orgRole = 'owner';
});

// ── access: the caller's role in the project's org ───────────────────────────

describe("storage bucket access checks the caller's role in the project's org", () => {
  const writes = [
    { method: 'POST' as const, url: `/v1/projects/${REF}/storage/buckets`, payload: { name: 'x' } },
    { method: 'PATCH' as const, url: `/v1/projects/${REF}/storage/buckets/b1`, payload: {} },
    { method: 'DELETE' as const, url: `/v1/projects/${REF}/storage/buckets/b1` },
  ];

  it('happy: a developer of the owning org can write', async () => {
    orgRole = 'developer';
    proxyMock.createBucket.mockResolvedValue({ id: 'x' });
    proxyMock.updateBucket.mockResolvedValue({ id: 'b1' });
    proxyMock.deleteBucket.mockResolvedValue({ message: 'ok' });
    proxyMock.emptyBucket.mockResolvedValue({});
    const app = await buildApp();
    for (const w of writes) expect((await app.inject(w)).statusCode).toBe(200);
    await app.close();
  });

  it('sad: a read-only member gets 403 on every write and nothing is changed', async () => {
    orgRole = 'read_only';
    const app = await buildApp();
    for (const w of writes) expect((await app.inject(w)).statusCode).toBe(403);
    expect(proxyMock.createBucket).not.toHaveBeenCalled();
    expect(proxyMock.updateBucket).not.toHaveBeenCalled();
    expect(proxyMock.deleteBucket).not.toHaveBeenCalled();
    await app.close();
  });

  it('happy: a read-only member can read one bucket', async () => {
    orgRole = 'read_only';
    proxyMock.getBucket.mockResolvedValue({ id: 'b1' });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/v1/projects/${REF}/storage/buckets/b1` });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('sad: a member of another org (even its owner) gets 404 for reads and writes', async () => {
    projectStoreMock.getProjectByRef.mockResolvedValue(null);
    const app = await buildApp();
    for (const w of [
      ...writes,
      { method: 'GET' as const, url: `/v1/projects/${REF}/storage/buckets/b1` },
    ]) {
      expect((await app.inject(w)).statusCode).toBe(404);
    }
    expect(proxyMock.getBucket).not.toHaveBeenCalled();
    await app.close();
  });
});

// ── POST /v1/projects/:ref/storage/buckets ────────────────────────────────────

describe('POST /v1/projects/:ref/storage/buckets', () => {
  it('happy path with name → 200 with bucket object', async () => {
    proxyMock.createBucket.mockResolvedValue({ id: 'my-bucket', name: 'my-bucket', public: false });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/projects/${REF}/storage/buckets`,
      payload: { name: 'my-bucket' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('my-bucket');
    await app.close();
  });

  it('body with id only (Studio shape) → route calls createBucket and returns 200', async () => {
    proxyMock.createBucket.mockResolvedValue({ id: 'bucket-id', name: 'bucket-id', public: false });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/projects/${REF}/storage/buckets`,
      payload: { id: 'bucket-id' },
    });
    expect(res.statusCode).toBe(200);
    expect(proxyMock.createBucket).toHaveBeenCalledOnce();
    await app.close();
  });

  it('unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/projects/${REF}/storage/buckets`,
      payload: { name: 'x' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('proxy throws → 500', async () => {
    proxyMock.createBucket.mockRejectedValue(new Error('storage down'));
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/projects/${REF}/storage/buckets`,
      payload: { name: 'x' },
    });
    expect(res.statusCode).toBe(500);
    await app.close();
  });
});

// ── GET /v1/projects/:ref/storage/buckets/:id ─────────────────────────────────

describe('GET /v1/projects/:ref/storage/buckets/:id', () => {
  it('happy path → 200 with bucket shape', async () => {
    proxyMock.getBucket.mockResolvedValue({ id: 'b1', name: 'b1', public: false });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe('b1');
    await app.close();
  });

  it('unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('proxy throws StorageUnreachableError → 503', async () => {
    proxyMock.getBucket.mockRejectedValue(new proxyMock.StorageUnreachableError('not found'));
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});

// ── PATCH /v1/projects/:ref/storage/buckets/:id ───────────────────────────────

describe('PATCH /v1/projects/:ref/storage/buckets/:id', () => {
  it('happy path → 200 with updated shape', async () => {
    proxyMock.updateBucket.mockResolvedValue({ id: 'b1', name: 'b1', public: true });
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
      payload: { public: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().public).toBe(true);
    await app.close();
  });

  it('unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('proxy throws → 500', async () => {
    proxyMock.updateBucket.mockRejectedValue(new Error('storage error'));
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
      payload: {},
    });
    expect(res.statusCode).toBe(500);
    await app.close();
  });
});

// ── DELETE /v1/projects/:ref/storage/buckets/:id ──────────────────────────────

describe('DELETE /v1/projects/:ref/storage/buckets/:id', () => {
  it('happy path → 200', async () => {
    proxyMock.emptyBucket.mockResolvedValue({});
    proxyMock.deleteBucket.mockResolvedValue({ message: 'bucket deleted' });
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('proxy throws → 500', async () => {
    proxyMock.emptyBucket.mockResolvedValue({});
    proxyMock.deleteBucket.mockRejectedValue(new Error('delete failed'));
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/projects/${REF}/storage/buckets/b1`,
    });
    expect(res.statusCode).toBe(500);
    await app.close();
  });
});
