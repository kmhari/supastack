import { sql } from 'drizzle-orm';
import type { SupastackDb } from './client.js';

/**
 * End a project's pending signing-key change. `commit` makes every pending
 * status the stored one; `discard` drops the keys that were never applied and
 * clears the pending statuses. Used by the worker after an apply, and by the
 * api when the apply job could not be queued.
 */
export async function settleSigningKeyChange(
  db: SupastackDb,
  ref: string,
  outcome: 'commit' | 'discard',
): Promise<void> {
  await db.transaction(async (tx) => {
    if (outcome === 'commit') {
      await tx.execute(sql`
        UPDATE auth_signing_keys
        SET status = pending_status, pending_status = NULL, pending_since = NULL, updated_at = now()
        WHERE instance_ref = ${ref} AND pending_status IS NOT NULL`);
    } else {
      await tx.execute(
        sql`DELETE FROM auth_signing_keys WHERE instance_ref = ${ref} AND status IS NULL`,
      );
      await tx.execute(sql`
        UPDATE auth_signing_keys SET pending_status = NULL, pending_since = NULL
        WHERE instance_ref = ${ref} AND pending_status IS NOT NULL`);
    }
  });
}
