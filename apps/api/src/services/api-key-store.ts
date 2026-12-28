/**
 * Publishable and secret API keys in the control-plane database, and the
 * apply job that gives them to the project's gateway (QUEUES.apiKeysApply).
 * The api never touches the gateway: the worker does.
 *
 * A create or delete:
 *   1. locks the project row, refuses while another change is being applied
 *      (one older than STALE_PENDING_MS, whose job was lost, is dropped);
 *   2. stores the change as pending (`pending`: 'create' or 'delete');
 *   3. queues the apply job and waits for it. The worker commits the change
 *      once the gateway took it, or undoes it and restores the gateway.
 *
 * Reads show live keys only: a key pending create is hidden, a key pending
 * delete is still listed (the gateway still takes it). So a key is never
 * reported created before the gateway takes it, nor deleted while it does.
 * Renames (name/description) touch the database only.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { and, eq, sql } from 'drizzle-orm';
import { db, schema, settleApiKeyChange } from '@supastack/db';
import { decryptJson, encryptJson, loadMasterKey } from '@supastack/crypto';
import { kongTakesApiKeys } from '@supastack/docker-control';
import { MAX_API_KEYS, QUEUES, type ApiKeyType, type ApiKeysApplyJobData } from '@supastack/shared';
import { ManagementApiError } from '../plugins/mgmt-api-errors.js';
import { generateApiKey } from './api-key-material.js';

export type ApiKeyRow = typeof schema.projectApiKeys.$inferSelect;

/** Upstream `ApiKeyResponse` for a publishable/secret key. */
export interface ApiKeyResponse {
  api_key: string;
  id: string;
  type: ApiKeyType;
  prefix: string;
  name: string;
  description: string | null;
  hash: string;
  secret_jwt_template: Record<string, unknown> | null;
  inserted_at: string;
  updated_at: string;
}

/** The one template a secret key can carry: it acts as service_role. */
export const SECRET_JWT_TEMPLATE = { role: 'service_role' } as const;

const T = schema.projectApiKeys;
const INSTANCES_DIR = process.env.INSTANCES_DIR ?? '/var/supastack/instances';
/** Longer than any apply: up to 60s waiting for the config lock, then about a second. */
const STALE_PENDING_MS = 5 * 60_000;

/**
 * The key as a response. A secret key shows only its first 15 characters
 * unless `reveal` (the caller asked and may see credentials).
 */
export function toApiKeyResponse(row: ApiKeyRow, reveal: boolean): ApiKeyResponse {
  const key = decryptJson<{ key: string }>(row.encryptedKey, loadMasterKey()).key;
  return {
    api_key: row.type === 'secret' && !reveal ? row.prefix : key,
    id: row.id,
    type: row.type as ApiKeyType,
    prefix: row.prefix,
    name: row.name,
    description: row.description,
    hash: row.hash,
    secret_jwt_template: (row.secretJwtTemplate as Record<string, unknown> | null) ?? null,
    inserted_at: row.insertedAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

const projectKeys = (ref: string) => db().select().from(T).where(eq(T.instanceRef, ref));
const isLive = (r: ApiKeyRow) => r.pending !== 'create';
const hasPending = (rows: ApiKeyRow[]) => rows.some((r) => r.pending !== null);

/** The project's live keys, oldest first. */
export async function listApiKeys(ref: string): Promise<ApiKeyRow[]> {
  return (await projectKeys(ref))
    .filter(isLive)
    .sort((a, b) => a.insertedAt.getTime() - b.insertedAt.getTime() || a.id.localeCompare(b.id));
}

export async function getApiKey(ref: string, id: string): Promise<ApiKeyRow | null> {
  return (await listApiKeys(ref)).find((r) => r.id === id) ?? null;
}

/**
 * Whether the project can take publishable/secret keys: it was provisioned
 * with a gateway key, and its frozen gateway config has the key markers.
 */
export async function projectTakesApiKeys(ref: string, hasGatewayKey: boolean): Promise<boolean> {
  if (!hasGatewayKey) return false;
  const kong = await readFile(
    path.join(INSTANCES_DIR, ref, 'volumes', 'api', 'kong.yml'),
    'utf8',
  ).catch(() => '');
  return kongTakesApiKeys(kong);
}

/** Name and description only; the database alone holds them. Null when there is no such live key. */
export async function updateApiKey(
  ref: string,
  id: string,
  patch: { name?: string; description?: string | null },
): Promise<ApiKeyRow | null> {
  if (!(await getApiKey(ref, id))) return null;
  await db()
    .update(T)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(T.instanceRef, ref), eq(T.id, id)));
  return getApiKey(ref, id);
}

