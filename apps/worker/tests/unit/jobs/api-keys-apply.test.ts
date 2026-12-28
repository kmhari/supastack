/**
 * handleApiKeysApply with fake gateway helpers: the file it writes, the order
 * of steps, what is restored when a step fails, and that no key string reaches
 * a log line or the thrown error.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const REF = 'abcdefghijklmnopqrst';
const KEEP = 'sb_publishable_KEEPKEEPKEEPKEEPKEEPKE_aaaaaaaa';
const NEW = 'sb_secret_NEWNEWNEWNEWNEWNEWNEWNEW_bbbbbbbb';
const GONE = 'sb_secret_GONEGONEGONEGONEGONEGONE_cccccccc';
const TEMPLATE = readFileSync(
  new URL('../../../../../infra/supabase-template/volumes/api/kong.yml', import.meta.url),
  'utf8',
);

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  settled: [] as string[],
  logged: [] as unknown[],
}));

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: () => ({ from: () => ({ where: async () => h.rows }) }),
  }),
  schema: { projectApiKeys: { instanceRef: 'instanceRef' } },
  settleApiKeyChange: async (_db: unknown, _ref: string, outcome: string) => {
    h.settled.push(outcome);
  },
}));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('@supastack/crypto', () => ({
  loadMasterKey: () => Buffer.alloc(32),
  decryptJson: (b: Buffer) => JSON.parse(b.toString()),
}));
vi.mock('@supastack/shared', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const log = {
    info: (...a: unknown[]) => h.logged.push(a),
    error: (...a: unknown[]) => h.logged.push(a),
    child: () => log,
  };
  return { ...actual, logger: log };
});

const { handleApiKeysApply, KONG_APPLY_COMMAND } =
  await import('../../../src/jobs/api-keys-apply.js');
type Deps = NonNullable<Parameters<typeof handleApiKeysApply>[1]>;

const row = (id: string, type: string, key: string, pending: string | null, day: number) => ({
  id,
  type,
  pending,
  insertedAt: new Date(`2026-01-0${day}`),
  encryptedKey: Buffer.from(JSON.stringify({ key })),
});

/** `switchAfter`: how many waits pass before the gateway serves an applied config. */
function fakeDeps(failAt?: 'write' | 'apply', failTimes = 1, switchAfter = 0) {
  const calls: string[] = [];
  const writes: string[] = [];
  const probed: string[] = [];
  let file = TEMPLATE;
  let served = TEMPLATE;
  let waits = 0;
  let fails = 0;
  const maybeFail = (name: string) => {
    if (name === failAt && fails < failTimes) {
      fails++;
      throw new Error(`boom ${NEW} ${KEEP}`); // a failure whose text carries keys
    }
  };
  const deps: Deps = {
    async withLock(_ref, fn) {
      calls.push('lock');
      try {
        return await fn();
      } finally {
        calls.push('unlock');
      }
    },
    readKong: async () => {
      calls.push('read');
      return file;
    },
    writeKong: async (_ref, content) => {
      calls.push('write');
      maybeFail('write');
      writes.push(content);
      file = content;
    },
    kongApply: async () => {
      calls.push('apply');
      maybeFail('apply');
      waits = 0;
      if (switchAfter === 0) served = file;
    },
    gatewayTakes: async (_ref, key) => {
      probed.push(key);
      return served.includes(key);
    },
    sleep: async () => {
      if (++waits >= switchAfter) served = file;
    },
  };
  return { deps, calls, writes, probed, waits: () => waits, file: () => file };
}

const noKeyLogged = () => {
  const text = JSON.stringify(h.logged);
  for (const k of [KEEP, NEW, GONE]) expect(text).not.toContain(k);
};

beforeEach(() => {
  h.settled = [];
  h.logged = [];
  h.rows = [
    row('1', 'publishable', KEEP, null, 1),
    row('2', 'secret', GONE, 'delete', 2),
    row('3', 'secret', NEW, 'create', 3),
  ];
});

