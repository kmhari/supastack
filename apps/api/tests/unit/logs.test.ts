import { AppError } from '@supastack/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { mgmtApiErrorsPlugin } from '../../src/plugins/mgmt-api-errors.js';
import { logsRoutes } from '../../src/routes/management/logs.js';

const URL = '/v1/projects/aaaaaaaaaaaaaaaaaaaa/analytics/endpoints/logs.all';

async function buildApp(signedIn: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate('requireAuth', () => {
    if (!signedIn) throw new AppError(401, 'unauthenticated', 'PAT required');
    return { id: 'u1', email: 'a@b.c', role: 'owner' as const };
  });
  await app.register(
    async (mgmt) => {
      await mgmt.register(mgmtApiErrorsPlugin);
      await mgmt.register(logsRoutes);
    },
    { prefix: '/v1' },
  );
  return app;
}

describe('GET /v1/projects/:ref/analytics/endpoints/logs.all', () => {
  it('happy: a signed-in caller is told the endpoint is gone and where logs are now', async () => {
    const app = await buildApp(true);
    for (const qs of ['', '?service=api', '?sql=select%201']) {
      const res = await app.inject({ method: 'GET', url: URL + qs });
      expect(res.statusCode).toBe(410);
      expect(res.json().message).toContain(
        '/v1/projects/aaaaaaaaaaaaaaaaaaaa/analytics/endpoints/logs',
      );
    }
  });

  it('sad: no token is a 401, not a 410', async () => {
    const app = await buildApp(false);
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
  });
});
