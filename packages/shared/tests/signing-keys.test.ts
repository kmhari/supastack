import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_SIGNING_KEYS,
  SIGNING_KEY_STATUSES,
  SigningKeyRuleError,
  assertSigningKeyEnv,
  buildDataPlaneKeys,
  dataPlaneKeyOrder,
  dataPlaneKeysChanged,
  nextSigningKeys,
  toPublicJwk,
  toSigningKeyEnv,
  type Jwk,
  type SigningKeyState,
  type SigningKeyStatus,
  type SigningKeyWithMaterial,
} from '../src/signing-keys.js';

const REF = 'abcdefghijklmnopqrst';
const at = (n: number) => new Date(Date.UTC(2026, 0, n));

function key(id: string, status: SigningKeyStatus, day = 2, legacy = false): SigningKeyState {
  return { id, algorithm: legacy ? 'HS256' : 'ES256', status, legacy, createdAt: at(day) };
}
const legacy = (status: SigningKeyStatus = 'in_use') => key(REF, status, 1, true);

const statusOf = (keys: SigningKeyState[]) => Object.fromEntries(keys.map((k) => [k.id, k.status]));

function ruleError(fn: () => unknown): SigningKeyRuleError {
  try {
    fn();
  } catch (err) {
    if (err instanceof SigningKeyRuleError) return err;
    throw err;
  }
  throw new Error('expected a SigningKeyRuleError');
}

describe('nextSigningKeys — PATCH status moves', () => {
  // Every (from, to) pair for a non-legacy key, with a project that has one
  // other in_use key unless the key itself is in_use. Allowed moves come from
  // Studio's JWT Keys page (signing-key-row.tsx / rotate-key-dialog.tsx).
  const allowed = new Set([
    'standby>in_use',
    'standby>previously_used',
    'previously_used>standby',
    'previously_used>revoked',
    'revoked>standby',
  ]);
  for (const from of SIGNING_KEY_STATUSES) {
    for (const to of SIGNING_KEY_STATUSES) {
      if (from === to) continue;
      const pair = `${from}>${to}`;
      it(`${pair} is ${allowed.has(pair) ? 'allowed' : 'refused'}`, () => {
        const keys = from === 'in_use' ? [key('k', 'in_use')] : [legacy(), key('k', from)];
        const run = () => nextSigningKeys(keys, { kind: 'update', id: 'k', status: to });
        if (allowed.has(pair)) {
          expect(statusOf(run()).k).toBe(to);
        } else {
          expect(ruleError(run).code).toBe('invalid_transition');
        }
      });
    }
  }

  it('promoting the standby key demotes the in_use key to previously_used', () => {
    const next = nextSigningKeys([legacy(), key('k', 'standby')], {
      kind: 'update',
      id: 'k',
      status: 'in_use',
    });
    expect(statusOf(next)).toEqual({ [REF]: 'previously_used', k: 'in_use' });
  });

  it('a PATCH to the current status changes nothing', () => {
    const keys = [legacy(), key('k', 'standby')];
    expect(nextSigningKeys(keys, { kind: 'update', id: 'k', status: 'standby' })).toEqual(keys);
    expect(nextSigningKeys(keys, { kind: 'update', id: REF, status: 'in_use' })).toEqual(keys);
  });

  it('refuses a second standby key', () => {
    const keys = [legacy(), key('a', 'standby'), key('b', 'previously_used')];
    const err = ruleError(() =>
      nextSigningKeys(keys, { kind: 'update', id: 'b', status: 'standby' }),
    );
    expect(err.message).toMatch(/one standby key/);
  });

  it('refuses to revoke the legacy secret (the legacy API keys stay enabled)', () => {
    const keys = [legacy('previously_used'), key('k', 'in_use')];
    const err = ruleError(() =>
      nextSigningKeys(keys, { kind: 'update', id: REF, status: 'revoked' }),
    );
    expect(err.message).toMatch(/legacy JWT secret cannot be revoked/);
  });

  it('lets the legacy secret go back to standby and in use', () => {
    let keys = [legacy('previously_used'), key('k', 'in_use')];
    keys = nextSigningKeys(keys, { kind: 'update', id: REF, status: 'standby' });
    keys = nextSigningKeys(keys, { kind: 'update', id: REF, status: 'in_use' });
    expect(statusOf(keys)).toEqual({ [REF]: 'in_use', k: 'previously_used' });
  });

  it('404s an unknown key', () => {
    expect(
      ruleError(() => nextSigningKeys([legacy()], { kind: 'update', id: 'x', status: 'revoked' }))
        .code,
    ).toBe('not_found');
  });

  it('does not change its input', () => {
    const keys = [legacy(), key('k', 'standby')];
    const copy = structuredClone(keys);
    nextSigningKeys(keys, { kind: 'update', id: 'k', status: 'in_use' });
    expect(keys).toEqual(copy);
  });
});

