import { deriveGotrueJwtSecret } from '@supastack/crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The second factor is enforced by the api, not only by Studio's redirect: a
 * password-only (aal1) dashboard session of an operator who has a verified
 * factor must not be served.
 */

delete process.env.SUPASTACK_APEX; // no OAuth branch: only the GoTrue session path
process.env.REDIS_URL = 'redis://stub:6379';
process.env.MASTER_KEY = Buffer.from('m'.repeat(32)).toString('base64');
const MASTER_KEY = Buffer.from(process.env.MASTER_KEY, 'base64');
const USER_ID = '11111111-1111-4111-8111-111111111111';

const h = vi.hoisted(() => ({ hasVerifiedMfaFactor: vi.fn() }));
vi.mock('../../src/services/mfa-factors.js', () => h);
vi.mock('ioredis', () => ({ Redis: class {} }));
vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({
      from: () => ({
        // user lookup ends in .limit(1); resolveRole awaits .where() directly
        where: () => ({
          limit: async () => [{ id: USER_ID, email: 'op@example.test' }],
          then: (resolve: (rows: unknown) => void) => resolve([{ role: 'owner' }]),
        }),
      }),
    }),
  }),
  schema: { users: {}, organizationMembers: {}, apiTokens: {} },
}));

import { authPlugin } from '../../src/plugins/auth.js';

function sessionToken(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: USER_ID,
    exp: Math.floor(Date.now() / 1000) + 600,
    ...claims,
  })}`;
  const sig = createHmac('sha256', deriveGotrueJwtSecret(MASTER_KEY)).update(body).digest();
  return `${body}.${sig.toString('base64url')}`;
}

let app: FastifyInstance;
const who = (token: string) =>
  app.inject({ url: '/who', headers: { authorization: `Bearer ${token}` } });

beforeEach(async () => {
  vi.clearAllMocks();
  h.hasVerifiedMfaFactor.mockResolvedValue(false);
  app = Fastify();
  await app.register(authPlugin);
  app.get('/who', async (req) => ({ id: app.requireAuth(req).id }));
});

describe('dashboard session assurance level', () => {
  it('happy: a password-only session of an operator with no second factor is served', async () => {
    const res = await who(sessionToken({ aal: 'aal1' }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: USER_ID });
    expect(h.hasVerifiedMfaFactor).toHaveBeenCalledWith(USER_ID);
  });

  it('happy: an aal2 session is served without looking up factors', async () => {
    h.hasVerifiedMfaFactor.mockResolvedValue(true);
    expect((await who(sessionToken({ aal: 'aal2' }))).statusCode).toBe(200);
    expect(h.hasVerifiedMfaFactor).not.toHaveBeenCalled();
  });

  it('sad: a password-only session of an enrolled operator is refused', async () => {
    h.hasVerifiedMfaFactor.mockResolvedValue(true);
    expect((await who(sessionToken({ aal: 'aal1' }))).statusCode).toBe(401);
  });

  it('sad: a session with no aal claim is held to the same rule', async () => {
    h.hasVerifiedMfaFactor.mockResolvedValue(true);
    expect((await who(sessionToken({}))).statusCode).toBe(401);
  });

  it('sad: a failed factor lookup refuses the session instead of waving it through', async () => {
    h.hasVerifiedMfaFactor.mockRejectedValue(new Error('db down'));
    expect((await who(sessionToken({ aal: 'aal1' }))).statusCode).toBe(401);
  });

  it('sad: a forged aal2 claim does not survive the signature check', async () => {
    h.hasVerifiedMfaFactor.mockResolvedValue(true);
    const [head, , sig] = sessionToken({ aal: 'aal1' }).split('.');
    const forged = Buffer.from(
      JSON.stringify({ sub: USER_ID, exp: Math.floor(Date.now() / 1000) + 600, aal: 'aal2' }),
    ).toString('base64url');
    expect((await who(`${head}.${forged}.${sig}`)).statusCode).toBe(401);
  });
});
