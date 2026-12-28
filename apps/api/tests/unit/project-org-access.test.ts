/**
 * The /api/v1 project handlers check the caller's role IN THE PROJECT'S OWN ORG
 * (not the highest role they hold anywhere). For each handler:
 *   member of the owning org at the right tier → allowed
 *   member at too low a tier                  → 403
 *   member of another org (even its owner)    → 403 (authorizeOrg: "not a member")
 *   unauthenticated                           → 401
 * db and the side-effecting services are mocked; authorizeOrg is a faithful fake
 * of the rbac plugin (membership map + the real permission matrix).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { can, errors, type Action, type Role } from '@supastack/shared';

const ORG = 'orgaaaaaaaaaaaaaaaaa';
const REF = 'projaaaaaaaaaaaaaaaa';

const h = vi.hoisted(() => ({
  /** answers for `.limit()` calls, in order; falls back to `row` */
  queue: [] as unknown[][],
  row: {} as Record<string, unknown>,
  /** answer when a select chain is awaited without `.limit()` (lists) */
  list: [] as unknown[],
  joined: false,
  sideEffects: [] as string[],
}));

vi.mock('@supastack/db', () => {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      from: () => c,
      innerJoin: () => {
        h.joined = true;
        return c;
      },
      leftJoin: () => c,
      where: () => c,
      orderBy: () => c,
      limit: async () => h.queue.shift() ?? [h.row],
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve(h.list).then(res, rej),
    };
    return c;
  };
  const insertValues = () => {
    const p = Promise.resolve(undefined);
    return Object.assign(p, { returning: async () => [{ id: 'run1' }] });
  };
  return {
    db: () => ({
      select: () => chain(),
      insert: () => ({ values: insertValues }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    }),
    schema: new Proxy({}, { get: () => new Proxy({}, { get: (_t, k) => String(k) }) }),
    allocatePorts: vi.fn(),
    assignPortsToInstance: vi.fn(),
  };
});
vi.mock('bullmq', () => ({
  Queue: class {
    add = async () => void h.sideEffects.push('queue.add');
  },
}));
vi.mock('ioredis', () => ({ Redis: class {} }));
vi.mock('@supastack/backup-store', () => ({
  LocalDiskStore: class {
    get = async () => 'dump-bytes';
  },
  S3Store: class {},
}));
vi.mock('../../src/services/secret-store.js', () => ({
  listSecrets: async () => [{ name: 'A', value: 'sha' }],
  setSecrets: async () => void h.sideEffects.push('secrets.set'),
  deleteSecrets: async () => void h.sideEffects.push('secrets.delete'),
}));
vi.mock('../../src/services/pg-password-reset.js', () => ({
  resetPgPasswordForInstance: async () => void h.sideEffects.push('pg.reset'),
  InstanceNotFoundForResetError: class extends Error {},
  InstanceNotResettableError: class extends Error {},
  PerInstanceDbUnreachableError: class extends Error {},
}));
vi.mock('../../src/services/pooler-reconciler-client.js', () => ({
  enqueueReconcilerJob: async () => void h.sideEffects.push('reconciler.enqueue'),
}));
vi.mock('../../src/services/vault-enable-client.js', () => ({
  findInFlightVaultEnable: async () => null,
  enqueueVaultEnable: async () => {
    h.sideEffects.push('vault.enable');
    return 'job1';
  },
}));
vi.mock('../../src/services/cert-probe.js', () => ({ probeHttpsCert: async () => null }));

const { instancesRoutes } = await import('../../src/routes/instances.js');
const { backupsRoutes } = await import('../../src/routes/backups.js');
const { secretsDashboardRoutes } = await import('../../src/routes/secrets-dashboard.js');
const { resetPgPasswordRoutes } = await import('../../src/routes/reset-pg-password.js');
const { vaultEnableRoutes } = await import('../../src/routes/vault-enable.js');
const { poolerReregisterRoutes } = await import('../../src/routes/pooler-reregister.js');
const { signDownloadToken } = await import('../../src/services/download-tokens.js');

type Caller = { memberships: Record<string, Role> } | null;

