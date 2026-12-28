import { pgTable, text, timestamp, jsonb, customType, index } from 'drizzle-orm/pg-core';
import { supabaseInstances } from './instances.js';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * JWT signing keys of a project. See migration 0030 for the status /
 * pending_status split. The legacy key's id is the project ref.
 */
export const authSigningKeys = pgTable(
  'auth_signing_keys',
  {
    id: text('id').primaryKey(),
    instanceRef: text('instance_ref')
      .notNull()
      .references(() => supabaseInstances.ref, { onDelete: 'cascade' }),
    /** 'EdDSA' | 'ES256' | 'RS256' | 'HS256' */
    algorithm: text('algorithm').notNull(),
    /** What the project's services were last given; NULL for a key not applied yet. */
    status: text('status'),
    /** The status this key takes once the running apply job succeeds. */
    pendingStatus: text('pending_status'),
    pendingSince: timestamp('pending_since', { withTimezone: true }),
    publicJwk: jsonb('public_jwk'),
    /** Master-key envelope of the private JWK; NULL for the legacy key. */
    encryptedPrivateJwk: bytea('encrypted_private_jwk'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ refIdx: index('idx_auth_signing_keys_ref').on(t.instanceRef) }),
);
