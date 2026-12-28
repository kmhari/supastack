import { pgTable, text, timestamp, jsonb, customType, index } from 'drizzle-orm/pg-core';
import { supabaseInstances } from './instances.js';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/** Publishable and secret API keys of a project. See migration 0031 for `pending`. */
export const projectApiKeys = pgTable(
  'project_api_keys',
  {
    id: text('id').primaryKey(),
    instanceRef: text('instance_ref')
      .notNull()
      .references(() => supabaseInstances.ref, { onDelete: 'cascade' }),
    /** 'publishable' | 'secret' */
    type: text('type').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    /** Master-key envelope of the full key. */
    encryptedKey: bytea('encrypted_key').notNull(),
    prefix: text('prefix').notNull(),
    hash: text('hash').notNull(),
    secretJwtTemplate: jsonb('secret_jwt_template'),
    /** 'create' | 'delete' while the apply job runs, else NULL. */
    pending: text('pending'),
    pendingSince: timestamp('pending_since', { withTimezone: true }),
    insertedAt: timestamp('inserted_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ refIdx: index('idx_project_api_keys_ref').on(t.instanceRef) }),
);
