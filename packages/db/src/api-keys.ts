import { sql } from 'drizzle-orm';
import type { SupastackDb } from './client.js';

/**
 * End a project's pending API-key change. `commit` (the gateway took it):
 * deleted keys go, created keys become live. `discard` (it did not, or the
 * job was lost): created keys go, deleted keys stay live.
 */
export async function settleApiKeyChange(
  db: SupastackDb,
  ref: string,
  outcome: 'commit' | 'discard',
): Promise<void> {
  const drop = outcome === 'commit' ? 'delete' : 'create';
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`DELETE FROM project_api_keys WHERE instance_ref = ${ref} AND pending = ${drop}`,
    );
    await tx.execute(sql`
      UPDATE project_api_keys SET pending = NULL, pending_since = NULL, updated_at = now()
      WHERE instance_ref = ${ref} AND pending IS NOT NULL`);
  });
}
