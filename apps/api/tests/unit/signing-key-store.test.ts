/**
 * writeSigningKeys: what is stored when, what is queued, and what the caller
 * is told while and after the worker applies a change. The database is an
 * in-memory table behind the drizzle calls the store makes; the queue's `add`
 * plays the worker by committing or discarding the pending change.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
type Pred = (r: Row) => boolean;

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  queued: [] as unknown[],
  /** what the fake worker does with a queued job */
  worker: 'commit' as 'commit' | 'discard' | 'never' | 'queue-down',
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: string, v: unknown) => (r: Row) => r[col] === v,
  isNull: (col: string) => (r: Row) => r[col] === null,
  and:
    (...ps: Pred[]) =>
    (r: Row) =>
      ps.every((p) => p(r)),
  sql: () => ({}),
}));

vi.mock('@supastack/db', () => {
  const settle = (ref: string, outcome: 'commit' | 'discard') => {
    if (outcome === 'commit') {
      for (const r of h.rows) {
        if (r.instanceRef === ref && r.pendingStatus !== null) {
          r.status = r.pendingStatus;
          r.pendingStatus = null;
          r.pendingSince = null;
        }
      }
    } else {
      h.rows = h.rows.filter((r) => !(r.instanceRef === ref && r.status === null));
      for (const r of h.rows) {
        if (r.instanceRef === ref) Object.assign(r, { pendingStatus: null, pendingSince: null });
      }
    }
  };
  const handle = {
    execute: async () => undefined,
    select: () => ({
      from: () => ({ where: async (p: Pred) => h.rows.filter(p).map((r) => ({ ...r })) }),
    }),
    insert: () => ({
      values: (v: Row) => {
        const row = {
          status: null,
          pendingStatus: null,
          pendingSince: null,
          publicJwk: null,
          encryptedPrivateJwk: null,
          ...v,
        };
        h.rows.push(row);
        return Object.assign(Promise.resolve(), { returning: async () => [{ ...row }] });
      },
    }),
    update: () => ({
      set: (s: Row) => ({
        where: async (p: Pred) => h.rows.filter(p).forEach((r) => Object.assign(r, s)),
      }),
    }),
    delete: () => ({
      where: async (p: Pred) => {
        h.rows = h.rows.filter((r) => !p(r));
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const snapshot = structuredClone(h.rows);
      try {
        return await fn(handle);
      } catch (err) {
        h.rows = snapshot;
        throw err;
      }
    },
  };
  const col = (names: string[]) => Object.fromEntries(names.map((n) => [n, n]));
  return {
    db: () => handle,
    schema: {
      authSigningKeys: col([
        'id',
        'instanceRef',
        'algorithm',
        'status',
        'pendingStatus',
        'pendingSince',
        'publicJwk',
        'encryptedPrivateJwk',
        'createdAt',
        'updatedAt',
      ]),
    },
    settleSigningKeyChange: async (_db: unknown, ref: string, outcome: 'commit' | 'discard') =>
      settle(ref, outcome),
  };
});

vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  encryptJson: () => Buffer.from('envelope'),
}));

vi.mock('ioredis', () => ({ Redis: class {} }));
vi.mock('bullmq', () => ({
  Queue: class {
    async add(_name: string, data: { ref: string }) {
      if (h.worker === 'queue-down') throw new Error('redis unavailable');
      h.queued.push(data);
      const { settleSigningKeyChange, db } = await import('@supastack/db');
      if (h.worker !== 'never') {
        setTimeout(() => void settleSigningKeyChange(db(), data.ref, h.worker as never), 5);
      }
    }
  },
}));

process.env.REDIS_URL = 'redis://test';

const REF = 'abcdefghijklmnopqrst';
const OLD_REF = 'oldoldoldoldoldoldol';
const PROJECT = { ref: REF, createdAt: new Date('2026-01-01T00:00:00Z') };

// Frozen compose files: a new project passes JWT_KEYS to GoTrue, an old one has the line commented out.
const instancesDir = mkdtempSync(path.join(tmpdir(), 'sk-instances-'));
for (const [ref, line] of [
  [REF, '      GOTRUE_JWT_KEYS: ${JWT_KEYS:-[]}'],
  [OLD_REF, '      #GOTRUE_JWT_KEYS: ${JWT_KEYS:-[]}'],
]) {
  mkdirSync(path.join(instancesDir, ref!));
  writeFileSync(
    path.join(instancesDir, ref!, 'docker-compose.yml'),
    `services:\n  auth:\n    environment:\n${line}\n`,
  );
}
process.env.INSTANCES_DIR = instancesDir;
const FAST = { timeoutMs: 200, intervalMs: 2 };

const { writeSigningKeys } = await import('../../src/services/signing-key-store.js');

