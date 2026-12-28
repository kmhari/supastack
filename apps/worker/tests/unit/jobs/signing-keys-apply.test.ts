/**
 * handleSigningKeysApply with fake docker and .env helpers: the order the
 * services are recreated in, what is restored when a step fails, and that the
 * private key never reaches a log line or the thrown error.
 */
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const REF = 'abcdefghijklmnopqrst';
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
  format: 'jwk',
}) as Record<string, string>;

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  settled: [] as string[],
  logged: [] as unknown[],
  secrets: '',
}));

vi.mock('@supastack/db', () => ({
  db: () => ({
    select: (fields?: unknown) => ({
      from: () => ({
        where: (_p: unknown) =>
          fields
            ? { limit: async () => [{ encryptedSecrets: Buffer.from(h.secrets) }] }
            : Promise.resolve(h.rows),
      }),
    }),
  }),
  schema: {
    authSigningKeys: { instanceRef: 'instanceRef' },
    supabaseInstances: { ref: 'ref', encryptedSecrets: 'encryptedSecrets' },
  },
  settleSigningKeyChange: async (_db: unknown, _ref: string, outcome: string) => {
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

const { handleSigningKeysApply, APPLY_ORDER } =
  await import('../../../src/jobs/signing-keys-apply.js');
type Deps = Parameters<typeof handleSigningKeysApply>[1];

const ENV0 = 'JWT_SECRET=legacy-s\nJWT_KEYS=\nJWT_JWKS=\nANON_KEY=a\n';

function fakeDeps(failAt?: string) {
  const calls: string[] = [];
  const writes: string[] = [];
  let env = ENV0;
  let locked = false;
  const step = async (name: string) => {
    calls.push(name);
    // fails once, with text that carries key material
    if (name === failAt && calls.filter((c) => c === name).length === 1) {
      throw new Error(`boom ${ec.d}`);
    }
  };
  const deps: NonNullable<Deps> = {
    async withLock(_ref, fn) {
      calls.push('lock');
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
        calls.push('unlock');
      }
    },
    readEnv: async () => {
      calls.push('read');
      return env;
    },
    writeEnv: async (_ref, content) => {
      expect(locked).toBe(true);
      await step(writes.length === 0 ? 'write' : 'restore-write');
      writes.push(content);
      env = content;
    },
    recreate: (_ref, s) => step(`up:${s}`),
    waitReady: (_ref, s) => step(`ready:${s}`),
    kongReload: () => step('kong'),
  };
  return { deps, calls, writes, env: () => env };
}

const APPLY = [...APPLY_ORDER.flatMap((s) => [`up:${s}`, `ready:${s}`]), 'kong'];

beforeEach(() => {
  h.settled = [];
  h.logged = [];
  h.secrets = '{"jwtSecret":"legacy-s"}';
  h.rows = [
    {
      id: REF,
      algorithm: 'HS256',
      status: 'in_use',
      pendingStatus: 'previously_used',
      encryptedPrivateJwk: null,
      createdAt: new Date('2026-01-01'),
    },
    {
      id: 'k1',
      algorithm: 'ES256',
      status: null,
      pendingStatus: 'in_use',
      encryptedPrivateJwk: Buffer.from(JSON.stringify(ec)),
      createdAt: new Date('2026-02-01'),
    },
  ];
});

const noSecretLogged = () => {
  const text = JSON.stringify(h.logged);
  expect(text).not.toContain(ec.d);
  expect(text).not.toContain('legacy-s');
};

describe('handleSigningKeysApply — success', () => {
  it('writes both values under the lock, recreates verifiers before auth, reloads kong last, commits', async () => {
    const f = fakeDeps();
    await handleSigningKeysApply({ ref: REF }, f.deps);
    expect(APPLY_ORDER).toEqual(['rest', 'storage', 'realtime', 'auth']);
    expect(f.calls).toEqual(['lock', 'read', 'write', ...APPLY, 'unlock']);
    expect(h.settled).toEqual(['commit']);
    const line = (name: string) => f.env().match(new RegExp(`^${name}=(.*)$`, 'm'))![1]!;
    const keys = JSON.parse(line('JWT_KEYS'));
    expect(keys[0]).toMatchObject({ kid: 'k1', d: ec.d, key_ops: ['sign', 'verify'] });
    expect(JSON.parse(line('JWT_JWKS')).keys).toHaveLength(2);
    expect(f.env()).toContain('ANON_KEY=a\n');
    noSecretLogged();
  });

  it('nothing pending: no lock, no write, nothing settled', async () => {
    h.rows = h.rows.slice(0, 1).map((r) => ({ ...r, pendingStatus: null }));
    const f = fakeDeps();
    await handleSigningKeysApply({ ref: REF }, f.deps);
    expect(f.calls).toEqual([]);
    expect(h.settled).toEqual([]);
  });

  it('back to the legacy secret alone writes empty values', async () => {
    h.rows = [
      { ...h.rows[0]!, status: 'previously_used', pendingStatus: 'in_use' },
      { ...h.rows[1]!, status: 'in_use', pendingStatus: 'revoked' },
    ];
    const f = fakeDeps();
    await handleSigningKeysApply({ ref: REF }, f.deps);
    expect(f.env()).toBe(ENV0);
    expect(h.settled).toEqual(['commit']);
  });

  it('a project with a gateway key keeps it trusted, verify-only, through the rotation', async () => {
    const gw = { kty: 'EC', crv: 'P-256', x: ec.x, y: ec.y, kid: 'gw', alg: 'ES256', use: 'sig' };
    h.secrets = JSON.stringify({ jwtSecret: 'legacy-s', gateway: { publicJwk: gw } });
    const f = fakeDeps();
    await handleSigningKeysApply({ ref: REF }, f.deps);
    const line = (name: string) => f.env().match(new RegExp(`^${name}=(.*)$`, 'm'))![1]!;
    const keys = JSON.parse(line('JWT_KEYS'));
    expect(keys.at(-1)).toEqual({ ...gw, key_ops: ['verify'] });
    expect(keys.filter((k: { key_ops: string[] }) => k.key_ops.includes('sign'))).toEqual([
      expect.objectContaining({ kid: 'k1' }),
    ]);
    expect(JSON.parse(line('JWT_JWKS')).keys.at(-1)).toEqual({ ...gw, key_ops: ['verify'] });
  });
});

describe('handleSigningKeysApply — a step fails', () => {
  it.each([...APPLY])(
    'at %s: .env restored, all four recreated again, kong reloaded, discarded',
    async (at) => {
      const f = fakeDeps(at);
      let err: Error | undefined;
      await handleSigningKeysApply({ ref: REF }, f.deps).catch((e: Error) => (err = e));
      expect(err?.message).toBe('signing keys: the project services did not take the new keys');
      expect(err?.message).not.toContain(ec.d);
      const failed = f.calls.indexOf(at);
      expect(f.calls.slice(failed + 1)).toEqual(['restore-write', ...APPLY, 'unlock']);
      expect(f.writes[1]).toBe(ENV0);
      expect(f.env()).toBe(ENV0);
      expect(h.settled).toEqual(['discard']);
      noSecretLogged();
    },
  );

  it('the .env write itself fails: nothing to restore, discarded', async () => {
    const f = fakeDeps('write');
    await expect(handleSigningKeysApply({ ref: REF }, f.deps)).rejects.toThrow(
      'did not take the new keys',
    );
    expect(f.calls).toEqual(['lock', 'read', 'write', 'unlock']);
    expect(f.env()).toBe(ENV0);
    expect(h.settled).toEqual(['discard']);
    noSecretLogged();
  });

  it('a restore step failing does not stop the others', async () => {
    const f = fakeDeps('ready:storage');
    const deps = {
      ...f.deps,
      recreate: async (_r: string, s: string) => {
        f.calls.push(`up:${s}`);
        if (s === 'storage') throw new Error(`down ${ec.d}`);
      },
    };
    await expect(handleSigningKeysApply({ ref: REF }, deps as NonNullable<Deps>)).rejects.toThrow();
    const restore = f.calls.slice(f.calls.indexOf('restore-write'));
    expect(restore).toEqual([
      'restore-write',
      'up:rest',
      'ready:rest',
      'up:storage',
      'up:realtime',
      'ready:realtime',
      'up:auth',
      'ready:auth',
      'kong',
      'unlock',
    ]);
    expect(h.settled).toEqual(['discard']);
    noSecretLogged();
  });

  it('a key set the services would refuse never reaches the file', async () => {
    h.rows[1] = { ...h.rows[1]!, encryptedPrivateJwk: null };
    const f = fakeDeps();
    await expect(handleSigningKeysApply({ ref: REF }, f.deps)).rejects.toThrow();
    expect(f.calls).toEqual([]);
    expect(h.settled).toEqual(['discard']);
  });

  it('the lock cannot be taken: nothing written, discarded', async () => {
    const f = fakeDeps();
    const deps = { ...f.deps, withLock: async () => Promise.reject(new Error('config lock busy')) };
    await expect(handleSigningKeysApply({ ref: REF }, deps)).rejects.toThrow();
    expect(f.writes).toEqual([]);
    expect(h.settled).toEqual(['discard']);
  });
});