describe('nextSigningKeys — create', () => {
  const newKey = { id: 'n', algorithm: 'EdDSA' as const, createdAt: at(5) };

  it('adds a standby key and leaves the signer alone', () => {
    const next = nextSigningKeys([legacy()], { kind: 'create', key: newKey, status: 'standby' });
    expect(statusOf(next)).toEqual({ [REF]: 'in_use', n: 'standby' });
    expect(next.find((k) => k.id === 'n')!.legacy).toBe(false);
  });

  it('adds an in_use key and demotes the current signer', () => {
    const next = nextSigningKeys([legacy(), key('s', 'standby')], {
      kind: 'create',
      key: newKey,
      status: 'in_use',
    });
    expect(statusOf(next)).toEqual({ [REF]: 'previously_used', s: 'standby', n: 'in_use' });
  });

  it(`refuses an 11th key besides the legacy secret (cap ${MAX_SIGNING_KEYS}), revoked ones counted`, () => {
    const full = [
      legacy(),
      ...Array.from({ length: MAX_SIGNING_KEYS }, (_, i) => key(`r${i}`, 'revoked')),
    ];
    const err = ruleError(() =>
      nextSigningKeys(full, { kind: 'create', key: newKey, status: 'standby' }),
    );
    expect(err.message).toMatch(/at most 10 signing keys/);
    expect(() =>
      nextSigningKeys(full.slice(0, -1), { kind: 'create', key: newKey, status: 'standby' }),
    ).not.toThrow();
  });

  it('refuses a standby key when one exists', () => {
    const err = ruleError(() =>
      nextSigningKeys([legacy(), key('s', 'standby')], {
        kind: 'create',
        key: newKey,
        status: 'standby',
      }),
    );
    expect(err.code).toBe('invalid_transition');
  });
});

describe('nextSigningKeys — delete', () => {
  it('deletes a revoked key', () => {
    const next = nextSigningKeys([legacy(), key('r', 'revoked')], { kind: 'delete', id: 'r' });
    expect(next.map((k) => k.id)).toEqual([REF]);
  });

  it.each(['standby', 'previously_used'] as const)('refuses to delete a %s key', (status) => {
    const err = ruleError(() =>
      nextSigningKeys([legacy(), key('k', status)], { kind: 'delete', id: 'k' }),
    );
    expect(err.message).toMatch(/Only a revoked key/);
  });

  it('refuses to delete the in_use key', () => {
    expect(ruleError(() => nextSigningKeys([legacy()], { kind: 'delete', id: REF })).code).toBe(
      'invalid_transition',
    );
  });

  it('refuses to delete the legacy secret even when revoked', () => {
    const err = ruleError(() =>
      nextSigningKeys([legacy('revoked'), key('k', 'in_use')], { kind: 'delete', id: REF }),
    );
    expect(err.message).toMatch(/legacy JWT secret cannot be deleted/);
  });

  it('404s an unknown key', () => {
    expect(ruleError(() => nextSigningKeys([legacy()], { kind: 'delete', id: 'x' })).code).toBe(
      'not_found',
    );
  });
});

describe('nextSigningKeys — invariants', () => {
  it('refuses any change that leaves no key in use (corrupt input)', () => {
    const err = ruleError(() =>
      nextSigningKeys([legacy('previously_used'), key('k', 'standby', 3)], {
        kind: 'update',
        id: 'k',
        status: 'previously_used',
      }),
    );
    expect(err.message).toMatch(/exactly one key in use/);
  });
});