const row = (id: string, algorithm: string, status: string | null): Row => ({
  id,
  instanceRef: REF,
  algorithm,
  status,
  pendingStatus: null,
  pendingSince: null,
  publicJwk: null,
  encryptedPrivateJwk: null,
  createdAt: new Date('2026-02-01T00:00:00Z'),
  updatedAt: new Date('2026-02-01T00:00:00Z'),
});

const statuses = () =>
  Object.fromEntries(h.rows.map((r) => [r.id as string, [r.status, r.pendingStatus]]));

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err as { statusCode: number; code: string; message: string };
  }
  throw new Error('expected an error');
}

beforeEach(() => {
  h.rows = [];
  h.queued = [];
  h.worker = 'commit';
});

describe('writeSigningKeys — first write on a project with no rows', () => {
  it('POST legacy stores the original secret as an in_use row and queues nothing', async () => {
    const key = await writeSigningKeys(PROJECT, { kind: 'legacy' }, FAST);
    expect(key).toMatchObject({
      id: REF,
      algorithm: 'HS256',
      status: 'in_use',
      public_jwk: null,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    expect(statuses()).toEqual({ [REF]: ['in_use', null] });
    expect(h.queued).toEqual([]);
  });

  it('POST legacy twice is idempotent', async () => {
    await writeSigningKeys(PROJECT, { kind: 'legacy' }, FAST);
    await writeSigningKeys(PROJECT, { kind: 'legacy' }, FAST);
    expect(h.rows).toHaveLength(1);
  });
});

describe('writeSigningKeys — changes the services must take', () => {
  it('create standby: stored pending, queued, committed by the worker, then answered', async () => {
    const key = await writeSigningKeys(
      PROJECT,
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      FAST,
    );
    expect(key).toMatchObject({ algorithm: 'ES256', status: 'standby' });
    expect((key.public_jwk as { kid: string }).kid).toBe(key.id);
    expect(h.queued).toEqual([{ ref: REF }]);
    expect(statuses()).toEqual({ [REF]: ['in_use', null], [key.id]: ['standby', null] });
    const stored = h.rows.find((r) => r.id === key.id)!;
    expect(stored.encryptedPrivateJwk).toEqual(Buffer.from('envelope'));
    expect(JSON.stringify(key)).not.toContain('"d"');
  });

  it('rotate: the standby key becomes in_use and the old signer previously_used', async () => {
    const created = await writeSigningKeys(
      PROJECT,
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      FAST,
    );
    const key = await writeSigningKeys(
      PROJECT,
      { kind: 'update', id: created.id, status: 'in_use' },
      FAST,
    );
    expect(key.status).toBe('in_use');
    expect(statuses()).toEqual({
      [REF]: ['previously_used', null],
      [created.id]: ['in_use', null],
    });
    expect(h.queued).toHaveLength(2);
  });

  it('apply fails: 500 restart_failed and the stored state is as before', async () => {
    const created = await writeSigningKeys(
      PROJECT,
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      FAST,
    );
    h.worker = 'discard';
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'update', id: created.id, status: 'in_use' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 500, code: 'restart_failed' });
    expect(statuses()).toEqual({ [REF]: ['in_use', null], [created.id]: ['standby', null] });
  });

  it('apply fails on create: the new key is gone', async () => {
    h.worker = 'discard';
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'standby' }, FAST),
    );
    expect(err.code).toBe('restart_failed');
    expect(statuses()).toEqual({ [REF]: ['in_use', null] });
  });

  it('queue down: 500 apply_not_queued and nothing changed', async () => {
    h.worker = 'queue-down';
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'standby' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 500, code: 'apply_not_queued' });
    expect(statuses()).toEqual({ [REF]: ['in_use', null] });
  });

  it('wait runs out: 504 apply_in_progress, the change stays pending and reads show the old state', async () => {
    h.worker = 'never';
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'in_use' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 504, code: 'apply_in_progress' });
    const pending = h.rows.find((r) => r.id !== REF)!;
    expect([pending.status, pending.pendingStatus]).toEqual([null, 'in_use']);
    expect(statuses()[REF]).toEqual(['in_use', 'previously_used']);
  });

  it('a second write while one is pending: 409 and nothing changed', async () => {
    h.worker = 'never';
    await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'standby' }, FAST),
    );
    const before = statuses();
    const err = await errorOf(writeSigningKeys(PROJECT, { kind: 'legacy' }, FAST));
    expect(err).toMatchObject({ statusCode: 409, code: 'signing_key_change_in_progress' });
    expect(statuses()).toEqual(before);
  });
});

