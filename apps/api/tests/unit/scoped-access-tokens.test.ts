/**
 * Scoped access tokens: /platform/profile/scoped-access-tokens and the three
 * documents Studio's token form reads (routes/permission-specs.ts).
 * db and the token mint are mocked; the checks on the request body are real.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ORG = 'orgaaaaaaaaaaaaaaaaa';
const REF = 'projaaaaaaaaaaaaaaaa';

const h = vi.hoisted(() => ({
  /** rows for `.orderBy()` (list) and `.limit()` (get one) */
  tokens: [] as unknown[],
  minted: [] as Array<{ source: string; opts: { scope?: unknown; expiresAt?: Date } }>,
}));

vi.mock('drizzle-orm', () => ({
  and: () => ({}),
  asc: () => ({}),
  desc: () => ({}),
  eq: () => ({}),
  inArray: () => ({}),
  isNotNull: () => ({}),
  isNull: () => ({}),
  sql: () => ({}),
}));

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({
        // awaited directly = the caller's org memberships
        where: () =>
          Object.assign(Promise.resolve([{ orgId: 'orgaaaaaaaaaaaaaaaaa' }]), {
            orderBy: async () => h.tokens,
            limit: async () => h.tokens.slice(0, 1),
          }),
      }),
    }),
  }),
  schema: new Proxy({}, { get: () => ({}) }),
}));
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  loadMasterKey: () => Buffer.alloc(32),
}));
vi.mock('../../src/services/project-store.js', () => ({
  authorizeInstanceOrg: vi.fn(),
  listProjectsForUser: async () => [{ ref: 'projaaaaaaaaaaaaaaaa', orgId: 'orgaaaaaaaaaaaaaaaaa' }],
}));
vi.mock('../../src/services/api-tokens.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mintApiToken: async (
    _tx: unknown,
    _userId: string,
    _label: string,
    source: string,
    opts: { scope?: unknown; expiresAt?: Date } = {},
  ) => {
    h.minted.push({ source, opts });
    return { raw: `sbp_fc${'a'.repeat(38)}`, id: 'tok-new', prefix: 'sbp_fcaaaaaa' };
  },
}));

const { platformMiscRoutes } = await import('../../src/routes/platform-misc.js');
const { permissionSpecRoutes } = await import('../../src/routes/permission-specs.js');

async function buildApp(tokenId?: string): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  app.decorate('requireAuth', () => ({
    id: 'u1',
    email: 'op@x.dev',
    role: 'owner' as const,
    tokenId,
  }));
  await app.register(platformMiscRoutes);
  return app;
}

