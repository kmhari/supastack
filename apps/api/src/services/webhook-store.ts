/** Platform webhooks: endpoints and their deliveries. See migration 0029. */
import { randomUUID } from 'node:crypto';
import { decryptJson, encryptJson, loadMasterKey } from '@supastack/crypto';
import { db, schema } from '@supastack/db';
import type { WebhookEndpointSecrets } from '@supastack/shared';
import { and, desc, eq, isNull, lt, type SQL } from 'drizzle-orm';

const endpoints = schema.webhookEndpoints;
const deliveries = schema.webhookDeliveries;

/** `ref: null` = the organization's own endpoints. */
export interface Scope {
  orgId: string;
  ref: string | null;
}
export type Delivery = typeof deliveries.$inferSelect;
export interface Endpoint {
  id: string;
  url: string;
  enabled: boolean;
  description: string | null;
  eventTypes: string[];
  customHeaders: Record<string, string>;
  createdBy: string;
  createdAt: Date;
}
export interface EndpointInput {
  url?: string;
  enabled?: boolean;
  description?: string | null;
  eventTypes?: string[];
  customHeaders?: Record<string, string>;
  signingSecret?: string;
}

const inScope = (scope: Scope) =>
  and(
    eq(endpoints.orgId, scope.orgId),
    scope.ref === null ? isNull(endpoints.instanceRef) : eq(endpoints.instanceRef, scope.ref),
  );
const secretsOf = (row: typeof endpoints.$inferSelect) =>
  decryptJson<WebhookEndpointSecrets>(row.encryptedSecrets, loadMasterKey());
const view = (row: typeof endpoints.$inferSelect): Endpoint => ({
  id: row.id,
  url: row.url,
  enabled: row.enabled,
  description: row.description,
  eventTypes: row.eventTypes,
  customHeaders: secretsOf(row).custom_headers,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
});

export async function listEndpoints(scope: Scope, limit: number, offset: number) {
  const rows = await db()
    .select()
    .from(endpoints)
    .where(inScope(scope))
    .orderBy(desc(endpoints.createdAt))
    .limit(limit)
    .offset(offset);
  return rows.map(view);
}

/** An id from another project or organization reads as "not found". */
export async function getEndpoint(scope: Scope, id: string): Promise<Endpoint | null> {
  const [row] = await db()
    .select()
    .from(endpoints)
    .where(and(eq(endpoints.id, id), inScope(scope)))
    .limit(1);
  return row ? view(row) : null;
}

export async function createEndpoint(
  scope: Scope,
  createdBy: string,
  input: Required<Pick<EndpointInput, 'url' | 'eventTypes' | 'signingSecret'>> & EndpointInput,
): Promise<Endpoint> {
  const secrets: WebhookEndpointSecrets = {
    signing_secret: input.signingSecret,
    custom_headers: input.customHeaders ?? {},
  };
  const [row] = await db()
    .insert(endpoints)
    .values({
      orgId: scope.orgId,
      instanceRef: scope.ref,
      url: input.url,
      enabled: input.enabled ?? true,
      description: input.description ?? null,
      eventTypes: input.eventTypes,
      encryptedSecrets: encryptJson(secrets, loadMasterKey()),
      createdBy,
    })
    .returning();
  return view(row!);
}

/** Only the given fields change; a new secret or header set replaces the old one. */
export async function updateEndpoint(
  scope: Scope,
  id: string,
  input: EndpointInput,
): Promise<Endpoint | null> {
  const [current] = await db()
    .select()
    .from(endpoints)
    .where(and(eq(endpoints.id, id), inScope(scope)))
    .limit(1);
  if (!current) return null;
  const secrets = secretsOf(current);
  const [row] = await db()
    .update(endpoints)
    .set({
      ...(input.url !== undefined && { url: input.url }),
      ...(input.enabled !== undefined && { enabled: input.enabled }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.eventTypes !== undefined && { eventTypes: input.eventTypes }),
      ...((input.signingSecret !== undefined || input.customHeaders !== undefined) && {
        encryptedSecrets: encryptJson(
          {
            signing_secret: input.signingSecret ?? secrets.signing_secret,
            custom_headers: input.customHeaders ?? secrets.custom_headers,
          },
          loadMasterKey(),
        ),
      }),
      updatedAt: new Date(),
    })
    .where(eq(endpoints.id, id))
    .returning();
  return view(row!);
}

/** Deliveries go with the endpoint (cascade). */
export async function deleteEndpoint(scope: Scope, id: string): Promise<Endpoint | null> {
  const [row] = await db()
    .delete(endpoints)
    .where(and(eq(endpoints.id, id), inScope(scope)))
    .returning();
  return row ? view(row) : null;
}

/** Newest first; `after` returns rows older than that delivery id. */
export async function listDeliveries(
  endpointId: string,
  opts: { size: number; after?: number; filters: SQL[] },
): Promise<Delivery[]> {
  return db()
    .select()
    .from(deliveries)
    .where(
      and(
        eq(deliveries.endpointId, endpointId),
        opts.after === undefined ? undefined : lt(deliveries.id, opts.after),
        ...opts.filters,
      ),
    )
    .orderBy(desc(deliveries.id))
    .limit(opts.size);
}

export async function getDelivery(scope: Scope, id: number): Promise<Delivery | null> {
  const [row] = await db()
    .select({ delivery: deliveries })
    .from(deliveries)
    .innerJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
    .where(and(eq(deliveries.id, id), inScope(scope)))
    .limit(1);
  return row?.delivery ?? null;
}

/** Queue one delivery for the worker; returns the event id. */
export async function queueDelivery(
  endpointId: string,
  event: { id?: string; type: string; payload: unknown; timestamp?: Date },
): Promise<string> {
  const eventId = event.id ?? randomUUID();
  await db()
    .insert(deliveries)
    .values({
      endpointId,
      eventId,
      eventType: event.type,
      eventPayload: event.payload,
      ...(event.timestamp && { eventTimestamp: event.timestamp }),
    });
  return eventId;
}

/** A manual retry replaces the automatic one still waiting on this row. */
export async function cancelAutoRetry(deliveryId: number): Promise<void> {
  await db().update(deliveries).set({ retryAt: null }).where(eq(deliveries.id, deliveryId));
}
