/**
 * /v1 config reads check the caller's role in the project's own org
 * (authorizeOrg with the project's orgId) instead of their highest role
 * anywhere. Non-members keep the /v1 answer: 404 (the project is invisible).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { errors, type Role } from '@supastack/shared';

const ORG = 'orgaaaaaaaaaaaaaaaaa';
const REF = 'projaaaaaaaaaaaaaaaa';

const h = vi.hoisted(() => ({
  project: null as null | { ref: string; orgId: string; status: string },
  asked: [] as Array<[string, string]>,
  denied: false,
}));

vi.mock('../../src/services/project-store.js', () => ({
  getProjectByRef: async () => h.project,
}));
vi.mock('../../src/services/runtime-config-store.js', () => ({
  getConfig: async () => ({}),
  getPlaintextConfig: async () => ({}),
  patchConfig: vi.fn(),
  saveConfigOnly: vi.fn(),
}));
vi.mock('../../src/services/postgres-config-store.js', () => ({
  getPostgresConfig: async () => ({}),
  putPostgresConfig: vi.fn(),
}));
vi.mock('../../src/services/ssl-enforcement-store.js', () => ({
  getSslEnforcement: async () => ({
    currentConfig: { database: false },
    appliedSuccessfully: true,
  }),
  putSslEnforcement: vi.fn(),
}));
vi.mock('@supastack/db', () => ({
  db: () => ({
    insert: () => ({ values: async () => undefined }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  }),
  schema: new Proxy({}, { get: () => new Proxy({}, { get: (_t, k) => String(k) }) }),
}));
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  loadMasterKey: () => Buffer.alloc(32),
}));

const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
const { sslEnforcementRoutes } = await import('../../src/routes/management/ssl-enforcement.js');
const { postgresConfigRoutes } = await import('../../src/routes/management/postgres-config.js');
const { realtimeConfigRoutes } = await import('../../src/routes/management/realtime-config.js');
const { pgbouncerConfigRoutes } = await import('../../src/routes/management/pgbouncer-config.js');
const { postgrestConfigRoutes } = await import('../../src/routes/management/postgrest-config.js');
const { authConfigRoutes } = await import('../../src/routes/management/auth-config.js');

async function buildApp(authed = true): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(mgmtApiErrorsPlugin);
  const requireAuth = () => {
    if (!authed) throw errors.unauthenticated();
    return { id: 'u1', email: 'u@x.dev', role: 'owner' as Role };
  };
  app.decorate('requireAuth', requireAuth);
  app.decorate('authorizeOrg', async (_req: unknown, action: string, orgId: string) => {
    h.asked.push([action, orgId]);
    if (h.denied) throw errors.forbidden('denied');
    return 'read_only' as Role;
  });
  await app.register(
    async (s) => {
      await s.register(sslEnforcementRoutes);
      await s.register(postgresConfigRoutes);
      await s.register(realtimeConfigRoutes);
      await s.register(pgbouncerConfigRoutes);
      await s.register(postgrestConfigRoutes);
      await s.register(authConfigRoutes);
    },
    { prefix: '/v1' },
  );
  return app;
}

beforeEach(() => {
  h.project = { ref: REF, orgId: ORG, status: 'running' };
  h.asked = [];
  h.denied = false;
});

const READS: Array<[string, string]> = [
  [`/v1/projects/${REF}/ssl-enforcement`, 'database_config.read'],
  [`/v1/projects/${REF}/config/database/postgres`, 'database_config.read'],
  [`/v1/projects/${REF}/config/realtime`, 'data_api_config.read'],
  [`/v1/projects/${REF}/config/database/pgbouncer`, 'data_api_config.read'],
  [`/v1/projects/${REF}/postgrest`, 'data_api_config.read'],
  [`/v1/projects/${REF}/config/auth`, 'auth_config.read'],
  [`/v1/projects/${REF}/config/auth/reveal`, 'auth_config.read'],
];

describe("/v1 config reads check the caller's role in the project's org", () => {
  it.each(READS)('happy: GET %s asks for %s in the owning org → 200', async (url, action) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(h.asked).toEqual([[action, ORG]]);
    await app.close();
  });

  it.each(READS)('sad: GET %s refused in the owning org → 403', async (url) => {
    h.denied = true;
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403);
    await app.close();
  });

  it.each(READS)('sad: GET %s by a non-member (even an owner elsewhere) → 404', async (url) => {
    h.project = null;
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    expect(h.asked).toEqual([]);
    await app.close();
  });

  it.each(READS)('sad: GET %s unauthenticated → 401', async (url) => {
    const app = await buildApp(false);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    await app.close();
  });
});
