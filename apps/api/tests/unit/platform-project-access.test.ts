/**
 * /platform project handlers check the caller's role in the project's org:
 * rename (instance.update), GraphQL (database.write for a mutation), physical
 * restore (backup.restore), hook-enable (database.write), db-password
 * (instance.pg-password.reset), cron reads (project read); and SQL snippets
 * are only readable/updatable by their owner unless shared with the project.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { can, errors, type Action, type Role } from '@supastack/shared';

const ORG = 'orgaaaaaaaaaaaaaaaaa';
const REF = 'projaaaaaaaaaaaaaaaa';

const h = vi.hoisted(() => ({
  /** answers for `.limit()` / `.returning()` calls, in order; falls back to `row` */
  queue: [] as unknown[][],
  row: {} as Record<string, unknown>,
  /** the onConflictDoUpdate config of the last upsert */
  upsert: null as Record<string, unknown> | null,
  sideEffects: [] as string[],
}));

vi.mock('@supastack/db', () => {
  const next = async () => h.queue.shift() ?? [h.row];
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      from: () => c,
      innerJoin: () => c,
      leftJoin: () => c,
      where: () => c,
      orderBy: () => c,
      limit: next,
    };
    return c;
  };
  return {
    db: () => ({
      select: () => chain(),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: (cfg: Record<string, unknown>) => {
            h.upsert = cfg;
            return { returning: next };
          },
        }),
      }),
      update: () => ({
        set: () => ({ where: async () => void h.sideEffects.push('db.update') }),
      }),
    }),
    schema: new Proxy({}, { get: () => new Proxy({}, { get: (_t, k) => String(k) }) }),
    emitWebhookEvent: vi.fn(),
  };
});
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({ serviceRoleKey: 'srk' }),
  encryptJson: () => Buffer.alloc(0),
  loadMasterKey: () => Buffer.alloc(32),
  signSupabaseJwt: () => 'jwt',
}));
vi.mock('../../src/services/backups-mgmt-service.js', () => ({
  resolveBackupSeq: async () => 'backup-uuid',
  initiateRestore: async () => {
    h.sideEffects.push('restore');
    return { restore_job_id: 'j1' };
  },
  enqueueRestore: async () => undefined,
  listBackupsForPlatform: vi.fn(),
  hashRefToInt: () => 1,
  RestoreError: class extends Error {},
}));
vi.mock('../../src/services/pg-password-reset.js', () => ({
  resetPgPasswordForInstance: async () => void h.sideEffects.push('pg.reset'),
  InstanceNotFoundForResetError: class extends Error {},
  InstanceNotResettableError: class extends Error {},
  PerInstanceDbUnreachableError: class extends Error {},
}));
vi.mock('../../src/services/per-instance-pg.js', () => ({
  withPerInstancePg: async (_ref: string, fn: (pg: unknown) => unknown) => {
    h.sideEffects.push('per-instance-pg');
    return fn({ query: async () => ({ rows: [] }) });
  },
  InstanceNotRunningError: class extends Error {},
}));
vi.mock('../../src/services/platform-proxy-helpers.js', () => ({
  resolveInstance: async () => ({ portKong: 1 }),
  proxyToKong: async () => {
    h.sideEffects.push('graphql');
    return { status: 200, headers: {}, body: { data: {} } };
  },
}));

const { platformMiscRoutes, graphqlMayWrite } = await import('../../src/routes/platform-misc.js');

type Caller = { memberships: Record<string, Role>; id?: string } | null;

async function buildApp(caller: Caller): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err.message }),
  );
  const requireAuth = () => {
    if (!caller) throw errors.unauthenticated();
    return { id: caller.id ?? 'u1', email: 'u@x.dev', role: 'owner' as Role };
  };
  app.decorate('requireAuth', requireAuth);
  app.decorate('authorizeOrg', async (_req: unknown, action: Action, orgId: string) => {
    requireAuth();
    const role = caller!.memberships[orgId];
    if (!role) throw errors.forbidden(`not a member of organization '${orgId}'`);
    if (!can(role, action)) throw errors.forbidden(`role '${role}' cannot '${action}'`);
    return role;
  });
  await app.register(platformMiscRoutes);
  return app;
}

