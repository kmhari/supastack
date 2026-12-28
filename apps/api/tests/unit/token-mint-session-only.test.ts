/**
 * A request authenticated by a personal access token cannot create another
 * token: tokens are minted from a signed-in dashboard session only. Covers the
 * /api/v1 mint paths (the /platform ones are in access-tokens.test.ts).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { errors } from '@supastack/shared';

const minted = vi.hoisted(() => ({ count: 0 }));

vi.mock('@supastack/db', () => ({
  db: () => ({ insert: () => ({ values: async () => undefined }) }),
  schema: new Proxy({}, { get: () => new Proxy({}, { get: (_t, k) => String(k) }) }),
}));
vi.mock('../../src/services/api-tokens.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mintApiToken: async () => {
    minted.count++;
    return { raw: `sbp_${'a'.repeat(40)}`, id: 'tok-new', prefix: 'sbp_aaaaaaaa' };
  },
}));

const { authRoutes } = await import('../../src/routes/auth.js');
const { connectCliRoutes } = await import('../../src/routes/connect-cli.js');
const { cliLoginRoutes } = await import('../../src/routes/cli-login.js');

/** tokenId set = authenticated by a PAT; authed=false = no credential. */
async function buildApp(tokenId?: string, authed = true): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  app.decorate('requireAuth', () => {
    if (!authed) throw errors.unauthenticated();
    return { id: 'u1', email: 'u@x.dev', role: 'owner' as const, tokenId };
  });
  await app.register(authRoutes, { prefix: '/api/v1' });
  await app.register(connectCliRoutes, { prefix: '/api/v1' });
  await app.register(cliLoginRoutes);
  return app;
}

beforeEach(() => {
  minted.count = 0;
});

const MINTS = [
  { url: '/api/v1/auth/tokens', payload: { label: 'x' } },
  { url: '/api/v1/cli/mint-token', payload: { label: 'x' } },
  { url: '/api/v1/cli/login', payload: {} },
];

describe('token creation needs a dashboard session', () => {
  it.each(MINTS)('sad: POST $url with a PAT → 403, no token minted', async ({ url, payload }) => {
    const app = await buildApp('tok-existing');
    const res = await app.inject({ method: 'POST', url, payload });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/personal access token cannot create another token/);
    expect(minted.count).toBe(0);
    await app.close();
  });

  it.each(MINTS)('sad: POST $url unauthenticated → 401', async ({ url, payload }) => {
    const app = await buildApp(undefined, false);
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    await app.close();
  });

  it('happy: a dashboard session mints a token → 201', async () => {
    const app = await buildApp();
    for (const url of ['/api/v1/auth/tokens', '/api/v1/cli/mint-token']) {
      const res = await app.inject({ method: 'POST', url, payload: { label: 'x' } });
      expect(res.statusCode).toBe(201);
    }
    expect(minted.count).toBe(2);
    await app.close();
  });

  it('happy: a dashboard session reaches CLI login validation (not refused) → 422 on a bad body', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/cli/login', payload: {} });
    expect(res.statusCode).toBe(422);
    await app.close();
  });
});