describe('dataPlaneKeyOrder / dataPlaneKeysChanged', () => {
  it('puts the signer apart, leaves revoked keys out, orders the rest newest first', () => {
    const order = dataPlaneKeyOrder([
      legacy('previously_used'),
      key('old', 'previously_used', 2),
      key('rev', 'revoked', 3),
      key('sb', 'standby', 4),
      key('cur', 'in_use', 5),
    ]);
    expect(order).toEqual({ signerId: 'cur', verifyOnlyIds: ['sb', 'old', REF] });
  });

  it('standby <-> previously_used does not change what the services get', () => {
    const a = [legacy(), key('k', 'standby')];
    const b = [legacy(), key('k', 'previously_used')];
    expect(dataPlaneKeysChanged(a, b)).toBe(false);
  });

  it.each([
    ['a new standby key', [legacy()], [legacy(), key('k', 'standby')]],
    [
      'a rotation',
      [legacy(), key('k', 'standby')],
      [legacy('previously_used'), key('k', 'in_use')],
    ],
    ['a revocation', [legacy(), key('k', 'previously_used')], [legacy(), key('k', 'revoked')]],
    ['an un-revocation', [legacy(), key('k', 'revoked')], [legacy(), key('k', 'standby')]],
  ])('%s changes what the services get', (_name, a, b) => {
    expect(dataPlaneKeysChanged(a, b)).toBe(true);
  });

  it('throws when no key is in use', () => {
    expect(() => dataPlaneKeyOrder([key('k', 'standby')])).toThrow(/no key in use/);
  });
});

describe('toPublicJwk', () => {
  it('keeps only the public fields of an EC key and labels it', () => {
    const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'jwk',
    }) as Jwk;
    const pub = toPublicJwk(jwk, 'kid-1', 'ES256')!;
    expect(pub).toEqual({
      kty: 'EC',
      crv: 'P-256',
      x: jwk.x,
      y: jwk.y,
      kid: 'kid-1',
      alg: 'ES256',
      use: 'sig',
      key_ops: ['verify'],
    });
    expect(pub).not.toHaveProperty('d');
  });

  it.each([
    ['rsa', 'RS256', ['kty', 'n', 'e']],
    ['ed25519', 'EdDSA', ['kty', 'crv', 'x']],
  ] as const)('keeps only the public fields of a %s key', (type, alg, fields) => {
    const jwk = (
      type === 'rsa'
        ? generateKeyPairSync('rsa', { modulusLength: 2048 })
        : generateKeyPairSync('ed25519')
    ).privateKey.export({ format: 'jwk' }) as Jwk;
    const pub = toPublicJwk(jwk, 'k', alg)!;
    expect(Object.keys(pub).sort()).toEqual([...fields, 'alg', 'key_ops', 'kid', 'use'].sort());
  });

  it('is null for HS256', () => {
    expect(toPublicJwk({ kty: 'oct', k: 'c2VjcmV0' }, 'k', 'HS256')).toBeNull();
  });
});

describe('buildDataPlaneKeys', () => {
  const SECRET = 'legacy-secret';

  it('throws for a non-legacy HS256 key (not verifiable at Storage and Realtime)', () => {
    expect(() =>
      buildDataPlaneKeys({
        legacySecret: SECRET,
        keys: [
          { ...legacy(), privateJwk: null },
          { ...key('h', 'standby'), algorithm: 'HS256', privateJwk: { kty: 'oct', k: 'eA' } },
        ],
      }),
    ).toThrow(/shared secret/);
  });

  it('throws when a non-legacy key has no material', () => {
    expect(() =>
      buildDataPlaneKeys({
        legacySecret: SECRET,
        keys: [{ ...key('cur', 'in_use'), privateJwk: null }],
      }),
    ).toThrow(/no material/);
  });
});

