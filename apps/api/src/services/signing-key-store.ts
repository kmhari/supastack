/**
 * JWT signing keys in the control-plane database, and the apply job that gives
 * a project's services a new key set. The api never touches the project's
 * containers: the worker does (QUEUES.signingKeysApply).
 *
 * A write:
 *   1. locks the project row, refuses while another change is being applied;
 *   2. checks the change with the pure rules (`nextSigningKeys`);
 *   3. if the services keep the same keys (e.g. standby <-> previously_used,
 *      deleting a revoked key), stores the new state at once;
 *   4. otherwise stores it as pending (`pending_status`, new key with status
 *      NULL), queues the apply job and waits for it: the worker commits the
 *      pending state after the services took the new keys, or drops it and
 *      restores the previous environment when they did not.
 *
 * While the job runs, reads show the last applied state. The response is sent
 * only once the outcome is known: the key as applied, 500 `restart_failed`
 * when the services refused it (nothing changed), or 504 `apply_in_progress`
 * when the wait ran out (the job still decides; a reload shows the result).
 *
 * A pending change older than STALE_PENDING_MS (its job lost) is dropped by
 * the next write instead of blocking it.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, schema, settleSigningKeyChange } from '@supastack/db';
import { encryptJson, loadMasterKey } from '@supastack/crypto';
import { INSTANCE_COMPOSE_FILE } from '@supastack/docker-control';
import {
  QUEUES,
  SigningKeyRuleError,
  dataPlaneKeysChanged,
  nextSigningKeys,
  type SigningKeyAlgorithm,
  type SigningKeyChange,
  type SigningKeyState,
  type SigningKeyStatus,
  type SigningKeysApplyJobData,
} from '@supastack/shared';
import { ManagementApiError } from '../plugins/mgmt-api-errors.js';
import { SigningKeyMaterialError, buildSigningKeyMaterial } from './signing-key-material.js';

export type SigningKeyRow = typeof schema.authSigningKeys.$inferSelect;
type Project = { ref: string; createdAt: Date };

/** Upstream `SigningKeyResponse`. */
export interface SigningKeyResponse {
  id: string;
  algorithm: SigningKeyAlgorithm;
  status: SigningKeyStatus;
  public_jwk: unknown;
  created_at: string;
  updated_at: string;
}

export type SigningKeyWrite =
  | {
      kind: 'create';
      algorithm: SigningKeyAlgorithm;
      status: 'in_use' | 'standby';
      privateJwk?: unknown;
    }
  | { kind: 'update'; id: string; status: SigningKeyStatus }
  | { kind: 'delete'; id: string }
  | { kind: 'legacy' };

export const toSigningKeyResponse = (row: SigningKeyRow): SigningKeyResponse => ({
  id: row.id,
  algorithm: row.algorithm as SigningKeyAlgorithm,
  status: row.status as SigningKeyStatus,
  public_jwk: row.publicJwk ?? null,
  created_at: row.createdAt.toISOString(),
  updated_at: row.updatedAt.toISOString(),
});

const projectKeys = (ref: string) =>
  db().select().from(schema.authSigningKeys).where(eq(schema.authSigningKeys.instanceRef, ref));

/** A change is being applied: a key changes status, or a new key is not live yet. */
const hasPending = (rows: SigningKeyRow[]) =>
  rows.some((r) => r.pendingStatus !== null || r.status === null);

/** The project's keys as last applied; empty for a project that never changed its keys. */
export async function listAppliedSigningKeys(ref: string): Promise<SigningKeyRow[]> {
  return (await projectKeys(ref)).filter((r) => r.status !== null);
}

const toState = (row: SigningKeyRow): SigningKeyState => ({
  id: row.id,
  algorithm: row.algorithm as SigningKeyAlgorithm,
  status: row.status as SigningKeyStatus,
  legacy: row.id === row.instanceRef,
  createdAt: row.createdAt,
});

