/**
 * JWT signing keys of a project (Studio: Project Settings > JWT Keys).
 *
 * Pure rules, shared by the api (which checks a change before storing it) and
 * the worker (which turns the stored key set into what the project's services
 * are given). No I/O and no key generation here.
 *
 * The "legacy" key is the project's original HS256 secret (`jwtSecret` in the
 * instance's encrypted secrets). Its id is the project ref and its material is
 * never copied into a key row: the legacy anon/service_role keys and the
 * platform's own calls into the project are signed with that same secret.
 */

export const SIGNING_KEY_ALGORITHMS = ['EdDSA', 'ES256', 'RS256', 'HS256'] as const;
export type SigningKeyAlgorithm = (typeof SIGNING_KEY_ALGORITHMS)[number];

export const SIGNING_KEY_STATUSES = ['standby', 'in_use', 'previously_used', 'revoked'] as const;
export type SigningKeyStatus = (typeof SIGNING_KEY_STATUSES)[number];

/** One key as the rules see it: no key material. */
export interface SigningKeyState {
  id: string;
  algorithm: SigningKeyAlgorithm;
  status: SigningKeyStatus;
  /** The project's original HS256 secret. */
  legacy: boolean;
  createdAt: Date;
}

export type SigningKeyChange =
  | {
      kind: 'create';
      key: Pick<SigningKeyState, 'id' | 'algorithm' | 'createdAt'>;
      status: 'in_use' | 'standby';
    }
  | { kind: 'update'; id: string; status: SigningKeyStatus }
  | { kind: 'delete'; id: string };

export class SigningKeyRuleError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid_transition',
    message: string,
  ) {
    super(message);
    this.name = 'SigningKeyRuleError';
  }
}

/**
 * Status moves a PATCH may make. `in_use` has none: it only becomes
 * `previously_used` when another key is promoted, so a project always has
 * exactly one key that signs.
 */
const MOVES: Record<SigningKeyStatus, readonly SigningKeyStatus[]> = {
  standby: ['in_use', 'previously_used'],
  in_use: [],
  previously_used: ['standby', 'revoked'],
  revoked: ['standby'],
};

/** Keys per project besides the legacy secret, revoked ones included. */
export const MAX_SIGNING_KEYS = 10;

const demoteInUse = (k: SigningKeyState): SigningKeyState =>
  k.status === 'in_use' ? { ...k, status: 'previously_used' } : { ...k };

/**
 * The key set after `change`, or a SigningKeyRuleError. Promoting a key to
 * `in_use` (by PATCH or by creating it `in_use`) moves the current `in_use` key
 * to `previously_used` in the same step. A PATCH to the key's current status
 * changes nothing.
 */
export function nextSigningKeys(
  keys: readonly SigningKeyState[],
  change: SigningKeyChange,
): SigningKeyState[] {
  let next: SigningKeyState[];
  if (change.kind === 'create') {
    if (keys.filter((k) => !k.legacy).length >= MAX_SIGNING_KEYS) {
      throw new SigningKeyRuleError(
        'invalid_transition',
        `A project can have at most ${MAX_SIGNING_KEYS} signing keys; delete a revoked key first`,
      );
    }
    const base = change.status === 'in_use' ? keys.map(demoteInUse) : keys.map((k) => ({ ...k }));
    next = [...base, { ...change.key, status: change.status, legacy: false }];
  } else {
    const target = keys.find((k) => k.id === change.id);
    if (!target) throw new SigningKeyRuleError('not_found', 'Signing key not found');
    if (change.kind === 'delete') {
      if (target.legacy) {
        throw new SigningKeyRuleError(
          'invalid_transition',
          'The legacy JWT secret cannot be deleted',
        );
      }
      if (target.status !== 'revoked') {
        throw new SigningKeyRuleError('invalid_transition', 'Only a revoked key can be deleted');
      }
      next = keys.filter((k) => k.id !== target.id).map((k) => ({ ...k }));
    } else if (change.status === target.status) {
      return keys.map((k) => ({ ...k }));
    } else {
      if (!MOVES[target.status].includes(change.status)) {
        throw new SigningKeyRuleError(
          'invalid_transition',
          `A ${target.status} key cannot be moved to ${change.status}`,
        );
      }
      // The legacy anon/service_role keys are signed with this secret and stay enabled.
      if (change.status === 'revoked' && target.legacy) {
        throw new SigningKeyRuleError(
          'invalid_transition',
          'The legacy JWT secret cannot be revoked while the legacy API keys are enabled',
        );
      }
      const base = change.status === 'in_use' ? keys.map(demoteInUse) : keys.map((k) => ({ ...k }));
      next = base.map((k) => (k.id === target.id ? { ...k, status: change.status } : k));
    }
  }
  const count = (s: SigningKeyStatus) => next.filter((k) => k.status === s).length;
  if (count('standby') > 1) {
    throw new SigningKeyRuleError(
      'invalid_transition',
      'You may only have one standby key at a time',
    );
  }
  if (count('in_use') !== 1) {
    throw new SigningKeyRuleError(
      'invalid_transition',
      'A project must have exactly one key in use',
    );
  }
  return next;
}