async function buildApp(caller: Caller): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  const requireAuth = () => {
    if (!caller) throw errors.unauthenticated();
    // `role` is the highest role anywhere; it must decide nothing here.
    return { id: 'u1', email: 'u@x.dev', role: 'owner' as Role };
  };
  app.decorate('requireAuth', requireAuth);
  app.decorate('authorizeOrg', async (_req: unknown, action: Action, orgId: string) => {
    requireAuth();
    const role = caller!.memberships[orgId];
    if (!role) throw errors.forbidden(`not a member of organization '${orgId}'`);
    if (!can(role, action)) throw errors.forbidden(`role '${role}' cannot '${action}'`);
    return role;
  });
  await app.register(instancesRoutes, { prefix: '/api/v1' });
  await app.register(backupsRoutes, { prefix: '/api/v1' });
  await app.register(secretsDashboardRoutes);
  await app.register(resetPgPasswordRoutes);
  await app.register(vaultEnableRoutes);
  await app.register(poolerReregisterRoutes);
  return app;
}

beforeEach(() => {
  process.env.SESSION_SECRET = 's'.repeat(64);
  h.queue = [];
  h.row = { ref: REF, orgId: ORG, status: 'running', storeKey: 'k', id: 'b1' };
  h.list = [];
  h.joined = false;
  h.sideEffects = [];
});

const memberOf = (role: Role): Caller => ({ memberships: { [ORG]: role } });
// owns a different org it created — the highest role anywhere, but not in ORG
const ownerElsewhere: Caller = { memberships: { otherorgaaaaaaaaaaaa: 'owner' } };

type Case = {
  name: string;
  method: 'GET' | 'POST' | 'DELETE';
  url: () => string;
  payload?: unknown;
  /** lowest role that is allowed */
  allowed: Role;
  /** a role one tier too low, if any */
  tooLow?: Role;
  ok: number;
  effect?: string;
  setup?: () => void;
};

const CASES: Case[] = [
  {
    name: 'backups list',
    method: 'GET',
    url: () => `/api/v1/instances/${REF}/backups`,
    allowed: 'read_only',
    ok: 200,
  },
  {
    name: 'backup create',
    method: 'POST',
    url: () => `/api/v1/instances/${REF}/backups`,
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 202,
    effect: 'queue.add',
  },
  {
    name: 'backup download',
    method: 'GET',
    url: () => `/api/v1/instances/${REF}/backups/b1/download?t=${signDownloadToken(REF, 'b1')}`,
    allowed: 'read_only',
    ok: 200,
    setup: () => {
      // org lookup, backup row, then the installation row (no row = local store)
      h.queue = [[h.row], [h.row], []];
    },
  },
  {
    name: 'secrets list',
    method: 'GET',
    url: () => `/api/v1/projects/${REF}/secrets`,
    allowed: 'read_only',
    ok: 200,
  },
  {
    name: 'secrets set',
    method: 'POST',
    url: () => `/api/v1/projects/${REF}/secrets`,
    payload: [{ name: 'MY_KEY', value: 'v' }],
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 201,
    effect: 'secrets.set',
  },
  {
    name: 'secrets delete',
    method: 'DELETE',
    url: () => `/api/v1/projects/${REF}/secrets`,
    payload: ['MY_KEY'],
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'secrets.delete',
  },
  {
    name: 'reset postgres password',
    method: 'POST',
    url: () => `/api/v1/instances/${REF}/reset-pg-password`,
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'pg.reset',
    setup: () => {
      h.row = { ...h.row, status: 'completed' }; // reconciler run already finished
    },
  },
  {
    name: 'vault enable',
    method: 'POST',
    url: () => `/api/v1/projects/${REF}/vault/enable`,
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 202,
    effect: 'vault.enable',
  },
  {
    name: 'pooler re-register',
    method: 'POST',
    url: () => `/api/v1/pooler/tenants/${REF}/re-register`,
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'reconciler.enqueue',
    setup: () => {
      // the project is running; the reconciler run it starts finishes at once
      h.queue = [[h.row]];
      h.row = { ...h.row, status: 'completed' };
    },
  },
];