describe('writeSigningKeys — changes the services do not see', () => {
  async function withStandby() {
    return writeSigningKeys(
      PROJECT,
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      FAST,
    );
  }

  it('standby -> previously_used is stored at once, no job', async () => {
    const k = await withStandby();
    h.queued = [];
    const key = await writeSigningKeys(
      PROJECT,
      { kind: 'update', id: k.id, status: 'previously_used' },
      FAST,
    );
    expect(key.status).toBe('previously_used');
    expect(h.queued).toEqual([]);
  });

  it('deleting a revoked key is stored at once and answers the key as it was', async () => {
    const k = await withStandby();
    await writeSigningKeys(PROJECT, { kind: 'update', id: k.id, status: 'previously_used' }, FAST);
    await writeSigningKeys(PROJECT, { kind: 'update', id: k.id, status: 'revoked' }, FAST);
    h.queued = [];
    const key = await writeSigningKeys(PROJECT, { kind: 'delete', id: k.id }, FAST);
    expect(key).toMatchObject({ id: k.id, status: 'revoked' });
    expect(h.rows.map((r) => r.id)).toEqual([REF]);
    expect(h.queued).toEqual([]);
  });
});

describe('writeSigningKeys — refused changes', () => {
  it('a rule violation is a 400 and rolls back the legacy row insert', async () => {
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'update', id: REF, status: 'revoked' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 400, code: 'invalid_transition' });
    expect(h.rows).toEqual([]);
  });

  it('an unknown key is a 404', async () => {
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'update', id: 'nope', status: 'standby' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 404, code: 'not_found' });
  });

  it('a bad imported key is a 400 before anything is stored', async () => {
    const err = await errorOf(
      writeSigningKeys(
        PROJECT,
        {
          kind: 'create',
          algorithm: 'ES256',
          status: 'standby',
          privateJwk: { kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ', d: 'ZA' },
        },
        FAST,
      ),
    );
    expect(err).toMatchObject({ statusCode: 400, code: 'validation_failed' });
    expect(h.rows).toEqual([]);
  });

  it('the 11th key besides the legacy secret is a 400', async () => {
    h.rows = [
      row(REF, 'HS256', 'in_use'),
      ...Array.from({ length: 10 }, (_, i) => row(`r${i}`, 'ES256', 'revoked')),
    ];
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'standby' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 400, code: 'invalid_transition' });
    expect(err.message).toMatch(/at most 10/);
    expect(h.rows).toHaveLength(11);
    expect(h.queued).toEqual([]);
  });
});

describe('writeSigningKeys — projects created before signing keys', () => {
  const OLD = { ref: OLD_REF, createdAt: PROJECT.createdAt };

  it('a key write is a 400 not_supported_for_project and nothing is stored', async () => {
    for (const write of [
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      { kind: 'update', id: OLD_REF, status: 'standby' },
      { kind: 'delete', id: 'x' },
    ] as const) {
      const err = await errorOf(writeSigningKeys(OLD, write, FAST));
      expect(err).toMatchObject({ statusCode: 400, code: 'not_supported_for_project' });
    }
    expect(h.rows).toEqual([]);
    expect(h.queued).toEqual([]);
  });

  it('a project with no instance dir is refused the same way', async () => {
    const err = await errorOf(
      writeSigningKeys(
        { ref: 'missingmissingmissin', createdAt: PROJECT.createdAt },
        { kind: 'create', algorithm: 'ES256', status: 'standby' },
        FAST,
      ),
    );
    expect(err.code).toBe('not_supported_for_project');
  });

  it('storing the legacy row still works: the services see no change', async () => {
    const key = await writeSigningKeys(OLD, { kind: 'legacy' }, FAST);
    expect(key).toMatchObject({ id: OLD_REF, status: 'in_use' });
  });
});

describe('writeSigningKeys — a pending change whose job was lost', () => {
  function leavePending(ageMs: number) {
    h.rows = [
      { ...row(REF, 'HS256', 'in_use'), pendingStatus: 'previously_used' },
      {
        ...row('lost', 'ES256', null),
        pendingStatus: 'in_use',
      },
    ];
    for (const r of h.rows) r.pendingSince = new Date(Date.now() - ageMs);
  }

  it('older than 10 minutes: dropped, and the new write goes through', async () => {
    leavePending(11 * 60_000);
    const key = await writeSigningKeys(
      PROJECT,
      { kind: 'create', algorithm: 'ES256', status: 'standby' },
      FAST,
    );
    expect(key.status).toBe('standby');
    expect(statuses()).toEqual({ [REF]: ['in_use', null], [key.id]: ['standby', null] });
  });

  it('younger than 10 minutes: still a 409 and left alone', async () => {
    leavePending(9 * 60_000);
    const before = statuses();
    const err = await errorOf(
      writeSigningKeys(PROJECT, { kind: 'create', algorithm: 'ES256', status: 'standby' }, FAST),
    );
    expect(err).toMatchObject({ statusCode: 409, code: 'signing_key_change_in_progress' });
    expect(statuses()).toEqual(before);
  });
});
