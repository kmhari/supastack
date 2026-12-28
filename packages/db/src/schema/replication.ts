import { pgTable, bigint, text, timestamp, jsonb, customType, index } from 'drizzle-orm/pg-core';
import { supabaseInstances } from './instances.js';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * Replication (Studio "Pipelines"). See migration 0027. A source row means
 * replication is enabled for the project; each pipeline runs as one
 * etl-replicator container started by the worker.
 */
export const replicationSources = pgTable('replication_sources', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
  instanceRef: text('instance_ref')
    .notNull()
    .unique()
    .references(() => supabaseInstances.ref, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const replicationDestinations = pgTable(
  'replication_destinations',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
    instanceRef: text('instance_ref')
      .notNull()
      .references(() => supabaseInstances.ref, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Destination settings without secrets, e.g. `{ clickhouse: { url, user, database } }`. */
    config: jsonb('config').notNull(),
    /** Master-key envelope of the secret fields, same nesting as `config`. */
    encryptedSecrets: bytea('encrypted_secrets'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ refIdx: index('idx_replication_destinations_ref').on(t.instanceRef) }),
);

export const replicationPipelines = pgTable(
  'replication_pipelines',
  {
    /** Part of the replication slot name: lowercase letters and digits. */
    id: text('id').primaryKey(),
    instanceRef: text('instance_ref')
      .notNull()
      .references(() => supabaseInstances.ref, { onDelete: 'cascade' }),
    destinationId: bigint('destination_id', { mode: 'number' })
      .notNull()
      .references(() => replicationDestinations.id, { onDelete: 'cascade' }),
    config: jsonb('config').notNull(),
    /** 'started' | 'stopped' — what the user asked for. */
    desiredState: text('desired_state').notNull().default('stopped'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ refIdx: index('idx_replication_pipelines_ref').on(t.instanceRef) }),
);