/**
 * Which key signs and which keys only verify. Revoked keys are left out. The
 * verify-only keys are ordered newest first, not by status, so moving a key
 * between `standby` and `previously_used` leaves the result unchanged: both
 * are trusted for verification and neither signs.
 */
export function dataPlaneKeyOrder(keys: readonly SigningKeyState[]): {
  signerId: string;
  verifyOnlyIds: string[];
} {
  const signer = keys.find((k) => k.status === 'in_use');
  if (!signer) throw new Error('signing keys: no key in use');
  const verifyOnlyIds = keys
    .filter((k) => k.status === 'standby' || k.status === 'previously_used')
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id))
    .map((k) => k.id);
  return { signerId: signer.id, verifyOnlyIds };
}

/** True when the project's services must be given new key material for `next`. */
export function dataPlaneKeysChanged(
  current: readonly SigningKeyState[],
  next: readonly SigningKeyState[],
): boolean {
  return JSON.stringify(dataPlaneKeyOrder(current)) !== JSON.stringify(dataPlaneKeyOrder(next));
}

export type Jwk = { kty: string; [field: string]: unknown };

/** The fields that make up each key type's public half (RFC 7518 section 6). */
const PUBLIC_FIELDS: Record<string, readonly string[]> = {
  RSA: ['kty', 'n', 'e'],
  EC: ['kty', 'crv', 'x', 'y'],
  OKP: ['kty', 'crv', 'x'],
};

/**
 * The public JWK of an asymmetric private JWK, labelled with the key's id as
 * `kid`. Null for HS256: a shared secret has no public half.
 */
export function toPublicJwk(
  privateJwk: Jwk,
  id: string,
  algorithm: SigningKeyAlgorithm,
): Jwk | null {
  const fields = PUBLIC_FIELDS[privateJwk.kty];
  if (algorithm === 'HS256' || !fields) return null;
  const pub: Jwk = { kty: privateJwk.kty };
  for (const f of fields) pub[f] = privateJwk[f];
  return { ...pub, kid: id, alg: algorithm, use: 'sig', key_ops: ['verify'] };
}

export interface SigningKeyWithMaterial extends SigningKeyState {
  /** Private JWK; null for the legacy key, whose material is the project's jwtSecret. */
  privateJwk: Jwk | null;
}

/** Input of `buildDataPlaneKeys`: the keys the services should trust, and the legacy secret. */
export interface DataPlaneKeyInput {
  keys: readonly SigningKeyWithMaterial[];
  legacySecret: string;
  /**
   * Public JWK of the project's gateway key, which signed the internal JWTs
   * the gateway swaps publishable and secret API keys for. Trusted for
   * verification always, never a signer and never a signing key, so rotating
   * signing keys leaves those API keys working.
   */
  gatewayJwk?: Jwk | null;
}

/**
 * Signing keys for the auth service (GoTrue's `GOTRUE_JWT_KEYS`). The signer
 * comes first, private, and is the only key whose `key_ops` holds `sign`; every
 * other asymmetric key is public and verify-only. The legacy secret is always
 * there as an `oct` key: once this list is non-empty GoTrue checks HS256 tokens
 * against it and no longer against `GOTRUE_JWT_SECRET`.
 */
export interface AuthServiceSigningKeys {
  keys: Jwk[];
}

/**
 * Verification key set for REST, Storage and Realtime (`JWT_JWKS`): the public
 * JWK of every trusted asymmetric key, plus the legacy secret as an `oct` key
 * (PostgREST checks HS256 tokens only through it).
 */
export interface VerificationKeySet {
  keys: Jwk[];
}

