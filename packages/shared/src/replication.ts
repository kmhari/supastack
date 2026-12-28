/**
 * Replication pipelines: the facts the api (which stores and reports) and the
 * worker (which runs the containers) must agree on.
 */

/** supabase/etl replicator, pinned by commit sha. License: Apache-2.0. */
export const ETL_REPLICATOR_IMAGE =
  'public.ecr.aws/supabase/etl-replicator:8c9e45834c60a375a635e76df3382e07c181389c';

/** Pipeline ids go into slot names, paths and container names. */
export const REPLICATION_PIPELINE_ID_RE = /^[a-z0-9]{6,28}$/;

export const replicationContainerName = (ref: string, pipelineId: string) =>
  `supastack-${ref}-etl-${pipelineId}`;

/**
 * Secret fields of each destination type. They are stored encrypted, never
 * returned by the api, and reach the replicator as environment variables.
 */
export const REPLICATION_SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  big_query: ['service_account_key'],
  clickhouse: ['password'],
  snowflake: ['private_key', 'private_key_passphrase'],
  ducklake: ['catalog_url', 's3_access_key_id', 's3_secret_access_key'],
};

/** The pipeline settings the replicator's `pipeline:` block accepts from us. */
export const REPLICATION_PIPELINE_KEYS = [
  'publication_name',
  'batch',
  'table_error_retry_delay_ms',
  'table_error_retry_max_attempts',
  'max_table_sync_workers',
  'max_copy_connections_per_table',
  'memory_refresh_interval_ms',
  'replication_lag_refresh_interval_ms',
  'memory_backpressure',
  'table_sync_copy',
  'invalidated_slot_behavior',
] as const;

/** One replication slot for the apply worker plus one per table-sync worker (default 4). */
export const replicationSlotsNeeded = (config: { max_table_sync_workers?: number | null }) =>
  (config.max_table_sync_workers ?? 4) + 1;

export type ReplicationJobData = {
  ref: string;
  pipelineId: string;
  action: 'start' | 'stop' | 'delete' | 'rollback';
  /** rollback only: the tables to copy again from scratch */
  tableIds?: number[];
};
