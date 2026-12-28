import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SupastackDb } from './client.js';

/**
 * Queue one webhook delivery per enabled endpoint subscribed to `type`.
 * Organization endpoints get the events of every project in the organization;
 * project endpoints get their own project's events only. Give `ref` for a
 * project event; give `orgId` too when the project row may already be gone.
 * Never throws: a webhook problem must not fail the action that caused it.
 */
export async function emitWebhookEvent(
  db: SupastackDb,
  type: string,
  target: { orgId?: string; ref?: string },
): Promise<void> {
  const ref = target.ref ?? null;
  try {
    await db.execute(sql`
      INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, event_payload)
      SELECT e.id, ${randomUUID()}::uuid, ${type},
             jsonb_build_object('organization_slug', e.org_id, 'project_ref', ${ref}::text)
      FROM webhook_endpoints e
      WHERE e.enabled
        AND e.org_id = COALESCE(${target.orgId ?? null}::text,
                                (SELECT org_id FROM supabase_instances WHERE ref = ${ref}::text))
        AND (e.instance_ref IS NULL OR e.instance_ref = ${ref}::text)
        AND (e.event_types @> ARRAY['*'] OR e.event_types @> ARRAY[${type}::text])`);
  } catch (err) {
    console.error(`webhook event ${type} not queued: ${(err as Error).message}`);
  }
}