describe('toSigningKeyEnv', () => {
  const ecA = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  }) as Jwk;
  const ecB = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'jwk',
  }) as Jwk;
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    format: 'jwk',
  }) as Jwk;
  const SECRET = 'legacy-secret';
  const octK = Buffer.from(SECRET, 'utf8').toString('base64url');
  const pubEc = (j: Jwk, kid: string) => ({
    kty: 'EC',
    crv: 'P-256',
    x: j.x,
    y: j.y,
    kid,
    alg: 'ES256',
    use: 'sig',
    key_ops: ['verify'],
  });
  const env = (keys: SigningKeyWithMaterial[]): any => {
    const out = toSigningKeyEnv({ legacySecret: SECRET, keys });
    return { JWT_KEYS: JSON.parse(out.JWT_KEYS), JWT_JWKS: JSON.parse(out.JWT_JWKS), raw: out };
  };

  it('legacy only: empty strings (what a new project is provisioned with)', () => {
    expect(
      toSigningKeyEnv({ legacySecret: SECRET, keys: [{ ...legacy(), privateJwk: null }] }),
    ).toEqual({ JWT_KEYS: '', JWT_JWKS: '' });
  });

  it('legacy in use and every other key revoked: empty strings too', () => {
    const out = toSigningKeyEnv({
      legacySecret: SECRET,
      keys: [
        { ...legacy(), privateJwk: null },
        { ...key('r', 'revoked'), privateJwk: ecA },
      ],
    });
    expect(out).toEqual({ JWT_KEYS: '', JWT_JWKS: '' });
  });

  it('ES256 in use + legacy: private signer first, legacy oct verify-only without kid', () => {
    const out = env([
      { ...legacy('previously_used'), privateJwk: null },
      { ...key('a', 'in_use', 5), privateJwk: ecA },
    ]);
    expect(out.JWT_KEYS).toEqual([
      { ...ecA, kid: 'a', alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] },
      { kty: 'oct', k: octK, alg: 'HS256', key_ops: ['verify'] },
    ]);
    expect(out.JWT_JWKS).toEqual({
      keys: [pubEc(ecA, 'a'), { kty: 'oct', k: octK, alg: 'HS256' }],
    });
  });

  it('standby and previously_used are public verify-only keys; revoked keys are left out', () => {
    const out = env([
      { ...legacy('previously_used'), privateJwk: null },
      { ...key('old', 'previously_used', 3), privateJwk: ecB },
      { ...key('rev', 'revoked', 4), privateJwk: rsa },
      { ...key('cur', 'in_use', 5), privateJwk: ecA },
      { ...key('sb', 'standby', 6), algorithm: 'RS256', privateJwk: rsa },
    ]);
    expect(out.JWT_KEYS.map((k: Jwk) => [k.kid, k.key_ops])).toEqual([
      ['cur', ['sign', 'verify']],
      ['sb', ['verify']],
      ['old', ['verify']],
      [undefined, ['verify']],
    ]);
    expect(out.JWT_KEYS[1]).toEqual({
      kty: 'RSA',
      n: rsa.n,
      e: rsa.e,
      kid: 'sb',
      alg: 'RS256',
      use: 'sig',
      key_ops: ['verify'],
    });
    expect(out.JWT_KEYS[2]).toEqual(pubEc(ecB, 'old'));
    expect(out.JWT_JWKS.keys.map((k: Jwk) => k.kid)).toEqual(['cur', 'sb', 'old', undefined]);
    for (const k of [...out.JWT_KEYS.slice(1), ...out.JWT_JWKS.keys])
      expect(k).not.toHaveProperty('d');
    expect(out.raw!.JWT_KEYS).not.toContain('rev');
    expect(out.raw!.JWT_KEYS).not.toContain(rsa.d as string);
  });

  it('legacy in use + ES256 standby: the oct key signs, without kid', () => {
    const out = env([
      { ...legacy('in_use'), privateJwk: null },
      { ...key('sb', 'standby', 5), privateJwk: ecA },
    ]);
    expect(out.JWT_KEYS).toEqual([
      { kty: 'oct', k: octK, alg: 'HS256', key_ops: ['sign', 'verify'] },
      pubEc(ecA, 'sb'),
    ]);
    expect(out.JWT_JWKS).toEqual({
      keys: [{ kty: 'oct', k: octK, alg: 'HS256' }, pubEc(ecA, 'sb')],
    });
  });

  it('emits compact JSON (no whitespace a .env line could not carry)', () => {
    const out = toSigningKeyEnv({
      legacySecret: SECRET,
      keys: [
        { ...legacy('previously_used'), privateJwk: null },
        { ...key('a', 'in_use'), privateJwk: ecA },
      ],
    });
    expect(out.JWT_KEYS).not.toMatch(/\s/);
    expect(out.JWT_JWKS).not.toMatch(/\s/);
  });

  describe('with a gateway key', () => {
    const gw = { kty: 'EC', crv: 'P-256', x: ecB.x, y: ecB.y, kid: 'gw-kid', alg: 'ES256' };
    const gwPub = pubEc(ecB, 'gw-kid');

    it('legacy only: the oct key signs and the gateway key is appended verify-only', () => {
      const out = toSigningKeyEnv({
        legacySecret: SECRET,
        gatewayJwk: gw,
        keys: [{ ...legacy(), privateJwk: null }],
      });
      expect(JSON.parse(out.JWT_KEYS)).toEqual([
        { kty: 'oct', k: octK, alg: 'HS256', key_ops: ['sign', 'verify'] },
        gwPub,
      ]);
      expect(JSON.parse(out.JWT_JWKS)).toEqual({
        keys: [{ kty: 'oct', k: octK, alg: 'HS256' }, gwPub],
      });
    });

    it('stays verify-only behind a rotated ES256 signer', () => {
      const out = toSigningKeyEnv({
        legacySecret: SECRET,
        gatewayJwk: gw,
        keys: [
          { ...legacy('previously_used'), privateJwk: null },
          { ...key('a', 'in_use', 5), privateJwk: ecA },
        ],
      });
      const keys = JSON.parse(out.JWT_KEYS) as Jwk[];
      expect(keys.map((k) => [k.kid, k.key_ops])).toEqual([
        ['a', ['sign', 'verify']],
        [undefined, ['verify']],
        ['gw-kid', ['verify']],
      ]);
      expect(keys.filter((k) => (k.key_ops as string[]).includes('sign'))).toHaveLength(1);
      expect(JSON.parse(out.JWT_JWKS).keys.at(-1)).toEqual(gwPub);
    });

    it('is never a signer and never carries private material, even if given some', () => {
      const out = toSigningKeyEnv({
        legacySecret: SECRET,
        gatewayJwk: { ...gw, d: ecB.d },
        keys: [{ ...legacy(), privateJwk: null }],
      });
      expect(out.JWT_KEYS).not.toContain(ecB.d as string);
      expect(out.JWT_JWKS).not.toContain(ecB.d as string);
    });

    it('refuses a gateway key that is not an EC key with a kid', () => {
      for (const bad of [
        { ...gw, kid: undefined },
        { kty: 'oct', k: 'eA', kid: 'x' },
      ]) {
        expect(() =>
          toSigningKeyEnv({
            legacySecret: SECRET,
            gatewayJwk: bad as Jwk,
            keys: [{ ...legacy(), privateJwk: null }],
          }),
        ).toThrow(/gateway key/);
      }
    });
  });
});

