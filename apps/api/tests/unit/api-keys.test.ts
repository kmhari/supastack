/**
 * /v1/projects/:ref/api-keys* (upstream `v1-*-project-api-key*` and
 * `v1-*-project-legacy-api-keys`). The store (services/api-key-store.ts) is a
 * fake here except its response mapping; its own tests are api-key-store.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ApiKeySchema, AppError, errors, type Action } from '@supastack/shared';

// Built at run time: a made-up key written out in full trips secret scanners.
const SECRET = ['sb', 'secret', 'S'.repeat(22), 's'.repeat(8)].join('_');
const PUB = 'sb_publishable_PPPPPPPPPPPPPPPPPPPPPP_pppppppp';

const h = vi.hoisted(() => ({
  row: null as unknown,
  // role the caller holds in the project's org; null = not a member
  role: 'owner' as 'owner' | 'developer' | 'read_only' | null,
  authorizeCalls: [] as Array<{ action: string; orgId: string }>,
  keys: [] as Record<string, unknown>[],
  writes: [] as unknown[],
  writeError: null as Error | null,
  gateway: true,
}));

vi.mock('../../src/services/project-store.js', () => ({
  getProjectByRef: vi.fn(async () => h.row),
}));

vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  // the project's secrets blob, or a stored key's envelope (plain JSON here)
  decryptJson: (b: unknown) =>
    b === 'blob'
      ? {
          anonKey: 'ANON.JWT',
          serviceRoleKey: 'SERVICE.JWT',
          jwtSecret: 'x',
          ...(h.gateway ? { gateway: { publicJwk: {} } } : {}),
        }
      : JSON.parse(String(b)),
}));

vi.mock('../../src/services/api-key-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/api-key-store.js')>();
  const find = (id: string) => h.keys.find((k) => k.id === id) ?? null;
  return {
    toApiKeyResponse: actual.toApiKeyResponse,
    SECRET_JWT_TEMPLATE: actual.SECRET_JWT_TEMPLATE,
    listApiKeys: async () => h.keys,
    getApiKey: async (_ref: string, id: string) => find(id),
    updateApiKey: async (_ref: string, id: string, patch: Record<string, unknown>) => {
      const k = find(id);
      if (k) Object.assign(k, patch);
      return k;
    },
    writeApiKey: async (project: unknown, write: { kind: string; id?: string; type?: string }) => {
      h.writes.push({ project, write });
      if (h.writeError) throw h.writeError;
      if (write.kind === 'delete') return find(write.id!);
      return key('new', write.type!, write.type === 'secret' ? SECRET : PUB);
    },
  };
});

const ROW = { ref: 'ref123', orgId: 'org-1', encryptedSecrets: 'blob' };

function key(id: string, type: string, full: string) {
  return {
    id,
    type,
    name: `${type}_key`,
    description: null,
    encryptedKey: JSON.stringify({ key: full }),
    prefix: full.slice(0, 15),
    hash: 'h',
    secretJwtTemplate: type === 'secret' ? { role: 'service_role' } : null,
    pending: null,
    insertedAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  };
}

async function buildApp(authenticated = true): Promise<FastifyInstance> {
  const app = Fastify();
  const { mgmtApiErrorsPlugin } = await import('../../src/plugins/mgmt-api-errors.js');
  const { can } = await import('@supastack/shared');
  await app.register(mgmtApiErrorsPlugin);
  app.decorate('requireAuth', (_req: FastifyRequest) => {
    if (!authenticated) throw new AppError(401, 'unauthenticated', 'Unauthorized');
    return { id: 'user-1', email: 'u@example.com', role: 'owner' as const };
  });
  app.decorate('authorize', () => {});
  app.decorate('authorizeOrg', async (_req: FastifyRequest, action: Action, orgId: string) => {
    h.authorizeCalls.push({ action, orgId });
    if (!h.role) throw errors.forbidden(`not a member of organization '${orgId}'`);
    if (!can(h.role, action)) throw errors.forbidden(`role '${h.role}' is not allowed`);
    return h.role;
  });
  const { apiKeysRoutes } = await import('../../src/routes/management/api-keys.js');
  await app.register(fp(async (scope) => scope.register(apiKeysRoutes)));
  return app;
}

const json = (method: 'POST' | 'PATCH', url: string, payload: unknown) => ({
  method,
  url,
  payload: JSON.stringify(payload),
  headers: { 'content-type': 'application/json' },
});

beforeEach(() => {
  h.row = ROW;
  h.role = 'owner';
  h.authorizeCalls = [];
  h.keys = [key('p1', 'publishable', PUB), key('s1', 'secret', SECRET)];
  h.writes = [];
  h.writeError = null;
  h.gateway = true;
});

describe('GET /projects/:ref/api-keys', () => {
  it('lists the legacy keys (id = name) then the stored ones, secret keys masked', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.map((k: { id: string; type: string }) => [k.id, k.type])).toEqual([
      ['anon', 'legacy'],
      ['service_role', 'legacy'],
      ['p1', 'publishable'],
      ['s1', 'secret'],
    ]);
    expect(body[2]).toMatchObject({
      api_key: PUB,
      prefix: PUB.slice(0, 15),
      name: 'publishable_key',
    });
    expect(body[3]).toMatchObject({
      api_key: 'sb_secret_SSSSS',
      secret_jwt_template: { role: 'service_role' },
      inserted_at: '2026-01-01T00:00:00.000Z',
    });
    expect(res.body).not.toContain(SECRET);
  });

  it('reveal=true shows secret keys whole to a caller who may see credentials', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys?reveal=true' });
    expect(res.json()[3].api_key).toBe(SECRET);
    expect(h.authorizeCalls).toEqual([{ action: 'instance.reveal-credentials', orgId: 'org-1' }]);
  });

  it('reveal=true without that permission still masks, and does not fail the list', async () => {
    h.role = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys?reveal=true' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    expect(res.json()[2].api_key).toBe(PUB); // publishable keys are always shown
  });

  it('404s an unknown project; 401s without auth', async () => {
    h.row = null;
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: '/projects/x/api-keys' })).statusCode).toBe(404);
    const anon = await buildApp(false);
    expect((await anon.inject({ method: 'GET', url: '/projects/x/api-keys' })).statusCode).toBe(
      401,
    );
  });
});

describe('POST /projects/:ref/api-keys', () => {
  it('creates a publishable key → 201, authorized with api_keys.write', async () => {
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', { type: 'publishable', name: 'web_app' }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ type: 'publishable', api_key: PUB });
    expect(h.authorizeCalls[0]).toEqual({ action: 'api_keys.write', orgId: 'org-1' });
    expect(h.writes).toEqual([
      {
        project: { ref: 'ref123', hasGatewayKey: true },
        write: { kind: 'create', type: 'publishable', name: 'web_app', description: null },
      },
    ]);
  });

  it('creates a secret key with the service_role template; the response masks it', async () => {
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', {
        type: 'secret',
        name: 'backend',
        description: 'server',
        secret_jwt_template: { role: 'service_role' },
      }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json().api_key).toBe('sb_secret_SSSSS');
  });

  it.each([
    ['another role', { type: 'secret', name: 'backend', secret_jwt_template: { role: 'anon' } }],
    [
      'extra claims',
      { type: 'secret', name: 'backend', secret_jwt_template: { role: 'service_role', x: 1 } },
    ],
    [
      'a publishable key',
      { type: 'publishable', name: 'web_app', secret_jwt_template: { role: 'service_role' } },
    ],
  ])('400s a template with %s', async (_n, body) => {
    const app = await buildApp();
    const res = await app.inject(json('POST', '/projects/ref123/api-keys', body));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('validation_failed');
    expect(h.writes).toEqual([]);
  });

  it.each([
    ['too short', 'abc'],
    ['uppercase', 'WebApp'],
    ['a leading digit', '1web'],
    ['a reserved name', 'service_role'],
    ['a hyphen', 'web-app'],
  ])('400s a name that is %s', async (_n, name) => {
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', { type: 'secret', name }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('validation_failed');
  });

  it('400s an unknown type', async () => {
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', { type: 'legacy', name: 'web_app' }),
    );
    expect(res.statusCode).toBe(400);
  });

  it('passes the store errors through (unsupported project, cap)', async () => {
    const { ManagementApiError } = await import('../../src/plugins/mgmt-api-errors.js');
    h.writeError = new ManagementApiError(400, 'old project', 'not_supported_for_project', {});
    h.gateway = false;
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', { type: 'publishable', name: 'web_app' }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('not_supported_for_project');
    expect((h.writes[0] as { project: unknown }).project).toEqual({
      ref: 'ref123',
      hasGatewayKey: false,
    });
  });

  it('403s a read_only member', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    const res = await app.inject(
      json('POST', '/projects/ref123/api-keys', { type: 'publishable', name: 'web_app' }),
    );
    expect(res.statusCode).toBe(403);
    expect(h.writes).toEqual([]);
  });
});

describe('GET /projects/:ref/api-keys/:id', () => {
  it.each([
    ['anon', 'ANON.JWT'],
    ['service_role', 'SERVICE.JWT'],
  ])('returns the legacy %s key in the upstream shape', async (id, apiKey) => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: `/projects/ref123/api-keys/${id}` });
    expect(res.statusCode).toBe(200);
    expect(ApiKeySchema.parse(res.json())).toEqual({
      name: id,
      id,
      type: 'legacy',
      api_key: apiKey,
    });
    expect(h.authorizeCalls).toEqual([{ action: 'instance.reveal-credentials', orgId: 'org-1' }]);
  });

  it('a stored secret key is masked unless reveal=true', async () => {
    const app = await buildApp();
    const masked = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/s1' });
    expect(masked.json().api_key).toBe('sb_secret_SSSSS');
    const whole = await app.inject({
      method: 'GET',
      url: '/projects/ref123/api-keys/s1?reveal=true',
    });
    expect(whole.json().api_key).toBe(SECRET);
  });

  it('404s an unknown key id without echoing any key', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', message: 'API key not found' });
    expect(res.body).not.toContain('JWT');
  });

  it('403s when the org check fails', async () => {
    h.role = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/anon' });
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('JWT');
  });
});

describe('PATCH /projects/:ref/api-keys/:id', () => {
  it('renames and redescribes a key', async () => {
    const app = await buildApp();
    const res = await app.inject(
      json('PATCH', '/projects/ref123/api-keys/s1', { name: 'renamed', description: 'd' }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 's1', name: 'renamed', description: 'd' });
  });

  it('accepts the unchanged template on a secret key, refuses another', async () => {
    const app = await buildApp();
    const ok = await app.inject(
      json('PATCH', '/projects/ref123/api-keys/s1', {
        secret_jwt_template: { role: 'service_role' },
      }),
    );
    expect(ok.statusCode).toBe(200);
    const bad = await app.inject(
      json('PATCH', '/projects/ref123/api-keys/s1', { secret_jwt_template: { role: 'anon' } }),
    );
    expect(bad.statusCode).toBe(400);
  });

  it('404s an unknown or legacy key id, 400s a bad name, 403s read_only', async () => {
    const app = await buildApp();
    for (const id of ['nope', 'anon']) {
      const res = await app.inject(
        json('PATCH', `/projects/ref123/api-keys/${id}`, { name: 'abcd' }),
      );
      expect(res.statusCode).toBe(404);
    }
    const bad = await app.inject(json('PATCH', '/projects/ref123/api-keys/s1', { name: 'X' }));
    expect(bad.statusCode).toBe(400);
    h.role = 'read_only';
    const ro = await app.inject(json('PATCH', '/projects/ref123/api-keys/s1', { name: 'abcd' }));
    expect(ro.statusCode).toBe(403);
  });
});

describe('DELETE /projects/:ref/api-keys/:id', () => {
  it('deletes through the store and returns the key as it was (masked)', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/projects/ref123/api-keys/s1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 's1', api_key: 'sb_secret_SSSSS' });
    expect((h.writes[0] as { write: unknown }).write).toEqual({ kind: 'delete', id: 's1' });
  });

  it('404s a legacy key id without calling the store', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/projects/ref123/api-keys/anon' });
    expect(res.statusCode).toBe(404);
    expect(h.writes).toEqual([]);
  });

  it('passes a store 404 through; 403s read_only; 401s without auth', async () => {
    const { ManagementApiError } = await import('../../src/plugins/mgmt-api-errors.js');
    h.writeError = new ManagementApiError(404, 'API key not found', 'not_found', {});
    const app = await buildApp();
    expect(
      (await app.inject({ method: 'DELETE', url: '/projects/ref123/api-keys/nope' })).statusCode,
    ).toBe(404);
    h.role = 'read_only';
    expect(
      (await app.inject({ method: 'DELETE', url: '/projects/ref123/api-keys/s1' })).statusCode,
    ).toBe(403);
    const anon = await buildApp(false);
    expect(
      (await anon.inject({ method: 'DELETE', url: '/projects/ref123/api-keys/s1' })).statusCode,
    ).toBe(401);
  });
});

describe('/projects/:ref/api-keys/legacy', () => {
  it('GET answers enabled:true', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/projects/ref123/api-keys/legacy' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: true });
  });

  it('PUT enabled=true is a no-op 200', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/projects/ref123/api-keys/legacy?enabled=true',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: true });
  });

  it('PUT enabled=false is refused with a plain reason; a missing value is a 400', async () => {
    const app = await buildApp();
    const off = await app.inject({
      method: 'PUT',
      url: '/projects/ref123/api-keys/legacy?enabled=false',
    });
    expect(off.statusCode).toBe(400);
    expect(off.json().message).toMatch(/cannot be turned off on this platform yet/);
    const none = await app.inject({ method: 'PUT', url: '/projects/ref123/api-keys/legacy' });
    expect(none.statusCode).toBe(400);
  });

  it('PUT needs api_keys.write', async () => {
    h.role = 'read_only';
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/projects/ref123/api-keys/legacy?enabled=true',
    });
    expect(res.statusCode).toBe(403);
  });
});