const memberOf = (role: Role): Caller => ({ memberships: { [ORG]: role } });
const ownerElsewhere: Caller = { memberships: { otherorgaaaaaaaaaaaa: 'owner' } };

beforeEach(() => {
  h.queue = [];
  h.row = { ref: REF, name: 'old', orgId: ORG, encryptedSecrets: null };
  h.upsert = null;
  h.sideEffects = [];
});

type Case = {
  name: string;
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  payload?: unknown;
  allowed: Role;
  tooLow?: Role;
  ok: number;
  effect?: string;
  /** handlers that look the project up through the caller's memberships answer 404 */
  outsider: 403 | 404;
};

const CASES: Case[] = [
  {
    name: 'rename project',
    method: 'PATCH',
    url: `/platform/projects/${REF}`,
    payload: { name: 'new' },
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'db.update',
    outsider: 404,
  },
  {
    name: 'project settings update',
    method: 'PATCH',
    url: `/platform/projects/${REF}/settings`,
    payload: { name: 'new' },
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'db.update',
    outsider: 404,
  },
  {
    name: 'GraphQL mutation',
    method: 'POST',
    url: `/platform/projects/${REF}/api/graphql`,
    payload: { query: 'mutation { insertIntoTodosCollection(objects: []) { affectedCount } }' },
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'graphql',
    outsider: 404,
  },
  {
    name: 'GraphQL query',
    method: 'POST',
    url: `/platform/projects/${REF}/api/graphql`,
    payload: { query: '{ todosCollection { edges { node { id } } } }' },
    allowed: 'read_only',
    ok: 200,
    effect: 'graphql',
    outsider: 404,
  },
  {
    name: 'physical restore',
    method: 'POST',
    url: `/platform/database/${REF}/backups/restore-physical`,
    payload: { id: 1 },
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 201,
    effect: 'restore',
    outsider: 404,
  },
  {
    name: 'hook-enable',
    method: 'POST',
    url: `/platform/database/${REF}/hook-enable`,
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'per-instance-pg',
    outsider: 403,
  },
  {
    name: 'db-password',
    method: 'PATCH',
    url: `/platform/projects/${REF}/db-password`,
    payload: { password: 'x' },
    allowed: 'developer',
    tooLow: 'read_only',
    ok: 200,
    effect: 'pg.reset',
    outsider: 403,
  },
  {
    name: 'cron jobs read',
    method: 'GET',
    url: `/platform/projects/${REF}/database/cron-jobs`,
    allowed: 'read_only',
    ok: 200,
    effect: 'per-instance-pg',
    outsider: 403,
  },
  {
    name: 'crons read',
    method: 'GET',
    url: `/platform/projects/${REF}/database/crons`,
    allowed: 'read_only',
    ok: 200,
    effect: 'per-instance-pg',
    outsider: 403,
  },
];

describe("/platform project handlers check the caller's role in the project's org", () => {
  for (const c of CASES) {
    const inject = (app: FastifyInstance) =>
      app.inject({ method: c.method, url: c.url, payload: c.payload as never });

    it(`happy: ${c.name} — ${c.allowed} of the owning org → ${c.ok}`, async () => {
      const app = await buildApp(memberOf(c.allowed));
      const res = await inject(app);
      expect(res.statusCode).toBe(c.ok);
      if (c.effect) expect(h.sideEffects).toContain(c.effect);
      await app.close();
    });

    if (c.tooLow) {
      it(`sad: ${c.name} — ${c.tooLow} → 403, nothing done`, async () => {
        const app = await buildApp(memberOf(c.tooLow!));
        expect((await inject(app)).statusCode).toBe(403);
        expect(h.sideEffects).toEqual([]);
        await app.close();
      });
    }

    it(`sad: ${c.name} — owner of another org → ${c.outsider}, nothing done`, async () => {
      // membership-join lookups find no row for an outsider
      if (c.outsider === 404) h.queue = [[]];
      const app = await buildApp(ownerElsewhere);
      expect((await inject(app)).statusCode).toBe(c.outsider);
      expect(h.sideEffects).toEqual([]);
      await app.close();
    });

    it(`sad: ${c.name} — unauthenticated → 401`, async () => {
      const app = await buildApp(null);
      expect((await inject(app)).statusCode).toBe(401);
      await app.close();
    });
  }
});

