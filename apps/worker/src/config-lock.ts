/**
 * The per-project config-write lock, shared with the api's
 * withProjectConfigLock (same key, same token-checked release), so no two
 * writers change one project's config files at the same time.
 */
import { Redis } from 'ioredis';

/** The api's lock lives 60s; wait that long for it. */
const LOCK_WAIT_MS = 60_000;
/** Longer than a signing-key apply plus its rollback (eight recreates). */
const LOCK_TTL_SECONDS = 600;

let redis: Redis | null = null;

export async function withProjectConfigLock<T>(ref: string, fn: () => Promise<T>): Promise<T> {
  redis ??= new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
  const key = `supastack:config-write-lock:${ref}`;
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while ((await redis.set(key, token, 'EX', LOCK_TTL_SECONDS, 'NX')) !== 'OK') {
    if (Date.now() > deadline) throw new Error('config lock busy');
    await new Promise((r) => setTimeout(r, 1_000));
  }
  try {
    return await fn();
  } finally {
    if ((await redis.get(key)) === token) await redis.del(key).catch(() => {});
  }
}
