import { db, schema } from '@supastack/db';
import { QUEUES, type LogDebugMode } from '@supastack/shared';
import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';

export async function getLogSettings(
  ref: string,
): Promise<{ orgId: string; mode: LogDebugMode } | null> {
  const [row] = await db()
    .select({
      orgId: schema.supabaseInstances.orgId,
      mode: schema.supabaseInstances.logDebugMode,
    })
    .from(schema.supabaseInstances)
    .where(eq(schema.supabaseInstances.ref, ref))
    .limit(1);
  return row ?? null;
}

let _queue: Queue | null = null;
/** Store the wanted mode, then have the worker make the project's vector match it. */
export async function setLogDebugMode(ref: string, mode: LogDebugMode): Promise<void> {
  await db()
    .update(schema.supabaseInstances)
    .set({ logDebugMode: mode, updatedAt: new Date() })
    .where(eq(schema.supabaseInstances.ref, ref));
  if (!_queue) {
    _queue = new Queue(QUEUES.lifecycle, {
      connection: new Redis(process.env.REDIS_URL ?? 'redis://redis:6379', {
        maxRetriesPerRequest: null,
      }),
    });
  }
  await _queue.add('log-settings', { ref }, { removeOnComplete: 50, removeOnFail: 50 });
}
