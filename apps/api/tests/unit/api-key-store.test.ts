/**
 * writeApiKey and the reads: what is stored when, what is queued, and what the
 * caller is told while and after the worker applies a change. The database is
 * an in-memory table behind the drizzle calls the store makes; the queue's
 * `add` plays the worker by committing or discarding the pending change.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  and:
    (...ps: Pred[]) =>
    (r: Row) =>
      ps.every((p) => p(r)),
  sql: () => ({}),
}));

vi.mock('@supastack/db', () => {
  const settle = (ref: string, outcome: 'commit' | 'discard') => {
    const drop = outcome === 'commit' ? 'delete' : 'create';
    h.rows = h.rows.filter((r) => !(r.instanceRef === ref && r.pending === drop));
    for (const r of h.rows) {
      if (r.instanceRef === ref) Object.assign(r, { pending: null, pendingSince: null });
    }
  };
  const handle = {
    execute: async () => undefined,
    select: () => ({
      from: () => ({ where: async (p: Pred) => h.rows.filter(p).map((r) => ({ ...r })) }),
    }),
    insert: () => ({ values: async (v: Row) => void h.rows.push({ ...v }) }),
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
  const cols = ['id', 'instanceRef', 'type', 'pending', 'pendingSince', 'insertedAt'];
  return {
    db: () => handle,
    schema: { projectApiKeys: Object.fromEntries(cols.map((n) => [n, n])) },
    settleApiKeyChange: async (_db: unknown, ref: string, outcome: 'commit' | 'discard') =>
      settle(ref, outcome),
  };
});

vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  encryptJson: (v: unknown) => Buffer.from(JSON.stringify(v)),
  decryptJson: (b: Buffer) => JSON.parse(b.toString()),
}));

vi.mock('ioredis', () => ({ Redis: class {} }));
vi.mock('bullmq', () => ({
  Queue: class {
    async add(_name: string, data: { ref: string }) {
      if (h.worker === 'queue-down') throw new Error('redis unavailable');
      h.queued.push(data);
      const { settleApiKeyChange, db } = await import('@supastack/db');
      if (h.worker !== 'never') {
        setTimeout(() => void settleApiKeyChange(db(), data.ref, h.worker as never), 5);
      }
    }
  },
}));

process.env.REDIS_URL = 'redis://test';

const REF = 'abcdefghijklmnopqrst';
const OLD_REF = 'oldoldoldoldoldoldol';
const NEW = { ref: REF, hasGatewayKey: true };

// Frozen gateway configs: a new project has the key markers, an old one does not.
const template = readFileSync(
  new URL('../../../../infra/supabase-template/volumes/api/kong.yml', import.meta.url),
  'utf8',
);
const instancesDir = mkdtempSync(path.join(tmpdir(), 'ak-instances-'));
for (const [ref, content] of [
  [REF, template],
  [OLD_REF, template.replace(/^\s*### extra-.*-keys\n/gm, '')],
]) {
  mkdirSync(path.join(instancesDir, ref!, 'volumes', 'api'), { recursive: true });
  writeFileSync(path.join(instancesDir, ref!, 'volumes', 'api', 'kong.yml'), content!);
}
process.env.INSTANCES_DIR = instancesDir;
const FAST = { timeoutMs: 200, intervalMs: 2 };

const store = await import('../../src/services/api-key-store.js');
const { writeApiKey, listApiKeys, updateApiKey, toApiKeyResponse, projectTakesApiKeys } = store;

const create = (type: 'publishable' | 'secret' = 'secret', name = 'backend') =>
  ({ kind: 'create', type, name, description: null }) as const;

function stored(id: string, type: string, pending: string | null = null, insertedAt = 1): Row {
  const key = `sb_${type}_${id.padEnd(22, 'x')}_abcdefgh`;
  return {
    id,
    instanceRef: REF,
    type,
    name: `key_${id}`,
    description: null,
    encryptedKey: Buffer.from(JSON.stringify({ key })),
    prefix: key.slice(0, 15),
    hash: 'h',
    secretJwtTemplate: type === 'secret' ? { role: 'service_role' } : null,
    pending,
    pendingSince: pending ? new Date() : null,
    insertedAt: new Date(insertedAt * 1000),
    updatedAt: new Date(insertedAt * 1000),
  };
}

async function errorOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    return err as { statusCode: number; code: string; message: string };
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  h.rows = [];
  h.queued = [];
  h.worker = 'commit';
});

describe('writeApiKey — create', () => {
  it('stores the key pending, queues only the ref, returns it once the gateway took it', async () => {
    const row = await writeApiKey(NEW, create(), FAST);
    expect(h.queued).toEqual([{ ref: REF }]);
    expect(row).toMatchObject({ type: 'secret', name: 'backend', pending: null });
    expect(row.secretJwtTemplate).toEqual({ role: 'service_role' });
    const key = JSON.parse((row.encryptedKey as Buffer).toString()).key as string;
    expect(key).toMatch(/^sb_secret_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{8}$/);
    expect(row.prefix).toBe(key.slice(0, 15));
    expect(await listApiKeys(REF)).toHaveLength(1);
  });

  it('a publishable key carries no template', async () => {
    const row = await writeApiKey(NEW, create('publishable', 'web_app'), FAST);
    expect(row.secretJwtTemplate).toBeNull();
  });

  it('the gateway refused it: 500 apply_failed, nothing left stored', async () => {
    h.worker = 'discard';
    const err = await errorOf(writeApiKey(NEW, create(), FAST));
    expect([err.statusCode, err.code]).toEqual([500, 'apply_failed']);
    expect(h.rows).toEqual([]);
  });

  it('the queue is down: 500 apply_not_queued, nothing left stored', async () => {
    h.worker = 'queue-down';
    const err = await errorOf(writeApiKey(NEW, create(), FAST));
    expect(err.code).toBe('apply_not_queued');
    expect(h.rows).toEqual([]);
  });

  it('still applying after the wait: 504, and the key is not listed meanwhile', async () => {
    h.worker = 'never';
    const err = await errorOf(writeApiKey(NEW, create(), FAST));
    expect([err.statusCode, err.code]).toEqual([504, 'apply_in_progress']);
    expect(h.rows).toHaveLength(1);
    expect(await listApiKeys(REF)).toEqual([]);
  });

  it('caps a project at 20 keys', async () => {
    h.rows = Array.from({ length: 20 }, (_, i) => stored(`k${i}`, 'publishable'));
    const err = await errorOf(writeApiKey(NEW, create(), FAST));
    expect([err.statusCode, err.code]).toEqual([400, 'validation_failed']);
    expect(err.message).toMatch(/at most 20/);
    expect(h.rows).toHaveLength(20);
    expect(h.queued).toEqual([]);
  });

  it.each([
    ['no gateway key', { ref: REF, hasGatewayKey: false }],
    ['a gateway config without the markers', { ref: OLD_REF, hasGatewayKey: true }],
    ['no gateway config at all', { ref: 'missingmissingmissin', hasGatewayKey: true }],
  ])('400 not_supported_for_project for %s', async (_n, project) => {
    const err = await errorOf(writeApiKey(project, create(), FAST));
    expect([err.statusCode, err.code]).toEqual([400, 'not_supported_for_project']);
    expect(h.rows).toEqual([]);
  });

  it('409 while another change is being applied', async () => {
    h.rows = [stored('a', 'secret', 'create')];
    const err = await errorOf(writeApiKey(NEW, create(), FAST));
    expect([err.statusCode, err.code]).toEqual([409, 'api_key_change_in_progress']);
    expect(h.rows).toHaveLength(1);
  });

  it('drops a stale pending change (its job was lost) and goes ahead', async () => {
    const lostCreate = { ...stored('a', 'secret', 'create'), pendingSince: new Date(0) };
    const lostDelete = { ...stored('b', 'publishable', 'delete'), pendingSince: new Date(0) };
    h.rows = [lostCreate, lostDelete];
    await writeApiKey(NEW, create(), FAST);
    expect(h.rows.map((r) => [r.id === 'b' ? 'b' : r.type, r.pending])).toEqual([
      ['b', null],
      ['secret', null],
    ]);
  });
});

describe('writeApiKey — delete', () => {
  it('stays listed until the gateway dropped it, then is gone', async () => {
    h.rows = [stored('a', 'secret'), stored('b', 'publishable')];
    h.worker = 'never';
    await errorOf(writeApiKey(NEW, { kind: 'delete', id: 'a' }, FAST));
    expect((await listApiKeys(REF)).map((r) => r.id)).toEqual(['a', 'b']);
    h.rows.forEach((r) => (r.pendingSince = new Date(0))); // let the next write sweep it
    h.worker = 'commit';
    const gone = await writeApiKey(NEW, { kind: 'delete', id: 'a' }, FAST);
    expect(gone).toMatchObject({ id: 'a', pending: null });
    expect((await listApiKeys(REF)).map((r) => r.id)).toEqual(['b']);
  });

  it('the gateway refused: 500, the key stays live', async () => {
    h.rows = [stored('a', 'secret')];
    h.worker = 'discard';
    const err = await errorOf(writeApiKey(NEW, { kind: 'delete', id: 'a' }, FAST));
    expect(err.code).toBe('apply_failed');
    expect(h.rows).toMatchObject([{ id: 'a', pending: null }]);
  });

  it('404 for an unknown id, or one still pending create', async () => {
    h.rows = [stored('a', 'secret', 'create')];
    for (const id of ['nope', 'a']) {
      const err = await errorOf(writeApiKey(NEW, { kind: 'delete', id }, FAST));
      expect([err.statusCode, err.code]).toEqual([404, 'not_found']);
    }
    expect(h.queued).toEqual([]);
  });
});

describe('reads and renames', () => {
  it('lists live keys oldest first, hiding pending creates', async () => {
    h.rows = [
      stored('c', 'secret', null, 3),
      stored('a', 'publishable', null, 1),
      stored('n', 'secret', 'create', 2),
    ];
    expect((await listApiKeys(REF)).map((r) => r.id)).toEqual(['a', 'c']);
  });

  it('updateApiKey changes name/description only; null for an unknown key', async () => {
    h.rows = [stored('a', 'secret')];
    const row = await updateApiKey(REF, 'a', { name: 'renamed', description: 'd' });
    expect(row).toMatchObject({ name: 'renamed', description: 'd', type: 'secret' });
    expect(await updateApiKey(REF, 'nope', { name: 'x' })).toBeNull();
    expect(h.queued).toEqual([]);
  });

  it('toApiKeyResponse masks a secret key unless reveal; publishable always whole', () => {
    const sec = stored('a', 'secret');
    const full = JSON.parse((sec.encryptedKey as Buffer).toString()).key;
    expect(toApiKeyResponse(sec as never, false).api_key).toBe(full.slice(0, 15));
    expect(toApiKeyResponse(sec as never, true).api_key).toBe(full);
    const pub = stored('b', 'publishable');
    expect(toApiKeyResponse(pub as never, false).api_key).toMatch(/^sb_publishable_bx+_abcdefgh$/);
  });

  it('projectTakesApiKeys needs both the gateway key and the markers', async () => {
    expect(await projectTakesApiKeys(REF, true)).toBe(true);
    expect(await projectTakesApiKeys(REF, false)).toBe(false);
    expect(await projectTakesApiKeys(OLD_REF, true)).toBe(false);
  });
});
