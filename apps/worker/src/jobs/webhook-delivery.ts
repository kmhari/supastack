/**
 * Sends platform webhook deliveries. `webhook_deliveries` is the queue: the api
 * and the worker insert `pending` rows (`emitWebhookEvent`, "test", "retry")
 * and this tick sends them. A crash mid-send leaves the row pending, so a
 * receiver can get the same event twice (same `webhook-id`).
 */
import { createHmac } from 'node:crypto';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import { db, schema } from '@supastack/db';
import { logger, type WebhookEndpointSecrets } from '@supastack/shared';
import { asc, eq, sql } from 'drizzle-orm';
import { guardedPost } from '../services/guarded-fetch.js';

const endpoints = schema.webhookEndpoints;
const deliveries = schema.webhookDeliveries;

/** Seconds to wait after failed attempt 1, 2, 3, 4. A fifth failure is final. */
export const RETRY_DELAYS_S = [60, 300, 1800, 7200];
const BATCH = 20;

/** Standard Webhooks signature: the key is the base64 part of the secret. */
export function signWebhook(secret: string, id: string, sentAt: string, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return createHmac('sha256', key).update(`${id}.${sentAt}.${body}`).digest('base64');
}

/** Standard Webhooks request: https://www.standardwebhooks.com */
export function buildWebhookRequest(
  event: { id: string; type: string; timestamp: Date; payload: unknown },
  secrets: WebhookEndpointSecrets,
  now: Date = new Date(),
): { headers: Record<string, string>; body: string } {
  const body = JSON.stringify({
    id: event.id,
    type: event.type,
    timestamp: event.timestamp.toISOString(),
    payload: event.payload,
  });
  const sentAt = String(Math.floor(now.getTime() / 1000));
  const signature = signWebhook(secrets.signing_secret, event.id, sentAt, body);
  return {
    body,
    // ours last: a custom header cannot replace them
    headers: {
      ...secrets.custom_headers,
      'content-type': 'application/json',
      'user-agent': 'supastack-webhooks',
      'webhook-id': event.id,
      'webhook-timestamp': sentAt,
      'webhook-signature': `v1,${signature}`,
    },
  };
}

type Pending = {
  delivery: typeof deliveries.$inferSelect;
  endpoint: typeof endpoints.$inferSelect;
};

async function send({ delivery, endpoint }: Pending): Promise<void> {
  let result: Partial<typeof deliveries.$inferInsert>;
  if (!endpoint.enabled) {
    result = { status: 'skipped' };
  } else {
    try {
      const secrets = decryptJson<WebhookEndpointSecrets>(
        endpoint.encryptedSecrets,
        loadMasterKey(),
      );
      const res = await guardedPost(
        endpoint.url,
        buildWebhookRequest(
          {
            id: delivery.eventId,
            type: delivery.eventType,
            timestamp: delivery.eventTimestamp,
            payload: delivery.eventPayload,
          },
          secrets,
        ),
      );
      // a redirect is not followed, so it is a failure
      const ok = res.status >= 200 && res.status < 300;
      result = {
        status: ok ? 'success' : 'failure',
        responseCode: res.status,
        responseHeaders: res.headers,
        responseBody: res.body,
        errorCode: ok ? null : 'http_error',
        errorMessage: ok ? null : `receiver answered ${res.status}`,
      };
    } catch (err) {
      const e = err as { code?: string; name?: string; message: string };
      result = {
        status: 'failure',
        responseCode: 0,
        errorCode: e.code ?? (e.name === 'TimeoutError' ? 'timeout' : 'request_failed'),
        errorMessage: e.message.slice(0, 500),
      };
    }
  }
  const delay = RETRY_DELAYS_S[delivery.attempt - 1];
  const isTest = (delivery.eventPayload as { is_test?: boolean }).is_test === true;
  await db()
    .update(deliveries)
    .set({
      ...result,
      attemptTimestamp: new Date(),
      retryAt:
        result.status === 'failure' && delay !== undefined && !isTest
          ? new Date(Date.now() + delay * 1000)
          : null,
    })
    .where(eq(deliveries.id, delivery.id));
}

export async function handleWebhookDeliveryTick(): Promise<void> {
  // a failed attempt whose wait is over becomes the next attempt
  await db().execute(sql`
    WITH due AS (
      UPDATE webhook_deliveries SET retry_at = NULL WHERE retry_at <= now()
      RETURNING endpoint_id, event_id, event_type, event_payload, event_timestamp, attempt
    )
    INSERT INTO webhook_deliveries
      (endpoint_id, event_id, event_type, event_payload, event_timestamp, attempt)
    SELECT endpoint_id, event_id, event_type, event_payload, event_timestamp, attempt + 1 FROM due`);

  // shortcut: one worker assumed; add FOR UPDATE SKIP LOCKED when the worker scales out
  const pending = await db()
    .select({ delivery: deliveries, endpoint: endpoints })
    .from(deliveries)
    .innerJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
    .where(eq(deliveries.status, 'pending'))
    .orderBy(asc(deliveries.id))
    .limit(BATCH);
  const results = await Promise.allSettled(pending.map(send));
  for (const r of results) {
    if (r.status === 'rejected') logger.error({ err: r.reason }, 'webhook delivery not recorded');
  }
}
