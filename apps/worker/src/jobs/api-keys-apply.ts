/**
 * Give a project's gateway its stored publishable/secret API keys.
 *
 * The api stores a change as pending (`project_api_keys.pending`: 'create' or
 * 'delete') and queues `{ ref }`. This job rewrites both key sections of the
 * project's `volumes/api/kong.yml` from the database (every key not pending
 * delete), re-renders Kong's config, checks it, reloads Kong, and waits until
 * the gateway answers for the changed keys the new way; then it commits the
 * change. If any step fails, the previous file is written back,
 * Kong is re-rendered and reloaded from it, and the change is undone. The api
 * waits for that outcome, so a key is never reported created before the
 * gateway takes it, nor deleted while the gateway still takes it.
 *
 * Safe to run twice: with nothing pending it does nothing.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db, schema, settleApiKeyChange } from '@supastack/db';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import { composeExec, renderKongApiKeys } from '@supastack/docker-control';
import { logger, type ApiKeysApplyJobData } from '@supastack/shared';
import { withProjectConfigLock } from '../config-lock.js';

const INSTANCES_DIR = process.env.INSTANCES_DIR ?? '/var/supastack/instances';
const kongPath = (ref: string) => path.join(INSTANCES_DIR, ref, 'volumes', 'api', 'kong.yml');

/**
 * `render` rebuilds Kong's live config from the mounted kong.yml, but exits 0
 * even when that failed, so `kong config parse` is the check before reloading.
 */
export const KONG_APPLY_COMMAND =
  '/home/kong/kong-entrypoint.sh render && kong config parse /usr/local/kong/kong.yml && kong reload';

/** The side effects of an apply, replaceable in tests. */
export interface ApiKeyApplyDeps {
  withLock<T>(ref: string, fn: () => Promise<T>): Promise<T>;
  readKong(ref: string): Promise<string>;
  writeKong(ref: string, content: string): Promise<void>;
  kongApply(ref: string): Promise<void>;
  /** Whether the running gateway accepts `key` right now. */
  gatewayTakes(ref: string, key: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

/** `kong reload` returns before the new workers serve; old ones answer a little longer. */
const GATEWAY_WAIT_MS = 20_000;
const GATEWAY_POLL_MS = 300;
/** Old and new workers overlap briefly, so one matching answer is not enough. */
const GATEWAY_SETTLED_AFTER = 3;

async function waitForGateway(
  deps: ApiKeyApplyDeps,
  ref: string,
  changed: { key: string; taken: boolean }[],
): Promise<void> {
  let inARow = 0;
  for (let waited = 0; ; waited += GATEWAY_POLL_MS) {
    const asWanted = await Promise.all(
      changed.map((c) =>
        deps.gatewayTakes(ref, c.key).then(
          (taken) => taken === c.taken,
          () => false,
        ),
      ),
    );
    inARow = asWanted.every(Boolean) ? inARow + 1 : 0;
    if (inARow >= GATEWAY_SETTLED_AFTER) return;
    if (waited >= GATEWAY_WAIT_MS) throw new Error('gateway still answers the old way');
    await deps.sleep(GATEWAY_POLL_MS);
  }
}

export const dockerApiKeyDeps: ApiKeyApplyDeps = {
  withLock: withProjectConfigLock,
  readKong: (ref) => readFile(kongPath(ref), 'utf8'),
  // In place (truncate and write the same file): kong.yml is a single-file bind
  // mount, and a file renamed over it is not seen inside the container.
  writeKong: (ref, content) => writeFile(kongPath(ref), content),
  async kongApply(ref) {
    const { exitCode } = await composeExec(
      { projectName: `supastack-${ref}`, dir: path.join(INSTANCES_DIR, ref) },
      'kong',
      ['sh', '-c', KONG_APPLY_COMMAND],
    );
    if (exitCode !== 0) throw new Error(`kong apply exited ${exitCode}`);
  },
  // key-auth answers 401 for a key it does not hold; anything else means it took it.
  async gatewayTakes(ref, key) {
    const [inst] = await db()
      .select({ portKong: schema.supabaseInstances.portKong })
      .from(schema.supabaseInstances)
      .where(eq(schema.supabaseInstances.ref, ref))
      .limit(1);
    if (!inst) throw new Error('instance not found');
    const res = await fetch(`http://host.docker.internal:${inst.portKong}/rest/v1/`, {
      headers: { apikey: key },
      signal: AbortSignal.timeout(3000),
    });
    return res.status !== 401;
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Never the error's own text: it may carry a key. */
const reasonOf = (err: unknown) => (err instanceof Error ? err.name : 'unknown');

export async function handleApiKeysApply(
  { ref }: ApiKeysApplyJobData,
  deps: ApiKeyApplyDeps = dockerApiKeyDeps,
): Promise<void> {
  const log = logger.child({ job: 'api-keys-apply', ref });
  const rows = await db()
    .select()
    .from(schema.projectApiKeys)
    .where(eq(schema.projectApiKeys.instanceRef, ref));
  if (!rows.some((r) => r.pending !== null)) {
    log.info('nothing pending');
    return;
  }
  try {
    const masterKey = loadMasterKey();
    const keys: { publishable: string[]; secret: string[] } = { publishable: [], secret: [] };
    const changed: { key: string; taken: boolean }[] = [];
    const ordered = [...rows].sort(
      (a, b) => a.insertedAt.getTime() - b.insertedAt.getTime() || a.id.localeCompare(b.id),
    );
    for (const r of ordered) {
      const key = decryptJson<{ key: string }>(r.encryptedKey, masterKey).key;
      if (r.pending !== null) changed.push({ key, taken: r.pending !== 'delete' });
      if (r.pending !== 'delete') (r.type === 'secret' ? keys.secret : keys.publishable).push(key);
    }
    await deps.withLock(ref, async () => {
      const previous = await deps.readKong(ref);
      const next = renderKongApiKeys(previous, keys);
      await deps.writeKong(ref, next);
      try {
        await deps.kongApply(ref);
        await waitForGateway(deps, ref, changed);
      } catch (err) {
        log.error({ reason: reasonOf(err) }, 'gateway did not take the keys; restoring');
        for (const [step, run] of [
          ['write', () => deps.writeKong(ref, previous)],
          ['apply', () => deps.kongApply(ref)],
        ] as const) {
          await run().catch((restoreErr: unknown) =>
            log.error({ step, reason: reasonOf(restoreErr) }, 'restoring the previous keys failed'),
          );
        }
        throw err;
      }
    });
  } catch (err) {
    await settleApiKeyChange(db(), ref, 'discard');
    log.error({ reason: reasonOf(err) }, 'api keys not applied');
    throw new Error('api keys: the project gateway did not take the change');
  }
  await settleApiKeyChange(db(), ref, 'commit');
  log.info('api keys applied');
}
