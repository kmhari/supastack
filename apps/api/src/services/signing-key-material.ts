/**
 * Key material for JWT signing keys: generate one per algorithm, or check an
 * imported private JWK. Node's crypto does both; nothing here logs or echoes
 * key material, error messages name fields only.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { toPublicJwk, type Jwk, type SigningKeyAlgorithm } from '@supastack/shared';

export class SigningKeyMaterialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SigningKeyMaterialError';
  }
}

const fail = (message: string): never => {
  throw new SigningKeyMaterialError(message);
};

/** Key type, curve and required fields per algorithm (upstream `CreateSigningKeyBody.private_jwk`). */
const SHAPE: Record<SigningKeyAlgorithm, { kty: string; crv?: string; required: string[] }> = {
  RS256: { kty: 'RSA', required: ['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'] },
  ES256: { kty: 'EC', crv: 'P-256', required: ['x', 'y', 'd'] },
  EdDSA: { kty: 'OKP', crv: 'Ed25519', required: ['x', 'd'] },
  HS256: { kty: 'oct', required: ['k'] },
};

/** RFC 7518 section 3.2: an HS256 key must be at least as long as the hash, 256 bits. */
const MIN_HS256_BYTES = 32;
const MIN_RSA_BITS = 2048;

function generatePrivateJwk(algorithm: SigningKeyAlgorithm): Jwk {
  if (algorithm === 'HS256') return { kty: 'oct', k: randomBytes(32).toString('base64url') };
  const { privateKey } =
    algorithm === 'EdDSA'
      ? generateKeyPairSync('ed25519')
      : algorithm === 'ES256'
        ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : generateKeyPairSync('rsa', { modulusLength: MIN_RSA_BITS });
  return privateKey.export({ format: 'jwk' }) as Jwk;
}

function importPrivateJwk(algorithm: SigningKeyAlgorithm, input: unknown): Jwk {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('private_jwk must be a JSON Web Key object');
  }
  const jwk = input as Record<string, unknown>;
  const shape = SHAPE[algorithm];
  if (jwk.kty !== shape.kty) fail(`private_jwk.kty must be "${shape.kty}" for ${algorithm}`);
  if (shape.crv && jwk.crv !== shape.crv) {
    fail(`private_jwk.crv must be "${shape.crv}" for ${algorithm}`);
  }
  if (jwk.alg !== undefined && jwk.alg !== algorithm) fail(`private_jwk.alg must be ${algorithm}`);
  for (const field of shape.required) {
    if (typeof jwk[field] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(jwk[field] as string)) {
      fail(`private_jwk.${field} must be a base64url string`);
    }
  }

  if (algorithm === 'HS256') {
    const secret = Buffer.from(jwk.k as string, 'base64url');
    if (secret.length < MIN_HS256_BYTES) {
      fail(`An HS256 secret must be at least ${MIN_HS256_BYTES} bytes (256 bits)`);
    }
    return { kty: 'oct', k: secret.toString('base64url') };
  }
  if (algorithm === 'RS256' && jwk.e !== 'AQAB') {
    fail('RSA keys must use the 65537 (AQAB) public exponent');
  }

  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: jwk as JsonWebKey, format: 'jwk' });
    publicKey = createPublicKey({
      key: toPublicJwk(jwk as Jwk, '', algorithm) as JsonWebKey,
      format: 'jwk',
    });
  } catch {
    return fail('private_jwk is not a valid private key');
  }
  if (
    algorithm === 'RS256' &&
    (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS
  ) {
    fail(`RSA keys must be at least ${MIN_RSA_BITS} bits`);
  }
  // The public half the services will be given must verify what the private half signs.
  const probe = randomBytes(32);
  const digest = algorithm === 'EdDSA' ? null : 'sha256';
  if (!verify(digest, probe, publicKey, sign(digest, probe, privateKey))) {
    fail('The public and private parts of private_jwk do not match');
  }
  // Re-export: keeps only the key's own fields, drops anything else the caller sent.
  return privateKey.export({ format: 'jwk' }) as Jwk;
}

/**
 * Material for a new key: generated, or imported from `privateJwk` when given.
 * The key's id is its `kid`; an imported `kid` is not kept.
 */
export function buildSigningKeyMaterial(
  id: string,
  algorithm: SigningKeyAlgorithm,
  privateJwk?: unknown,
): { privateJwk: Jwk; publicJwk: Jwk | null } {
  const priv =
    privateJwk === undefined || privateJwk === null
      ? generatePrivateJwk(algorithm)
      : importPrivateJwk(algorithm, privateJwk);
  return { privateJwk: priv, publicJwk: toPublicJwk(priv, id, algorithm) };
}
