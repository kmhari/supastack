import { createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintGatewayKeys } from '../../src/jwt.js';

const part = (token: string, i: number) =>
  JSON.parse(Buffer.from(token.split('.')[i]!, 'base64url').toString('utf8'));

describe('mintGatewayKeys', () => {
  const keys = mintGatewayKeys();

  it('mints anon and service_role ES256 JWTs with the key id in the header', () => {
    for (const [token, role] of [
      [keys.anonKey, 'anon'],
      [keys.serviceRoleKey, 'service_role'],
    ] as const) {
      expect(part(token, 0)).toEqual({ alg: 'ES256', typ: 'JWT', kid: keys.publicJwk.kid });
      const body = part(token, 1);
      expect(body).toMatchObject({ role, iss: 'supabase' });
      expect(body.exp - body.iat).toBe(5 * 365 * 24 * 60 * 60);
    }
  });

  it('both verify against the public JWK (raw r||s signature)', () => {
    const pub = createPublicKey({ key: keys.publicJwk as never, format: 'jwk' });
    for (const token of [keys.anonKey, keys.serviceRoleKey]) {
      const [h, p, s] = token.split('.');
      const ok = verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: pub, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s!, 'base64url'),
      );
      expect(ok).toBe(true);
    }
  });

  it('returns only the public half', () => {
    expect(keys.publicJwk).toEqual({
      kty: 'EC',
      crv: 'P-256',
      x: expect.any(String),
      y: expect.any(String),
      kid: expect.any(String),
      alg: 'ES256',
      use: 'sig',
    });
    expect(keys.publicJwk).not.toHaveProperty('d');
  });

  it('sad: a token from another gateway key does not verify', () => {
    const other = mintGatewayKeys();
    const pub = createPublicKey({ key: other.publicJwk as never, format: 'jwk' });
    const [h, p, s] = keys.anonKey.split('.');
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: pub, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s!, 'base64url'),
      ),
    ).toBe(false);
    expect(other.publicJwk.kid).not.toBe(keys.publicJwk.kid);
  });
});
