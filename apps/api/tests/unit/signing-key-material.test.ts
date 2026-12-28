import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Jwk } from '@supastack/shared';
import {
  SigningKeyMaterialError,
  buildSigningKeyMaterial,
} from '../../src/services/signing-key-material.js';

const ec = () =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) as Jwk;
const ed = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as Jwk;
const rsa = (bits = 2048) =>
  generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ format: 'jwk' }) as Jwk;
const oct = (bytes = 32) => ({ kty: 'oct', k: Buffer.alloc(bytes, 7).toString('base64url') });

/** The stored private JWK signs what the returned public JWK verifies. */
function pairWorks(privateJwk: Jwk, publicJwk: Jwk, alg: string): boolean {
  const digest = alg === 'EdDSA' ? null : 'sha256';
  const msg = Buffer.from('probe');
  const sig = sign(digest, msg, createPrivateKey({ key: privateJwk as never, format: 'jwk' }));
  return verify(digest, msg, createPublicKey({ key: publicJwk as never, format: 'jwk' }), sig);
}

function materialError(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SigningKeyMaterialError) return err.message;
    throw err;
  }
  throw new Error('expected a SigningKeyMaterialError');
}

describe('buildSigningKeyMaterial — generate', () => {
  it.each([
    ['ES256', 'EC'],
    ['EdDSA', 'OKP'],
    ['RS256', 'RSA'],
  ] as const)('%s: a %s key pair whose public half carries the id as kid', (alg, kty) => {
    const { privateJwk, publicJwk } = buildSigningKeyMaterial('key-1', alg);
    expect(privateJwk.kty).toBe(kty);
    expect(privateJwk).toHaveProperty('d');
    expect(publicJwk).toMatchObject({ kty, kid: 'key-1', alg, use: 'sig', key_ops: ['verify'] });
    expect(publicJwk).not.toHaveProperty('d');
    expect(pairWorks(privateJwk, publicJwk!, alg)).toBe(true);
  });

  it('HS256: a 32-byte secret and no public half', () => {
    const { privateJwk, publicJwk } = buildSigningKeyMaterial('k', 'HS256');
    expect(privateJwk.kty).toBe('oct');
    expect(Buffer.from(privateJwk.k as string, 'base64url')).toHaveLength(32);
    expect(publicJwk).toBeNull();
  });

  it('generates a fresh key each time (null private_jwk means generate)', () => {
    const a = buildSigningKeyMaterial('k', 'ES256', null);
    const b = buildSigningKeyMaterial('k', 'ES256');
    expect(a.privateJwk.d).not.toBe(b.privateJwk.d);
  });
});

describe('buildSigningKeyMaterial — import', () => {
  it.each([
    ['ES256', ec],
    ['EdDSA', ed],
    ['RS256', () => rsa()],
  ] as const)('%s: keeps the key, replaces the kid, drops unknown fields', (alg, make) => {
    const jwk: Jwk = { ...make(), kid: 'theirs', extra: 'dropped' };
    const { privateJwk, publicJwk } = buildSigningKeyMaterial('ours', alg, jwk);
    expect(privateJwk.d).toBe(jwk.d);
    expect(privateJwk).not.toHaveProperty('extra');
    expect(publicJwk!.kid).toBe('ours');
    expect(pairWorks(privateJwk, publicJwk!, alg)).toBe(true);
  });

  it('HS256: keeps a secret of 32 bytes or more', () => {
    const { privateJwk } = buildSigningKeyMaterial('k', 'HS256', oct(48));
    expect(privateJwk).toEqual({ kty: 'oct', k: oct(48).k });
  });

  it.each([
    ['not an object', 'ES256', 'nope', /JSON Web Key object/],
    ['an array', 'ES256', [], /JSON Web Key object/],
    ['the wrong kty', 'ES256', ed(), /kty must be "EC"/],
    ['the wrong curve', 'ES256', { ...ec(), crv: 'P-384' }, /crv must be "P-256"/],
    ['a different alg', 'ES256', { ...ec(), alg: 'ES384' }, /alg must be ES256/],
    ['a missing field', 'ES256', { ...ec(), y: undefined }, /private_jwk\.y must be/],
    ['a non-base64url field', 'EdDSA', { ...ed(), x: 'a+b/c=' }, /private_jwk\.x must be/],
    ['a short HS256 secret', 'HS256', oct(16), /at least 32 bytes/],
    ['an RSA key under 2048 bits', 'RS256', rsa(1024), /at least 2048 bits/],
    ['another RSA exponent', 'RS256', { ...rsa(), e: 'Aw' }, /AQAB/],
    ['garbage key data', 'EdDSA', { ...ed(), d: 'AAAA' }, /not a valid private key|do not match/],
  ] as const)('refuses %s', (_name, alg, input, message) => {
    expect(materialError(() => buildSigningKeyMaterial('k', alg, input))).toMatch(message);
  });

  it('refuses a key whose public part belongs to another key, without echoing key material', () => {
    const a = ec();
    const b = ec();
    const msg = materialError(() =>
      buildSigningKeyMaterial('k', 'ES256', { ...a, x: b.x, y: b.y }),
    );
    expect(msg).toMatch(/not a valid private key|do not match/);
    for (const v of [a.d, a.x, b.x]) expect(msg).not.toContain(v as string);
  });
});
