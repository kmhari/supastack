/**
 * Give a project's services its pending JWT signing-key set.
 *
 * The api stores the change as pending (`auth_signing_keys.pending_status`, a
 * new key with status NULL) and queues `{ ref }`. This job renders the key set
 * the change asks for into the project's `.env` (JWT_KEYS for GoTrue, JWT_JWKS
 * for REST, Storage and Realtime), recreates those services, and then commits
 * the pending state. If any step fails, the previous `.env` is written back,
 * the same services are recreated from it, and the pending state is dropped.
 * The api waits for that outcome.
 *
 * Safe to run twice: with nothing pending it does nothing.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { db, schema, settleSigningKeyChange } from '@supastack/db';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import {
  composeExec,
  composeUpService,
  updateEnvFile,
  waitContainerHealthy,
  type ComposeContext,
} from '@supastack/docker-control';
import {
  logger,
  toSigningKeyEnv,
  type Jwk,
  type SigningKeyAlgorithm,
  type SigningKeyEnv,
  type SigningKeyStatus,
  type SigningKeyWithMaterial,
  type SigningKeysApplyJobData,
} from '@supastack/shared';

const INSTANCES_DIR = process.env.INSTANCES_DIR ?? '/var/supastack/instances';

/**
 * Verifiers first, so they already trust a new signer when GoTrue starts
 * signing with it; GoTrue last.
 * shortcut: always all four services, even when only the signer changed
 * (a promote needs auth alone); recreate auth only for a promote when the
 * apply time matters.
 */
export const APPLY_ORDER = ['rest', 'storage', 'realtime', 'auth'] as const;
type Service = (typeof APPLY_ORDER)[number];

const HEALTHY_TIMEOUT_MS = 60_000;
/** The api's per-project config lock lives 60s; wait that long for it. */
const LOCK_WAIT_MS = 60_000;
/** Longer than a full apply plus its rollback (eight recreates). */
const LOCK_TTL_SECONDS = 600;
/** shortcut: rest has no healthcheck; a fixed pause after it runs, until the template gives it one. */
const REST_SETTLE_MS = 3_000;

/** The side effects of an apply, replaceable in tests. */
export interface ApplyDeps {
  withLock<T>(ref: string, fn: () => Promise<T>): Promise<T>;
  readEnv(ref: string): Promise<string>;
  writeEnv(ref: string, content: string): Promise<void>;
  recreate(ref: string, service: Service): Promise<void>;
  waitReady(ref: string, service: Service): Promise<void>;
  kongReload(ref: string): Promise<void>;
}

let redis: Redis | null = null;
const ctx = (ref: string): ComposeContext => ({
  projectName: `supastack-${ref}`,
  dir: path.join(INSTANCES_DIR, ref),
});
const envPath = (ref: string) => path.join(INSTANCES_DIR, ref, '.env');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const dockerApplyDeps: ApplyDeps = {
  // Same key and token rule as the api's withProjectConfigLock, so an
  // auth-config write and a key apply never rewrite the same .env together.
  async withLock(ref, fn) {
    redis ??= new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    const key = `supastack:config-write-lock:${ref}`;
    const token = `${process.pid}-${Date.now()}-${Math.random()}`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    while ((await redis.set(key, token, 'EX', LOCK_TTL_SECONDS, 'NX')) !== 'OK') {
      if (Date.now() > deadline) throw new Error('config lock busy');
      await sleep(1_000);
    }
    try {
      return await fn();
    } finally {
      if ((await redis.get(key)) === token) await redis.del(key).catch(() => {});
    }
  },
  readEnv: (ref) => readFile(envPath(ref), 'utf8'),
  async writeEnv(ref, content) {
    const tmp = `${envPath(ref)}.tmp-${process.pid}`;
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, envPath(ref));
  },
  recreate: (ref, service) => composeUpService(ctx(ref), service),
  async waitReady(ref, service) {
    await waitContainerHealthy(`supastack-${ref}-${service}-1`, HEALTHY_TIMEOUT_MS);
    if (service === 'rest') await sleep(REST_SETTLE_MS);
  },
  // Kong keeps the old upstream addresses of recreated containers until it reloads.
  async kongReload(ref) {
    const { exitCode } = await composeExec(ctx(ref), 'kong', ['kong', 'reload']);
    if (exitCode !== 0) throw new Error(`kong reload exited ${exitCode}`);
  },
};