let _queue: Queue | null = null;
async function enqueueApply(data: SigningKeysApplyJobData): Promise<void> {
  if (!_queue) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL not set');
    _queue = new Queue(QUEUES.signingKeysApply, {
      connection: new Redis(url, { maxRetriesPerRequest: null }),
    });
  }
  await _queue.add('apply', data, { removeOnComplete: 50, removeOnFail: 50 });
}

const INSTANCES_DIR = process.env.INSTANCES_DIR ?? '/var/supastack/instances';
/** Longer than any apply: four service recreates, each waiting up to 60s to turn healthy. */
const STALE_PENDING_MS = 10 * 60_000;

/**
 * Whether the project's services read signing keys: its frozen compose file
 * (copied from the template at provision time) passes JWT_KEYS to GoTrue.
 * Projects provisioned before that line was enabled cannot take keys.
 */
export async function projectTakesSigningKeys(ref: string): Promise<boolean> {
  const compose = await readFile(
    path.join(INSTANCES_DIR, ref, INSTANCE_COMPOSE_FILE),
    'utf8',
  ).catch(() => '');
  return /^[ \t]*GOTRUE_JWT_KEYS:/m.test(compose);
}

export interface ApplyWait {
  timeoutMs: number;
  intervalMs: number;
}
// Recreating the services that verify JWTs, each waiting to turn healthy, takes a while.
const DEFAULT_WAIT: ApplyWait = { timeoutMs: 150_000, intervalMs: 1_000 };

/**
 * Apply one write to a project's signing keys. Returns the affected key as
 * stored afterwards (for delete: as it was before). Throws ManagementApiError.
 */
