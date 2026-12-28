import { generateKeyPairSync, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const FIVE_YEARS_SEC = 5 * 365 * 24 * 60 * 60;

/**
 * Sign a Supabase-shaped JWT with HS256. Used to mint per-instance
 * `anon_key` and `service_role_key`. The signature MUST validate against
 * the same `jwtSecret` — verified by tests as the anti-SupaConsole
 * regression guard.
 */
export function signSupabaseJwt(
  jwtSecret: string,
  payload: { role: 'anon' | 'service_role'; ref?: string; iss?: string; expSec?: number },
): string {
  const iat = Math.floor(Date.now() / 1000);
  const body = {
    role: payload.role,
    iss: payload.iss ?? 'supabase',
    ...(payload.ref ? { ref: payload.ref } : {}),
    iat,
    exp: iat + (payload.expSec ?? FIVE_YEARS_SEC),
  };
  return jwt.sign(body, jwtSecret, { algorithm: 'HS256' });
}

/** Verify a signed JWT against the given secret. Returns the decoded payload or null. */
export function verifySupabaseJwt(token: string, jwtSecret: string): jwt.JwtPayload | null {
  try {
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    return typeof decoded === 'string' ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * A project's gateway key: the internal ES256 JWTs the gateway swaps
 * publishable and secret API keys for, and the public JWK that verifies them.
 * The private key exists only inside this call, so nothing can sign another
 * token with it.
 */
export interface GatewayKeys {
  /** EC P-256 public JWK with kid, alg ES256, use sig. */
  publicJwk: { kty: string; [field: string]: unknown };
  anonKey: string;
  serviceRoleKey: string;
}

export function mintGatewayKeys(expSec: number = FIVE_YEARS_SEC): GatewayKeys {
  const kid = randomUUID();
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const iat = Math.floor(Date.now() / 1000);
  const sign = (role: 'anon' | 'service_role') =>
    jwt.sign({ role, iss: 'supabase', iat, exp: iat + expSec }, privateKey, {
      algorithm: 'ES256',
      keyid: kid,
    });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  return {
    publicJwk: { kty: kty!, crv, x, y, kid, alg: 'ES256', use: 'sig' },
    anonKey: sign('anon'),
    serviceRoleKey: sign('service_role'),
  };
}