let _queue: Queue | null = null;
async function enqueueApply(data: ApiKeysApplyJobData): Promise<void> {
  if (!_queue) {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('REDIS_URL not set');
    _queue = new Queue(QUEUES.apiKeysApply, {
      connection: new Redis(url, { maxRetriesPerRequest: null }),
    });
  }
  await _queue.add('apply', data, { removeOnComplete: 50, removeOnFail: 50 });
}

export interface ApplyWait {
  timeoutMs: number;
  intervalMs: number;
}
// A gateway reload shows within seconds, but the job waits up to 20 s for it,
// and may first wait for the config lock.
const DEFAULT_WAIT: ApplyWait = { timeoutMs: 45_000, intervalMs: 250 };

export type ApiKeyWrite =
  | {
      kind: 'create';
      type: ApiKeyType;
      name: string;
      description: string | null;
    }
  | { kind: 'delete'; id: string };

type Project = { ref: string; hasGatewayKey: boolean };

/**
 * Create or delete a key and wait for the gateway. Returns the key as live
 * afterwards (for delete: as it was). Throws ManagementApiError.
 */
export async function writeApiKey(
  project: Project,
  write: ApiKeyWrite,
  wait: ApplyWait = DEFAULT_WAIT,
): Promise<ApiKeyRow> {
  const { ref } = project;
  if (write.kind === 'delete' && !(await getApiKey(ref, write.id))) {
    throw new ManagementApiError(404, 'API key not found', 'not_found', { id: write.id });
  }
  if (!(await projectTakesApiKeys(ref, project.hasGatewayKey))) {
    throw new ManagementApiError(
      400,
      'This project was created before publishable and secret API keys were available and cannot use them.',
      'not_supported_for_project',
      {},
    );
  }

  const id = await db().transaction(async (tx): Promise<string> => {
    // One change per project at a time.
    await tx.execute(sql`SELECT 1 FROM supabase_instances WHERE ref = ${ref} FOR UPDATE`);
    let rows = await tx.select().from(T).where(eq(T.instanceRef, ref));
    const now = new Date();
    if (hasPending(rows)) {
      const since = Math.max(...rows.map((r) => r.pendingSince?.getTime() ?? 0));
      if (now.getTime() - since < STALE_PENDING_MS) {
        throw new ManagementApiError(
          409,
          'Another API key change is being applied to this project; try again shortly.',
          'api_key_change_in_progress',
          {},
        );
      }
      // Its apply job is gone: undo it, the gateway still runs the live keys.
      await tx.delete(T).where(and(eq(T.instanceRef, ref), eq(T.pending, 'create')));
      await tx.update(T).set({ pending: null, pendingSince: null }).where(eq(T.instanceRef, ref));
      rows = await tx.select().from(T).where(eq(T.instanceRef, ref));
    }
    if (write.kind === 'delete') {
      if (!rows.some((r) => r.id === write.id)) {
        throw new ManagementApiError(404, 'API key not found', 'not_found', { id: write.id });
      }
      await tx
        .update(T)
        .set({ pending: 'delete', pendingSince: now })
        .where(and(eq(T.instanceRef, ref), eq(T.id, write.id)));
      return write.id;
    }
    if (rows.length >= MAX_API_KEYS) {
      throw new ManagementApiError(
        400,
        `A project can have at most ${MAX_API_KEYS} publishable and secret API keys; delete one first.`,
        'validation_failed',
        {},
      );
    }
    const { key, prefix, hash } = generateApiKey(ref, write.type);
    const newId = randomUUID();
    await tx.insert(T).values({
      id: newId,
      instanceRef: ref,
      type: write.type,
      name: write.name,
      description: write.description,
      encryptedKey: encryptJson({ key }, loadMasterKey()),
      prefix,
      hash,
      secretJwtTemplate: write.type === 'secret' ? SECRET_JWT_TEMPLATE : null,
      pending: 'create',
      pendingSince: now,
      insertedAt: now,
      updatedAt: now,
    });
    return newId;
  });
  const before = (await projectKeys(ref)).find((r) => r.id === id)!;

  try {
    await enqueueApply({ ref });
  } catch (err) {
    await settleApiKeyChange(db(), ref, 'discard');
    throw new ManagementApiError(
      500,
      'Could not start applying the API key change; nothing was changed.',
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
        'The API key change is still being applied. Reload to see the result.',
        'apply_in_progress',
        {},
      );
    }
    await new Promise((r) => setTimeout(r, wait.intervalMs));
    rows = await projectKeys(ref);
  }
  const after = rows.find((r) => r.id === id);
  const applied = write.kind === 'create' ? after !== undefined : after === undefined;
  if (!applied) {
    throw new ManagementApiError(
      500,
      "The project's gateway did not take the API key change; nothing was changed.",
      'apply_failed',
      {},
    );
  }
  return after ?? { ...before, pending: null, pendingSince: null };
}