describe('handleApiKeysApply — success', () => {
  it('writes every key not pending delete under its marker, applies, commits', async () => {
    const f = fakeDeps();
    await handleApiKeysApply({ ref: REF }, f.deps);
    expect(f.calls).toEqual(['lock', 'read', 'write', 'apply', 'unlock']);
    expect(f.file()).toContain(`### extra-publishable-keys\n      - key: ${KEEP}\n`);
    expect(f.file()).toContain(`### extra-secret-keys\n      - key: ${NEW}\n`);
    expect(f.file()).not.toContain(GONE);
    expect(h.settled).toEqual(['commit']);
    noKeyLogged();
  });

  it('the gateway command renders, then checks with kong config parse, then reloads', () => {
    expect(KONG_APPLY_COMMAND).toBe(
      '/home/kong/kong-entrypoint.sh render && kong config parse /usr/local/kong/kong.yml && kong reload',
    );
  });

  it('commits only once the gateway answers for the changed keys the new way', async () => {
    const f = fakeDeps(undefined, 1, 4); // the reload takes four waits to show
    await handleApiKeysApply({ ref: REF }, f.deps);
    expect(f.waits()).toBeGreaterThanOrEqual(4);
    expect(new Set(f.probed)).toEqual(new Set([NEW, GONE])); // the unchanged key is not probed
    expect(h.settled).toEqual(['commit']);
    noKeyLogged();
  });

  it('sad: the gateway never switches: previous file back, change undone', async () => {
    const f = fakeDeps(undefined, 1, Number.POSITIVE_INFINITY);
    let err: Error | undefined;
    await handleApiKeysApply({ ref: REF }, f.deps).catch((e: Error) => (err = e));
    expect(err?.message).toBe('api keys: the project gateway did not take the change');
    expect(f.calls).toEqual(['lock', 'read', 'write', 'apply', 'write', 'apply', 'unlock']);
    expect(f.file()).toBe(TEMPLATE);
    expect(h.settled).toEqual(['discard']);
    noKeyLogged();
  });

  it('sad: a gateway that cannot be reached counts as not switched', async () => {
    const f = fakeDeps();
    const deps = { ...f.deps, gatewayTakes: async () => Promise.reject(new Error('refused')) };
    await expect(handleApiKeysApply({ ref: REF }, deps)).rejects.toThrow('did not take the change');
    expect(h.settled).toEqual(['discard']);
  });

  it('nothing pending: no lock, no write, nothing settled', async () => {
    h.rows = [row('1', 'publishable', KEEP, null, 1)];
    const f = fakeDeps();
    await handleApiKeysApply({ ref: REF }, f.deps);
    expect(f.calls).toEqual([]);
    expect(h.settled).toEqual([]);
  });
});

describe('handleApiKeysApply — a step fails', () => {
  it('render, parse or reload fails: previous file back, applied again, change undone', async () => {
    const f = fakeDeps('apply');
    let err: Error | undefined;
    await handleApiKeysApply({ ref: REF }, f.deps).catch((e: Error) => (err = e));
    expect(err?.message).toBe('api keys: the project gateway did not take the change');
    expect(f.calls).toEqual(['lock', 'read', 'write', 'apply', 'write', 'apply', 'unlock']);
    expect(f.writes[1]).toBe(TEMPLATE);
    expect(f.file()).toBe(TEMPLATE);
    expect(h.settled).toEqual(['discard']);
    noKeyLogged();
  });

  it('the write itself fails: the previous content is written back, applied, undone', async () => {
    const f = fakeDeps('write');
    await expect(handleApiKeysApply({ ref: REF }, f.deps)).rejects.toThrow(
      'did not take the change',
    );
    expect(f.file()).toBe(TEMPLATE);
    expect(h.settled).toEqual(['discard']);
    noKeyLogged();
  });

  it('a failing restore step does not stop the next one', async () => {
    const f = fakeDeps('apply', 2);
    await expect(handleApiKeysApply({ ref: REF }, f.deps)).rejects.toThrow();
    expect(f.calls).toEqual(['lock', 'read', 'write', 'apply', 'write', 'apply', 'unlock']);
    expect(f.file()).toBe(TEMPLATE);
    expect(h.settled).toEqual(['discard']);
    noKeyLogged();
  });

  it('a stored key that is not an sb_ key never reaches the file', async () => {
    h.rows = [row('3', 'secret', 'sb_secret_bad"quote', 'create', 3)];
    const f = fakeDeps();
    let err: Error | undefined;
    await handleApiKeysApply({ ref: REF }, f.deps).catch((e: Error) => (err = e));
    expect(err?.message).not.toContain('bad"quote');
    expect(f.calls).toEqual(['lock', 'read', 'unlock']);
    expect(h.settled).toEqual(['discard']);
    expect(JSON.stringify(h.logged)).not.toContain('bad');
  });

  it('a config without the markers is refused before writing', async () => {
    const f = fakeDeps();
    f.deps.readKong = async () => TEMPLATE.replace('### extra-secret-keys', '');
    await expect(handleApiKeysApply({ ref: REF }, f.deps)).rejects.toThrow();
    expect(f.writes).toEqual([]);
    expect(h.settled).toEqual(['discard']);
  });

  it('the lock cannot be taken: nothing written, undone', async () => {
    const f = fakeDeps();
    const deps = { ...f.deps, withLock: async () => Promise.reject(new Error('config lock busy')) };
    await expect(handleApiKeysApply({ ref: REF }, deps)).rejects.toThrow();
    expect(f.writes).toEqual([]);
    expect(h.settled).toEqual(['discard']);
  });
});
