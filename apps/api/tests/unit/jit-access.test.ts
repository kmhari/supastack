import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const projectStoreMock = vi.hoisted(() => ({
  getProjectByRef: vi.fn<(userId: string, ref: string) => Promise<{ ref: string } | null>>(),
}));
vi.mock('../../src/services/project-store.js', () => projectStoreMock);
vi.mock('../../src/services/ssl-enforcement-store.js', () => ({}));

async function buildApp(authenticated = true): Promise<FastifyInstance> {
  const app = Fastify();
  const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
  const { AppError } = await import('@supastack/shared');
  await app.register(mgmtApiErrorsPlugin);
  app.decorate('requireAuth', () => {
    if (!authenticated) throw new AppError(401, 'unauthenticated', 'Unauthorized');
    return { id: 'user-1', email: 'test@example.com', role: 'owner' as const };
  });
  app.decorate('authorize', () => {});
  app.decorate('authorizeOrg', async () => 'owner' as const);
  const { sslEnforcementRoutes } = await import('../../src/routes/management/ssl-enforcement.js');
  await app.register(sslEnforcementRoutes);
  return app;
}

// Studio's SSL card fetches this on every Database > Settings visit.
describe('GET /projects/:ref/jit-access', () => {
  it('happy: answers with upstream\u2019s "unavailable on this platform" shape', async () => {
    projectStoreMock.getProjectByRef.mockResolvedValue({ ref: 'ref123' });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/jit-access' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ state: 'unavailable', unavailableReason: 'platform_unsupported' });
    await app.close();
  });

  it('sad: a project outside the caller\u2019s organizations is a 404', async () => {
    projectStoreMock.getProjectByRef.mockResolvedValue(null);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/other/jit-access' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('sad: unauthenticated is a 401', async () => {
    const app = await buildApp(false);
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/jit-access' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