async function recreateAll(ref: string, deps: ApplyDeps): Promise<void> {
  for (const service of APPLY_ORDER) {
    await deps.recreate(ref, service);
    await deps.waitReady(ref, service);
  }
  await deps.kongReload(ref);
}

/** Never the error's own text: it may echo a value from the key material. */
const reasonOf = (err: unknown) => (err instanceof Error ? err.name : 'unknown');

export async function handleSigningKeysApply(
  { ref }: SigningKeysApplyJobData,
  deps: ApplyDeps = dockerApplyDeps,
): Promise<void> {
  const log = logger.child({ job: 'signing-keys-apply', ref });
  const rows = await db()
    .select()
    .from(schema.authSigningKeys)
    .where(eq(schema.authSigningKeys.instanceRef, ref));
  if (!rows.some((r) => r.pendingStatus !== null)) {
    log.info('nothing pending');
    return;
  }
  const [instance] = await db()
    .select({ encryptedSecrets: schema.supabaseInstances.encryptedSecrets })
    .from(schema.supabaseInstances)
    .where(eq(schema.supabaseInstances.ref, ref))
    .limit(1);
  if (!instance) return; // project deleted while the job waited; its rows went with it

  try {
    const masterKey = loadMasterKey();
    const { jwtSecret } = decryptJson<{ jwtSecret: string }>(instance.encryptedSecrets, masterKey);
    const keys: SigningKeyWithMaterial[] = rows
      .map((r) => ({ r, status: (r.pendingStatus ?? r.status) as SigningKeyStatus }))
      .filter(({ status }) => status !== 'revoked')
      .map(({ r, status }) => ({
        id: r.id,
        algorithm: r.algorithm as SigningKeyAlgorithm,
        status,
        legacy: r.id === ref,
        createdAt: r.createdAt,
        privateJwk: r.encryptedPrivateJwk
          ? decryptJson<Jwk>(r.encryptedPrivateJwk, masterKey)
          : null,
      }));
    // Checked before the file is touched: a malformed value stops GoTrue with the value in its log.
    const env: SigningKeyEnv = toSigningKeyEnv({ keys, legacySecret: jwtSecret });
    await deps.withLock(ref, () => applyEnv(ref, { ...env }, deps, log));
  } catch (err) {
    await settleSigningKeyChange(db(), ref, 'discard');
    log.error({ reason: reasonOf(err) }, 'signing keys not applied');
    throw new Error('signing keys: the project services did not take the new keys');
  }
  await settleSigningKeyChange(db(), ref, 'commit');
  log.info('signing keys applied');
}

async function applyEnv(
  ref: string,
  env: Record<string, string>,
  deps: ApplyDeps,
  log: typeof logger,
): Promise<void> {
  const backup = await deps.readEnv(ref);
  const next = updateEnvFile(backup, env, 'generated');
  await deps.writeEnv(ref, next);
  try {
    await recreateAll(ref, deps);
  } catch (err) {
    log.error({ reason: reasonOf(err) }, 'services did not take the new keys; restoring');
    // Every step is tried even when one fails, so each service gets the old keys back.
    const steps: [string, () => Promise<void>][] = [
      ['env', () => deps.writeEnv(ref, backup)],
      ...APPLY_ORDER.map((s): [string, () => Promise<void>] => [
        s,
        async () => {
          await deps.recreate(ref, s);
          await deps.waitReady(ref, s);
        },
      ]),
      ['kong', () => deps.kongReload(ref)],
    ];
    for (const [step, run] of steps) {
      await run().catch((restoreErr: unknown) =>
        log.error({ step, reason: reasonOf(restoreErr) }, 'restoring the previous keys failed'),
      );
    }
    throw err;
  }
}