describe("project handlers check the caller's role in the project's org", () => {
  for (const c of CASES) {
    const inject = (app: FastifyInstance) =>
      app.inject({ method: c.method, url: c.url(), payload: c.payload as never });

    it(`happy: ${c.name} — ${c.allowed} of the owning org → ${c.ok}`, async () => {
      c.setup?.();
      const app = await buildApp(memberOf(c.allowed));
      const res = await inject(app);
      expect(res.statusCode).toBe(c.ok);
      if (c.effect) expect(h.sideEffects).toContain(c.effect);
      await app.close();
    });

    if (c.tooLow) {
      it(`sad: ${c.name} — ${c.tooLow} of the owning org → 403, nothing done`, async () => {
        c.setup?.();
        const app = await buildApp(memberOf(c.tooLow!));
        expect((await inject(app)).statusCode).toBe(403);
        expect(h.sideEffects).toEqual([]);
        await app.close();
      });
    }

    it(`sad: ${c.name} — owner of another org → 403, nothing done`, async () => {
      c.setup?.();
      const app = await buildApp(ownerElsewhere);
      expect((await inject(app)).statusCode).toBe(403);
      expect(h.sideEffects).toEqual([]);
      await app.close();
    });

    it(`sad: ${c.name} — unauthenticated → 401`, async () => {
      c.setup?.();
      const app = await buildApp(null);
      expect((await inject(app)).statusCode).toBe(401);
      await app.close();
    });
  }
});

describe('backup download links are bound to their project', () => {
  it("sad: a link issued for another project's backup is refused → 403", async () => {
    // the caller belongs to REF's org, but the token was signed for a different ref
    const t = signDownloadToken('otherprojaaaaaaaaaaa', 'b1');
    const app = await buildApp(memberOf('owner'));
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/instances/${REF}/backups/b1/download?t=${t}`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/download token/);
    await app.close();
  });

  it('happy: the list hands out links signed for this project', async () => {
    h.list = [{ id: 'b1', status: 'completed' }];
    const app = await buildApp(memberOf('read_only'));
    const res = await app.inject({ method: 'GET', url: `/api/v1/instances/${REF}/backups` });
    const url = res.json()[0].downloadUrl as string;
    const t = new URL(url, 'http://x').searchParams.get('t')!;
    const { verifyDownloadToken } = await import('../../src/services/download-tokens.js');
    expect(verifyDownloadToken(t, REF, 'b1')).toBe(true);
    expect(verifyDownloadToken(t, 'otherprojaaaaaaaaaaa', 'b1')).toBe(false);
    await app.close();
  });
});

describe('GET /api/v1/instances lists only the caller’s projects', () => {
  const inst = (ref: string) => ({
    ref,
    name: ref,
    status: 'running',
    portKong: 1,
    portStudio: 2,
    portPostgres: 3,
    portPooler: 4,
    portAnalytics: 5,
  });

  it("happy: rows come from a join on the caller's memberships, each shown with the role in its own org", async () => {
    h.list = [
      { inst: inst('aaaaaaaaaaaaaaaaaaaa'), role: 'read_only' },
      { inst: inst('bbbbbbbbbbbbbbbbbbbb'), role: 'developer' },
    ];
    const app = await buildApp(memberOf('read_only'));
    const res = await app.inject({ method: 'GET', url: '/api/v1/instances' });
    expect(res.statusCode).toBe(200);
    expect(h.joined).toBe(true);
    const [ro, dev] = res.json();
    // read_only in that org: no internal ports, even though the caller owns another org
    expect(ro.ports).toEqual({ kong: 1, studio: 2 });
    expect(dev.ports.postgres).toBe(3);
    await app.close();
  });

  it('sad: a caller in no org sees an empty list', async () => {
    h.list = [];
    const app = await buildApp({ memberships: {} });
    const res = await app.inject({ method: 'GET', url: '/api/v1/instances' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    await app.close();
  });

  it('sad: unauthenticated → 401', async () => {
    const app = await buildApp(null);
    expect((await app.inject({ method: 'GET', url: '/api/v1/instances' })).statusCode).toBe(401);
    await app.close();
  });
});
