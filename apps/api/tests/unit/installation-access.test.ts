/**
 * Installation-wide actions (admin console, backup store, TLS, pooler
 * reconciler, the installation audit log) need an owner or administrator of the
 * installation's own org — the org setup created. Owning any other org does not
 * count. Covers the rbac plugin's authorizeInstallation (real plugin, mocked db)
 * and that each installation route goes through it.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { errors, type Role } from '@supastack/shared';

const h = vi.hoisted(() => ({
  installationOrgId: 'instorgaaaaaaaaaaaaa' as string | null,
  /** the caller's memberships: orgId → role */
  memberships: {} as Record<string, string>,
  /** which org the next membership lookup asks about */
  askedOrg: '' as string,
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    // remember which org authorizeOrg asks about (eq(organizationId, <org>))
    eq: (col: unknown, val: unknown) => {
      if (col === 'organization_id') h.askedOrg = String(val);
      return {};
    },
    and: () => ({}),
  };
});

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: (cols: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if ('orgId' in cols) {
              return h.installationOrgId === undefined ? [] : [{ orgId: h.installationOrgId }];
            }
            const role = h.memberships[h.askedOrg];
            return role ? [{ role }] : [];
          },
        }),
      }),
    }),
  }),
  schema: {
    setupState: { id: 'id', installationOrgId: 'installation_org_id' },
    organizationMembers: {
      organizationId: 'organization_id',
      userId: 'user_id',
      role: 'role',
    },
  },
}));

const { rbacPlugin } = await import('../../src/plugins/rbac.js');

async function buildPluginApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  app.decorate('requireAuth', () => {
    if (!authed) throw errors.unauthenticated();
    return { id: 'u1', email: 'u@x.dev', role: 'owner' as Role };
  });
  await app.register(rbacPlugin);
  app.get('/probe', async (req) => ({
    role: await app.authorizeInstallation(req, 'admin.console.read'),
  }));
  return app;
}

beforeEach(() => {
  h.installationOrgId = 'instorgaaaaaaaaaaaaa';
  h.memberships = {};
});

describe('authorizeInstallation (rbac plugin)', () => {
  it.each(['owner', 'administrator'])('happy: %s of the installation org passes', async (role) => {
    h.memberships = { instorgaaaaaaaaaaaaa: role };
    const app = await buildPluginApp();
    const res = await app.inject({ method: 'GET', url: '/probe' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ role });
    await app.close();
  });

  it.each(['developer', 'read_only'])('sad: %s of the installation org → 403', async (role) => {
    h.memberships = { instorgaaaaaaaaaaaaa: role };
    const app = await buildPluginApp();
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(403);
    await app.close();
  });

  it('sad: the owner of an org they created (not the installation org) → 403', async () => {
    h.memberships = { otherorgaaaaaaaaaaaa: 'owner' };
    const app = await buildPluginApp();
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(403);
    await app.close();
  });

  it('sad: before setup has named an installation org, nobody passes → 403', async () => {
    h.installationOrgId = null;
    h.memberships = { instorgaaaaaaaaaaaaa: 'owner' };
    const app = await buildPluginApp();
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(403);
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildPluginApp(false);
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(401);
    await app.close();
  });
});

// ── each installation route goes through authorizeInstallation ───────────────

vi.mock('../../src/services/caddy-reload.js', () => ({ reloadCaddy: vi.fn(async () => {}) }));
vi.mock('../../src/services/pooler-reconciler-client.js', () => ({
  enqueueReconcilerJob: vi.fn(),
  findInFlightRun: vi.fn(async () => null),
}));

const { orgRoutes } = await import('../../src/routes/org.js');
const { auditRoutes } = await import('../../src/routes/audit.js');
const { apexRoutes } = await import('../../src/routes/apex.js');
const { wildcardCertRoutes } = await import('../../src/routes/wildcard-certs.js');
const { poolerReconcilerRunRoutes } = await import('../../src/routes/pooler-reconciler-run.js');
const { poolerStatusRoutes } = await import('../../src/routes/pooler-status.js');
const { authRoutes } = await import('../../src/routes/auth.js');

/** admin: what authorizeInstallation answers; authed=false: no credential. */
async function buildRoutesApp(admin: boolean, authed = true): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  const requireAuth = () => {
    if (!authed) throw errors.unauthenticated();
    return { id: 'u1', email: 'u@x.dev', role: 'owner' as Role };
  };
  app.decorate('requireAuth', requireAuth);
  app.decorate('authorizeInstallation', async () => {
    requireAuth();
    if (!admin) throw errors.forbidden('not an installation admin');
    return 'owner' as Role;
  });
  await app.register(
    async (s) => {
      await s.register(orgRoutes);
      await s.register(auditRoutes);
      await s.register(apexRoutes);
      await s.register(wildcardCertRoutes);
      await s.register(authRoutes);
    },
    { prefix: '/api/v1' },
  );
  await app.register(poolerReconcilerRunRoutes);
  await app.register(poolerStatusRoutes);
  return app;
}

const INSTALLATION_ROUTES: Array<{
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
}> = [
  { method: 'GET', url: '/api/v1/org' },
  { method: 'PATCH', url: '/api/v1/org' },
  { method: 'PUT', url: '/api/v1/org/backup-store' },
  { method: 'GET', url: '/api/v1/audit' },
  { method: 'POST', url: '/api/v1/apex/recheck' },
  { method: 'POST', url: '/api/v1/apex/issue' },
  { method: 'POST', url: '/api/v1/wildcard-certs/initiate' },
  { method: 'POST', url: '/api/v1/wildcard-certs/verify' },
  { method: 'GET', url: '/api/v1/wildcard-certs/status' },
  { method: 'DELETE', url: '/api/v1/wildcard-certs' },
  { method: 'POST', url: '/api/v1/pooler/reconciler/run' },
  { method: 'GET', url: '/api/v1/pooler/status' },
];

describe('installation routes need an installation admin', () => {
  it.each(INSTALLATION_ROUTES)(
    'sad: $method $url → 403 for anyone who is not an installation admin',
    async (route) => {
      const app = await buildRoutesApp(false);
      const res = await app.inject({ ...route, payload: { kind: 'local' } });
      expect(res.statusCode).toBe(403);
      await app.close();
    },
  );

  it.each(INSTALLATION_ROUTES)('sad: $method $url → 401 unauthenticated', async (route) => {
    const app = await buildRoutesApp(false, false);
    const res = await app.inject({ ...route, payload: { kind: 'local' } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('happy: GET /api/v1/auth/me tells the web console whether the caller is an installation admin', async () => {
    for (const admin of [true, false]) {
      const app = await buildRoutesApp(admin);
      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ userId: 'u1', installationAdmin: admin });
      await app.close();
    }
  });
});