export async function writeSigningKeys(
  project: Project,
  write: SigningKeyWrite,
  wait: ApplyWait = DEFAULT_WAIT,
): Promise<SigningKeyResponse> {
  const ref = project.ref;
  // Storing the legacy row changes nothing the services see, so it works for every project.
  if (write.kind !== 'legacy' && !(await projectTakesSigningKeys(ref))) {
    throw new ManagementApiError(
      400,
      'This project was created before signing keys were available and cannot use them.',
      'not_supported_for_project',
      {},
    );
  }
  // Built before the transaction: RSA generation is slow, and a bad import is a 400 up front.
  let created: { id: string; privateJwk: unknown; publicJwk: unknown } | null = null;
  if (write.kind === 'create') {
    const id = randomUUID();
    try {
      created = { id, ...buildSigningKeyMaterial(id, write.algorithm, write.privateJwk) };
    } catch (err) {
      if (err instanceof SigningKeyMaterialError) {
        throw new ManagementApiError(400, err.message, 'validation_failed', {});
      }
      throw err;
    }
  }

  type Outcome = { pending: boolean; row: SigningKeyRow; targetStatus?: SigningKeyStatus };
  const outcome = await db().transaction(async (tx): Promise<Outcome> => {
    // One change per project at a time.
    await tx.execute(sql`SELECT 1 FROM supabase_instances WHERE ref = ${ref} FOR UPDATE`);
    const T = schema.authSigningKeys;
    let rows = await tx.select().from(T).where(eq(T.instanceRef, ref));
    const now = new Date();
    if (hasPending(rows)) {
      const since = Math.max(...rows.map((r) => r.pendingSince?.getTime() ?? 0));
      if (now.getTime() - since < STALE_PENDING_MS) {
        throw new ManagementApiError(
          409,
          'Another signing key change is being applied to this project; try again shortly.',
          'signing_key_change_in_progress',
          {},
        );
      }
      // Its apply job is gone: drop the change, the stored state is what the services run.
      await tx.delete(T).where(and(eq(T.instanceRef, ref), isNull(T.status)));
      await tx
        .update(T)
        .set({ pendingStatus: null, pendingSince: null })
        .where(eq(T.instanceRef, ref));
      rows = await tx.select().from(T).where(eq(T.instanceRef, ref));
    }
    if (rows.length === 0) {
      // The project's original secret becomes a row; it is already what the services use.
      const [legacy] = await tx
        .insert(T)
        .values({
          id: ref,
          instanceRef: ref,
          algorithm: 'HS256',
          status: 'in_use',
          createdAt: project.createdAt,
          updatedAt: now,
        })
        .returning();
      rows.push(legacy!);
    }
    if (write.kind === 'legacy') return { pending: false, row: rows.find((r) => r.id === ref)! };

    const current = rows.map(toState);
    const change: SigningKeyChange =
      write.kind === 'create'
        ? {
            kind: 'create',
            key: { id: created!.id, algorithm: write.algorithm, createdAt: now },
            status: write.status,
          }
        : write;
    let next: SigningKeyState[];
    try {
      next = nextSigningKeys(current, change);
    } catch (err) {
      if (err instanceof SigningKeyRuleError) {
        throw new ManagementApiError(
          err.code === 'not_found' ? 404 : 400,
          err.message,
          err.code,
          {},
        );
      }
      throw err;
    }

    if (write.kind === 'delete') {
      // only a revoked key can be deleted, and revoked keys are not given to the services
      const gone = rows.find((r) => r.id === write.id)!;
      await tx.delete(T).where(and(eq(T.instanceRef, ref), eq(T.id, write.id)));
      return { pending: false, row: gone };
    }

    const pending = dataPlaneKeysChanged(current, next);
    for (const key of next) {
      const before = current.find((k) => k.id === key.id);
      if (!before || before.status === key.status) continue;
      await tx
        .update(T)
        .set(
          pending
            ? { pendingStatus: key.status, pendingSince: now }
            : { status: key.status, updatedAt: now },
        )
        .where(and(eq(T.instanceRef, ref), eq(T.id, key.id)));
    }
    if (created) {
      const status = next.find((k) => k.id === created!.id)!.status;
      await tx.insert(T).values({
        id: created.id,
        instanceRef: ref,
        algorithm: (write as { algorithm: SigningKeyAlgorithm }).algorithm,
        status: pending ? null : status,
        pendingStatus: pending ? status : null,
        pendingSince: pending ? now : null,
        publicJwk: created.publicJwk,
        encryptedPrivateJwk: encryptJson(created.privateJwk, loadMasterKey()),
        createdAt: now,
        updatedAt: now,
      });
    }
    const targetId = created ? created.id : (write as { id: string }).id;
    const target = next.find((k) => k.id === targetId)!;
    const after = await tx.select().from(T).where(eq(T.instanceRef, ref));
    return { pending, row: after.find((r) => r.id === targetId)!, targetStatus: target.status };
  });

  if (!outcome.pending) return toSigningKeyResponse(outcome.row);

  try {
    await enqueueApply({ ref });
  } catch (err) {
    await settleSigningKeyChange(db(), ref, 'discard');
    throw new ManagementApiError(
      500,
      'Could not start applying the signing key change; nothing was changed.',
      'apply_not_queued',
      { cause: (err as Error).message },
    );
  }

  const deadline = Date.now() + wait.timeoutMs;
  let rows = await projectKeys(ref);
  while (hasPending(rows)) {
    if (Date.now() >= deadline) {
      throw new ManagementApiError(
        504,
        'The signing key change is still being applied. Reload to see the result.',
        'apply_in_progress',
        {},
      );
    }
    await new Promise((r) => setTimeout(r, wait.intervalMs));
    rows = await projectKeys(ref);
  }
  const applied = rows.find((r) => r.id === outcome.row.id);
  if (!applied || applied.status !== outcome.targetStatus) {
    throw new ManagementApiError(
      500,
      "The project's services did not start with the new signing keys; the previous keys are still in use.",
      'restart_failed',
      {},
    );
  }
  return toSigningKeyResponse(applied);
}