describe('assertSigningKeyEnv', () => {
  const ok = '[{"kty":"oct","k":"eA","key_ops":["sign","verify"]}]';
  it('accepts empty strings and a well-formed pair', () => {
    expect(() => assertSigningKeyEnv({ JWT_KEYS: '', JWT_JWKS: '' })).not.toThrow();
    expect(() => assertSigningKeyEnv({ JWT_KEYS: ok, JWT_JWKS: '{"keys":[]}' })).not.toThrow();
  });

  it.each([
    [
      'JWT_KEYS not JSON',
      { JWT_KEYS: '[{', JWT_JWKS: '{"keys":[]}' },
      /JWT_KEYS is not valid JSON/,
    ],
    ['JWT_KEYS an object', { JWT_KEYS: '{"keys":[]}', JWT_JWKS: '{"keys":[]}' }, /JSON array/],
    ['no signer', { JWT_KEYS: '[{"kty":"oct","k":"eA"}]', JWT_JWKS: '{"keys":[]}' }, /exactly one/],
    [
      'two signers',
      {
        JWT_KEYS: `[${ok.slice(1, -1)},${ok.slice(1, -1)}]`,
        JWT_JWKS: '{"keys":[]}',
      },
      /exactly one/,
    ],
    ['JWT_JWKS not JSON', { JWT_KEYS: ok, JWT_JWKS: '{' }, /JWT_JWKS is not valid JSON/],
    ['JWT_JWKS an array', { JWT_KEYS: ok, JWT_JWKS: '[]' }, /keys array/],
    ['JWT_JWKS empty while JWT_KEYS is set', { JWT_KEYS: ok, JWT_JWKS: '' }, /JWT_JWKS/],
  ])('refuses %s, without echoing the value', (_name, value, message) => {
    let err: Error | undefined;
    try {
      assertSigningKeyEnv(value);
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toMatch(message);
    expect(err?.message).not.toContain('"eA"');
  });
});