/** Turn a key set into what the project's services are given. Revoked keys are left out. */
export function buildDataPlaneKeys(input: DataPlaneKeyInput): {
  authService: AuthServiceSigningKeys;
  verification: VerificationKeySet;
} {
  const { signerId, verifyOnlyIds } = dataPlaneKeyOrder(input.keys);
  const byId = new Map(input.keys.map((k) => [k.id, k]));
  const authKeys: Jwk[] = [];
  const verifyKeys: Jwk[] = [];
  for (const id of [signerId, ...verifyOnlyIds]) {
    const key = byId.get(id)!;
    const signs = id === signerId;
    if (key.legacy) {
      // no kid: tokens signed with the legacy secret never carried one
      const oct: Jwk = {
        kty: 'oct',
        k: Buffer.from(input.legacySecret, 'utf8').toString('base64url'),
        alg: 'HS256',
      };
      authKeys.push({ ...oct, key_ops: signs ? ['sign', 'verify'] : ['verify'] });
      verifyKeys.push(oct);
      continue;
    }
    // Storage and Realtime check HS256 only against their own secret, so a second shared secret would not verify there.
    if (key.algorithm === 'HS256') throw new Error(`signing keys: key ${id} is a shared secret`);
    if (!key.privateJwk) throw new Error(`signing keys: key ${id} has no material`);
    const pub = toPublicJwk(key.privateJwk, id, key.algorithm)!;
    authKeys.push(
      signs
        ? {
            ...key.privateJwk,
            kid: id,
            alg: key.algorithm,
            use: 'sig',
            key_ops: ['sign', 'verify'],
          }
        : pub,
    );
    verifyKeys.push(pub);
  }
  if (input.gatewayJwk) {
    const pub = toPublicJwk(input.gatewayJwk, String(input.gatewayJwk.kid), 'ES256');
    if (!pub || input.gatewayJwk.kty !== 'EC' || !input.gatewayJwk.kid) {
      throw new Error('signing keys: the gateway key is not an ES256 public key');
    }
    authKeys.push(pub);
    verifyKeys.push(pub);
  }
  return { authService: { keys: authKeys }, verification: { keys: verifyKeys } };
}

/** The two `.env` variables the project's services read their keys from. */
export interface SigningKeyEnv {
  /** GoTrue: a bare JSON array (an object here stops GoTrue with the value in its log). */
  JWT_KEYS: string;
  /** REST, Storage, Realtime: `{"keys":[...]}`. */
  JWT_JWKS: string;
}

/**
 * The `.env` values for a key set: compact JSON, checked before it is returned.
 * A project with no gateway key whose only trusted key is the legacy secret
 * gets empty strings, which is what such a project was provisioned with.
 */
export function toSigningKeyEnv(input: DataPlaneKeyInput): SigningKeyEnv {
  const trusted = input.keys.filter((k) => k.status !== 'revoked');
  const legacyOnly = trusted.length === 1 && trusted[0]!.legacy && trusted[0]!.status === 'in_use';
  if (legacyOnly && !input.gatewayJwk) {
    return { JWT_KEYS: '', JWT_JWKS: '' };
  }
  const { authService, verification } = buildDataPlaneKeys(input);
  const env = {
    JWT_KEYS: JSON.stringify(authService.keys),
    JWT_JWKS: JSON.stringify({ keys: verification.keys }),
  };
  assertSigningKeyEnv(env);
  return env;
}

/** Refuse values the services would not start with. Never echoes a value. */
export function assertSigningKeyEnv(env: SigningKeyEnv): void {
  if (env.JWT_KEYS === '' && env.JWT_JWKS === '') return;
  const parse = (name: keyof SigningKeyEnv): unknown => {
    try {
      return JSON.parse(env[name]);
    } catch {
      throw new Error(`signing keys: ${name} is not valid JSON`);
    }
  };
  const keys = parse('JWT_KEYS');
  if (!Array.isArray(keys)) throw new Error('signing keys: JWT_KEYS must be a JSON array');
  const signers = keys.filter(
    (k) =>
      k !== null &&
      typeof k === 'object' &&
      Array.isArray((k as Jwk).key_ops) &&
      ((k as Jwk).key_ops as unknown[]).includes('sign'),
  );
  if (signers.length !== 1) {
    throw new Error('signing keys: JWT_KEYS must hold exactly one signing key');
  }
  const jwks = parse('JWT_JWKS') as { keys?: unknown } | null;
  if (!jwks || typeof jwks !== 'object' || !Array.isArray(jwks.keys)) {
    throw new Error('signing keys: JWT_JWKS must be an object with a keys array');
  }
}

/** Payload of the signing-keys apply job: no key material, the worker reads it from the database. */
export type SigningKeysApplyJobData = { ref: string };