const create = (app: FastifyInstance, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/platform/profile/scoped-access-tokens', payload });

beforeEach(() => {
  h.tokens = [];
  h.minted = [];
});

describe('POST /platform/profile/scoped-access-tokens', () => {
  it('happy: an org-limited token is stored with its limits and answered in upstream shape', async () => {
    const app = await buildApp();
    const res = await create(app, {
      name: 'ci',
      permissions: ['projects_read', 'edge_functions_secrets_read'],
      organization_slugs: [ORG],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      id: 'tok-new',
      name: 'ci',
      token_alias: 'sbp_fcaaaaaa',
      permissions: ['projects_read', 'edge_functions_secrets_read'],
      scope: 'organization',
      organization_slugs: [ORG],
      project_refs: [],
      last_used_at: null,
    });
    expect(res.json().token).toMatch(/^sbp_fc[a-f0-9]{38}$/);
    expect(Date.parse(res.json().expires_at)).toBeGreaterThan(Date.now());
    expect(h.minted).toHaveLength(1);
    expect(h.minted[0]!.source).toBe('studio');
    expect(h.minted[0]!.opts.scope).toEqual({
      permissions: ['projects_read', 'edge_functions_secrets_read'],
      organizationIds: [ORG],
    });
    await app.close();
  });

  it('happy: project list, no list at all, and a requested expiry', async () => {
    const app = await buildApp();
    const project = await create(app, { permissions: ['projects_read'], project_refs: [REF] });
    expect(project.json()).toMatchObject({ scope: 'project', project_refs: [REF] });
    expect(h.minted[0]!.opts.scope).toEqual({ permissions: ['projects_read'], projectRefs: [REF] });

    const at = new Date(Date.now() + 3_600_000).toISOString();
    const user = await create(app, { permissions: [], expires_at: at });
    expect(user.json()).toMatchObject({ scope: 'user', expires_at: at });
    expect(h.minted[1]!.opts.scope).toEqual({ permissions: [] });
    await app.close();
  });

  it('sad: refuses a bad body and stores nothing', async () => {
    const app = await buildApp();
    for (const payload of [
      { name: 'no permissions' },
      { permissions: ['projects_read', 'not_a_permission'] },
      { permissions: 'projects_read' },
      { permissions: ['projects_read'], organization_slugs: ['orgbbbbbbbbbbbbbbbbb'] },
      { permissions: ['projects_read'], project_refs: ['projbbbbbbbbbbbbbbbb'] },
      { permissions: ['projects_read'], organization_slugs: 'x' },
      { permissions: ['projects_read'], expires_at: '2020-01-01T00:00:00Z' },
      { permissions: ['projects_read'], expires_at: 'soon' },
    ]) {
      const res = await create(app, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(typeof res.json().message).toBe('string');
    }
    expect(h.minted).toHaveLength(0);
    await app.close();
  });

  it('sad: a request authenticated by a token cannot create one', async () => {
    const app = await buildApp('tok-existing');
    expect((await create(app, { permissions: ['projects_read'] })).statusCode).toBe(403);
    expect(h.minted).toHaveLength(0);
    await app.close();
  });
});

describe('GET /platform/profile/scoped-access-tokens', () => {
  const row = {
    id: 'tok1',
    name: 'ci',
    tokenAlias: 'sbp_fcaaaaaa',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    lastUsedAt: null,
    expiresAt: null,
    permissions: ['projects_read'],
    organizationIds: null,
    projectRefs: [REF],
  };

  it('happy: lists and reads one in upstream shape', async () => {
    h.tokens = [row];
    const app = await buildApp();
    const list = await app.inject({ method: 'GET', url: '/platform/profile/scoped-access-tokens' });
    expect(list.statusCode).toBe(200);
    expect(list.json().tokens).toHaveLength(1);
    const one = await app.inject({
      method: 'GET',
      url: '/platform/profile/scoped-access-tokens/tok1',
    });
    expect(one.json()).toEqual({
      id: 'tok1',
      name: 'ci',
      token_alias: 'sbp_fcaaaaaa',
      permissions: ['projects_read'],
      scope: 'project',
      organization_slugs: [],
      project_refs: [REF],
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: null,
      last_used_at: null,
    });
    await app.close();
  });

  it('sad: 404 when the token is not a scoped token of the caller', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/platform/profile/scoped-access-tokens/nope',
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('permission documents for Studio', () => {
  it('lists served routes that have permission ids, and nothing else', async () => {
    const app = Fastify();
    await app.register(permissionSpecRoutes);
    const ok = async () => ({});
    await app.register(
      async (v1) => {
        v1.get('/projects/:ref/secrets', ok);
        v1.post('/projects/:ref/secrets', ok);
        v1.get('/projects/:ref/config/auth/reveal', ok); // upstream names no ids
        v1.all('/*', ok);
      },
      { prefix: '/v1' },
    );
    app.post('/v2/projects/:ref/advisors/run', ok);
    app.get('/platform/projects/:ref', ok);

    const v1 = (await app.inject({ method: 'GET', url: '/api/v1-json' })).json();
    expect(v1.paths).toEqual({
      '/v1/projects/{ref}/secrets': {
        get: { 'x-fga-permissions': [['edge_functions_secrets_read']] },
        post: { 'x-fga-permissions': [['edge_functions_secrets_write']] },
      },
    });
    const v2 = (await app.inject({ method: 'GET', url: '/api/v2-json' })).json();
    expect(v2.paths).toEqual({
      '/v2/projects/{ref}/advisors/run': { post: { 'x-fga-permissions': [['advisors_read']] } },
    });
    const mcp = await app.inject({ method: 'GET', url: '/platform/mcp-tools-permissions' });
    expect(mcp.statusCode).toBe(200);
    expect(mcp.json()).toEqual({});
    await app.close();
  });
});
