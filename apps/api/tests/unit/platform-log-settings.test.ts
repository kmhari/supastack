import { errors } from '@supastack/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getLogSettings: vi.fn(),
  setLogDebugMode: vi.fn(),
  audit: vi.fn(),
  proxied: vi.fn(),
}));
vi.mock('../../src/services/log-settings.js', () => ({
  getLogSettings: h.getLogSettings,
  setLogDebugMode: h.setLogDebugMode,
}));
vi.mock('../../src/services/replication-store.js', () => ({ audit: h.audit }));

import { platformLogSettingsRoutes } from '../../src/routes/platform-log-settings.js';

const URL = '/platform/projects/abcdefghijklmnopqrst/analytics/log-settings';
let auth: 'member' | 'anonymous' | 'outsider' | 'read_only';
let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  auth = 'member';
  h.getLogSettings.mockResolvedValue({ orgId: 'org-1', mode: 'all' });
  app = Fastify();
  app.decorate('requireAuth', () => {
    if (auth === 'anonymous') throw errors.unauthenticated();
    return { id: 'user-1', email: 'user@example.test', role: 'owner' as const };
  });
  app.decorate('authorizeOrg', async (_req, action) => {
    if (auth === 'outsider') throw errors.forbidden('not a member');
    if (auth === 'read_only' && action === 'log_config.write') throw errors.forbidden('read only');
    return 'owner' as const;
  });
  // the analytics wildcard proxy these routes must win over
  app.all('/platform/projects/:ref/analytics/*', async () => {
    h.proxied();
    return { proxied: true };
  });
  await app.register(platformLogSettingsRoutes);
});

const patch = (payload: unknown) =>
  app.inject({ method: 'PATCH', url: URL, payload: payload as object });

describe('log settings', () => {
  it('happy: GET returns the stored mode and is not sent to the analytics proxy', async () => {
    const res = await app.inject({ url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ debug_mode: 'all' });
    expect(h.proxied).not.toHaveBeenCalled();
  });

  it('happy: PATCH stores the new mode, records it, and answers with the new state', async () => {
    const res = await patch({ debug_mode: 'errors_only' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ debug_mode: 'errors_only' });
    expect(h.setLogDebugMode).toHaveBeenCalledWith('abcdefghijklmnopqrst', 'errors_only');
    expect(h.audit).toHaveBeenCalledWith('user-1', 'log_config.update', 'abcdefghijklmnopqrst', {
      debug_mode: 'errors_only',
    });
  });

  it('happy: an unchanged mode or an empty body changes nothing and restarts nothing', async () => {
    expect((await patch({ debug_mode: 'all' })).json()).toEqual({ debug_mode: 'all' });
    expect((await patch({})).json()).toEqual({ debug_mode: 'all' });
    expect(h.setLogDebugMode).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('sad: an unknown mode is a 400 and nothing is stored', async () => {
    for (const body of [{ debug_mode: 'verbose' }, { debug_mode: 1 }, ['errors_only']]) {
      expect((await patch(body)).statusCode).toBe(400);
    }
    expect(h.setLogDebugMode).not.toHaveBeenCalled();
  });

  it('sad: no session is a 401, another organization a 403, an unknown project a 404', async () => {
    auth = 'anonymous';
    expect((await app.inject({ url: URL })).statusCode).toBe(401);
    expect((await patch({ debug_mode: 'errors_only' })).statusCode).toBe(401);
    auth = 'outsider';
    expect((await app.inject({ url: URL })).statusCode).toBe(403);
    expect((await patch({ debug_mode: 'errors_only' })).statusCode).toBe(403);
    auth = 'member';
    h.getLogSettings.mockResolvedValue(null);
    expect((await app.inject({ url: URL })).statusCode).toBe(404);
    expect(h.setLogDebugMode).not.toHaveBeenCalled();
  });

  it('sad: a read-only member can read the mode but not change it', async () => {
    auth = 'read_only';
    expect((await app.inject({ url: URL })).statusCode).toBe(200);
    expect((await patch({ debug_mode: 'errors_only' })).statusCode).toBe(403);
    expect(h.setLogDebugMode).not.toHaveBeenCalled();
  });
});
