import {
  pgTable,
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { organizations } from './identity.js';
import { supabaseInstances } from './instances.js';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/** Platform webhooks. See migration 0029. */
export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: text('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** NULL = organization scope. */
    instanceRef: text('instance_ref').references(() => supabaseInstances.ref, {
      onDelete: 'cascade',
    }),
    url: text('url').notNull(),
    description: text('description'),
    enabled: boolean('enabled').notNull().default(true),
    eventTypes: text('event_types').array().notNull(),
    /** Master-key envelope of `{ signing_secret, custom_headers }`. */
    encryptedSecrets: bytea('encrypted_secrets').notNull(),
    /** Creator's email at creation time, shown as-is by Studio. */
    createdBy: text('created_by').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ scopeIdx: index('idx_webhook_endpoints_scope').on(t.orgId, t.instanceRef) }),
);

/** One row per attempt; `pending` rows are the worker's queue. */
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  endpointId: uuid('endpoint_id')
    .notNull()
    .references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull(),
  eventType: text('event_type').notNull(),
  eventPayload: jsonb('event_payload').notNull(),
  eventTimestamp: timestamp('event_timestamp', { withTimezone: true }).notNull().defaultNow(),
  attempt: integer('attempt').notNull().default(1),
  status: text('status').notNull().default('pending'),
  responseCode: integer('response_code').notNull().default(0),
  responseHeaders: jsonb('response_headers').notNull().default({}),
  responseBody: text('response_body'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  attemptTimestamp: timestamp('attempt_timestamp', { withTimezone: true }).notNull().defaultNow(),
  retryAt: timestamp('retry_at', { withTimezone: true }),
});
