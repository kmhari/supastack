import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('drizzle-orm', () => ({ eq: () => ({}), and: () => ({}) }));

// Mutable membership set the db mock returns for the permissions query.
let memberships: { orgId: string; role?: string }[] = [];

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({
        where: async () => memberships,
        innerJoin: () => ({ where: async () => [] }),
      }),
    }),
  }),
  schema: { organizationMembers: {}, organizations: {}, supabaseInstances: {}, users: {} },
}));

vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  loadMasterKey: () => Buffer.alloc(32),
}));

const { platformMiscRoutes } = await import('../../src/routes/platform-misc.js');

async function buildApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  app.decorate('requireAuth', () => {
    if (!authed) throw Object.assign(new Error('unauthenticated'), { statusCode: 401 });
    return { id: 'u1', email: 'op@x.dev', role: 'owner' as const };
  });
  // Stub /v1/profile used by the platform profile delegation (feature 112)
  app.get('/v1/profile', async (_req, reply) => {
    if (!authed) return reply.status(401).send({ error: 'Unauthorized' });
    reply.send({ id: 'u1', primary_email: 'op@x.dev' });
  });
  await app.register(platformMiscRoutes);
  return app;
}

describe('GET /platform/profile (feature 084 — US1 bootstrap)', () => {
  it('happy: returns the operator profile with disabled_features', async () => {
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.gotrue_id).toBe('u1');
    expect(body.primary_email).toBe('op@x.dev');
    expect(body.disabled_features).toContain('billing:invoices');
    expect(body.disabled_features).toContain('projects:transfer');
    // org/member/project create must NOT be disabled
    expect(body.disabled_features).not.toContain('organizations:create');
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: '/platform/profile' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /platform/profile/permissions', () => {
  it('happy: one wildcard permission per org membership', async () => {
    memberships = [{ orgId: 'orgaaaaaaaaaaaaaaaaa' }, { orgId: 'orgbbbbbbbbbbbbbbbbb' }];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Array<{ organization_id: string; actions: string[] }>;
    expect(body).toHaveLength(2);
    expect(body[0]!.organization_id).toBe('orgaaaaaaaaaaaaaaaaa');
    expect(body[0]!.actions).toEqual(['%']);
    await app.close();
  });

  it('sad: zero-org operator → empty permission list', async () => {
    memberships = [];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    await app.close();
  });
});

describe('GET /platform/profile/permissions/v2', () => {
  type Body = { organizations: { slug: string; role: string; permissions: string[] }[] };

  it('happy: one entry per org, slug = the id v1 sends, role in upstream spelling', async () => {
    memberships = [
      { orgId: 'orgaaaaaaaaaaaaaaaaa', role: 'owner' },
      { orgId: 'orgbbbbbbbbbbbbbbbbb', role: 'read_only' },
    ];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    expect(res.statusCode).toBe(200);
    const { organizations } = res.json() as Body;
    expect(organizations.map((o) => [o.slug, o.role])).toEqual([
      ['orgaaaaaaaaaaaaaaaaa', 'owner'],
      ['orgbbbbbbbbbbbbbbbbb', 'readonly'],
    ]);
    expect(organizations[0]).toHaveProperty('projects', []);
    await app.close();
  });

  it('happy: an owner holds every id — Studio checks with includes(), no wildcard', async () => {
    memberships = [{ orgId: 'orgaaaaaaaaaaaaaaaaa', role: 'owner' }];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    const [org] = (res.json() as Body).organizations;
    expect(new Set(org!.permissions).size).toBe(103);
    // What the api-keys, logs and SQL screens ask for.
    for (const id of ['api_gateway_keys_read', 'analytics_logs_read', 'database_write'])
      expect(org!.permissions).toContain(id);
    expect(org!.permissions).not.toContain('%');
    await app.close();
  });

  it('sad: lower roles lose the ids rbac.ts denies them', async () => {
    memberships = [
      { orgId: 'orgaaaaaaaaaaaaaaaaa', role: 'read_only' },
      { orgId: 'orgbbbbbbbbbbbbbbbbb', role: 'developer' },
      { orgId: 'orgccccccccccccccccc', role: 'administrator' },
    ];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    const [readOnly, developer, administrator] = (res.json() as Body).organizations.map(
      (o) => o.permissions,
    );
    // read_only: reads and secrets, no writes, no audit log.
    for (const id of ['projects_read', 'api_gateway_keys_secret_read', 'organizations_create'])
      expect(readOnly).toContain(id);
    for (const id of ['database_write', 'members_write', 'audit_logs_read'])
      expect(readOnly).not.toContain(id);
    // developer: project writes, not org administration.
    // auth_signing_keys_write: rbac.ts gives signing_keys.write from developer up.
    for (const id of [
      'database_write',
      'audit_logs_read',
      'organization_projects_create',
      'auth_signing_keys_write',
    ])
      expect(developer).toContain(id);
    expect(readOnly).not.toContain('auth_signing_keys_write');
    for (const id of ['members_write', 'billing_write']) expect(developer).not.toContain(id);
    expect(administrator).toHaveLength(103);
    await app.close();
  });

  it('API-key writes go to developer and up; sad: a read-only member only reads the page', async () => {
    memberships = [
      { orgId: 'orgaaaaaaaaaaaaaaaaa', role: 'owner' },
      { orgId: 'orgbbbbbbbbbbbbbbbbb', role: 'administrator' },
      { orgId: 'orgccccccccccccccccc', role: 'developer' },
      { orgId: 'orgddddddddddddddddd', role: 'read_only' },
    ];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    const orgs = (res.json() as Body).organizations;
    expect(orgs).toHaveLength(4);
    for (const [i, { permissions }] of orgs.entries()) {
      // memberships order: owner, administrator, developer, read_only
      expect(permissions.includes('api_gateway_keys_write')).toBe(i < 3);
      // The pages and their GETs still need the read ids.
      expect(permissions).toContain('auth_signing_keys_read');
      expect(permissions).toContain('api_gateway_keys_read');
    }
    await app.close();
  });

  it('sad: zero-org operator → empty organizations, not a bare array', async () => {
    memberships = [];
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ organizations: [] });
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: '/platform/profile/permissions/v2' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /platform/projects/:ref/config/supavisor', () => {
  const url = '/platform/projects/abcdefghijklmnopqrst/config/supavisor';

  it('happy: a list whose primary entry is keyed by the project ref', async () => {
    const app = await buildApp(true);
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    // Studio does data.find((x) => x.identifier === ref).
    const primary = (res.json() as any[]).find((x) => x.identifier === 'abcdefghijklmnopqrst');
    expect(primary).toMatchObject({ database_type: 'PRIMARY', db_port: 6543, db_name: 'postgres' });
    expect(primary.connectionString).toBe(primary.connection_string);
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildApp(false);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    await app.close();
  });
});

describe('profile disabled_features', () => {
  it.each(['GET', 'POST'] as const)(
    '%s shows Database > Pipelines: the replication routes are real',
    async (method) => {
      const app = await buildApp(true);
      const res = await app.inject({ method, url: '/platform/profile' });
      expect(res.statusCode).toBe(200);
      expect(res.json().disabled_features).not.toContain('database:replication');
      // billing stays hidden
      expect(res.json().disabled_features).toContain('billing:invoices');
      // no third-party auth backend, so its tab is hidden too
      expect(res.json().disabled_features).toContain('authentication:third_party_auth');
      await app.close();
    },
  );
});