describe('graphqlMayWrite (conservative: anything it cannot read as a plain query counts as a write)', () => {
  it.each([
    [{ query: '{ a }' }, false],
    [{ query: 'query Q { a }' }, false],
    [{ query: '# mutation in a comment\n{ a }' }, false],
    [{ query: '{ a(filter: "mutation") }' }, false],
    [{ query: '{ a(note: """mutation""") }' }, false],
    [{ query: 'mutation { a }' }, true],
    [{ query: '  mutation M($x: Int) { a(x: $x) }' }, true],
    [{ query: '{ a } mutation B { b }' }, true],
    [[{ query: '{ a }' }], true], // batched: not read
    [{}, true], // no query string
    [null, true],
  ])('%j → %s', (body, expected) => {
    expect(graphqlMayWrite(body)).toBe(expected);
  });
});

describe('SQL snippets: owner-only unless shared with the project', () => {
  const snippet = (over: Record<string, unknown>) => ({
    id: 's1',
    instanceRef: REF,
    ownerId: 'u1',
    name: 'q',
    description: null,
    content: 'select 1',
    visibility: 'user',
    folderId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  it("sad: PUT with another user's snippet id updates nothing → 404", async () => {
    h.queue = [[]]; // the guarded upsert matched no row
    const app = await buildApp(memberOf('owner'));
    const res = await app.inject({
      method: 'PUT',
      url: `/platform/projects/${REF}/content`,
      payload: { id: 's1', name: 'mine now', sql: 'drop table x' },
    });
    expect(res.statusCode).toBe(404);
    expect(h.upsert).toHaveProperty('setWhere');
    await app.close();
  });

  it('happy: PUT on your own snippet → 200', async () => {
    h.queue = [[snippet({ name: 'renamed' })]];
    const app = await buildApp(memberOf('read_only'));
    const res = await app.inject({
      method: 'PUT',
      url: `/platform/projects/${REF}/content`,
      payload: { id: 's1', name: 'renamed', sql: 'select 1' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('happy: GET item — your own snippet → 200', async () => {
    h.queue = [[snippet({})]];
    const app = await buildApp(memberOf('read_only'));
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/item/s1`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("sad: GET item — another member's private snippet → 404", async () => {
    h.queue = [[snippet({ ownerId: 'someone-else' })]];
    const app = await buildApp(memberOf('owner'));
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/item/s1`,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("happy: GET item — another member's snippet shared with this project, caller in its org → 200", async () => {
    h.queue = [[snippet({ ownerId: 'someone-else', visibility: 'project' })], [{ orgId: ORG }]];
    const app = await buildApp(memberOf('read_only'));
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/item/s1`,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('sad: GET item — shared with a different project than the url → 404', async () => {
    h.queue = [
      [
        snippet({
          ownerId: 'someone-else',
          visibility: 'project',
          instanceRef: 'otherprojaaaaaaaaaaa',
        }),
      ],
    ];
    const app = await buildApp(memberOf('owner'));
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/item/s1`,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('sad: GET item — shared snippet, caller outside the project org → 403', async () => {
    h.queue = [[snippet({ ownerId: 'someone-else', visibility: 'project' })], [{ orgId: ORG }]];
    const app = await buildApp(ownerElsewhere);
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/item/s1`,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("sad: GET folder — not the caller's folder (owner-filtered lookup finds nothing) → 404", async () => {
    h.queue = [[]];
    const app = await buildApp(memberOf('owner'));
    const res = await app.inject({
      method: 'GET',
      url: `/platform/projects/${REF}/content/folders/f1`,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('sad: snippet reads unauthenticated → 401', async () => {
    const app = await buildApp(null);
    for (const url of [
      `/platform/projects/${REF}/content/item/s1`,
      `/platform/projects/${REF}/content/folders/f1`,
    ]) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    }
    await app.close();
  });
});
