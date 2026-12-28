/**
 * What replication reads and changes in a project's own Postgres: its tables
 * and publications, and the state the etl replicator keeps in schema `etl`.
 *
 * Every function takes a connected client; routes open it with
 * `withPerInstancePg(ref, fn, { user: 'supabase_admin' })` (the role the
 * replicator itself runs as, and the only one that can read schema `etl`).
 */
import type pg from 'pg';

export type SourceTable = {
  id: number;
  schema: string;
  name: string;
  kind: 'table' | 'partitioned_table';
  partition_parent_id: number | null;
};

export const PUBLICATION_OPERATIONS = ['insert', 'update', 'delete', 'truncate'] as const;
type Operation = (typeof PUBLICATION_OPERATIONS)[number];

export type PublicationBody =
  | { type: 'all_tables'; operations: Operation[]; publish_via_partition_root?: boolean }
  | {
      type: 'tables_in_schema';
      schemas: string[];
      operations: Operation[];
      publish_via_partition_root?: boolean;
    }
  | {
      type: 'tables';
      tables: { id: number; columns?: string[] | null; row_filter?: string | null }[];
      operations: Operation[];
      publish_via_partition_root?: boolean;
    };

// Catalog schemas, the replicator's own state, and the internal `_realtime` / `_analytics` kind.
const USER_TABLE_FILTER = `c.relkind in ('r', 'p')
  and n.nspname not in ('pg_catalog', 'information_schema', 'etl')
  and n.nspname !~ '^(pg_|_)'`;

const TABLE_COLUMNS = `c.oid::int as id, n.nspname as schema, c.relname as name,
  case c.relkind when 'p' then 'partitioned_table' else 'table' end as kind,
  (select i.inhparent::int from pg_inherits i where i.inhrelid = c.oid limit 1) as partition_parent_id`;

export async function listTables(client: pg.Client): Promise<SourceTable[]> {
  const { rows } = await client.query(
    `select ${TABLE_COLUMNS} from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where ${USER_TABLE_FILTER} order by 2, 3`,
  );
  return rows;
}

export async function listColumns(client: pg.Client, tableId: number) {
  const { rows } = await client.query(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
            not a.attnotnull as nullable,
            coalesce(a.attnum = any(i.indkey), false) as primary_key
       from pg_attribute a
       left join pg_index i on i.indrelid = a.attrelid and i.indisprimary
      where a.attrelid = $1::oid and a.attnum > 0 and not a.attisdropped
      order by a.attnum`,
    [tableId],
  );
  return rows as { name: string; type: string; nullable: boolean; primary_key: boolean }[];
}

export async function listPublications(client: pg.Client): Promise<{ name: string }[]> {
  const { rows } = await client.query(`select pubname as name from pg_publication order by 1`);
  return rows;
}

/** A publication in the shape Studio edits, or null when it does not exist. */
export async function getPublication(client: pg.Client, name: string) {
  const { rows: pubs } = await client.query(
    `select oid, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate, pubviaroot
       from pg_publication where pubname = $1`,
    [name],
  );
  const pub = pubs[0];
  if (!pub) return null;

  const { rows: tables } = await client.query(
    `select ${TABLE_COLUMNS},
            case when pr.prattrs is not null then pt.attnames::text[] end as columns,
            pt.rowfilter as row_filter
       from pg_publication_tables pt
       join pg_namespace n on n.nspname = pt.schemaname
       join pg_class c on c.relname = pt.tablename and c.relnamespace = n.oid
       left join pg_publication_rel pr on pr.prpubid = $2 and pr.prrelid = c.oid
      where pt.pubname = $1 order by 2, 3`,
    [name, pub.oid],
  );
  const { rows: schemas } = await client.query(
    `select n.nspname as schema from pg_publication_namespace pn
       join pg_namespace n on n.oid = pn.pnnspid where pn.pnpubid = $1 order by 1`,
    [pub.oid],
  );

  const shared = {
    operations: PUBLICATION_OPERATIONS.filter((op) => pub[`pub${op}`]),
    publish_via_partition_root: pub.pubviaroot as boolean,
  };
  const config = pub.puballtables
    ? { type: 'all_tables' as const, ...shared }
    : schemas.length > 0
      ? { type: 'tables_in_schema' as const, schemas: schemas.map((s) => s.schema), ...shared }
      : {
          type: 'tables' as const,
          tables: tables.map((t) => ({
            id: t.id,
            schema: t.schema,
            name: t.name,
            columns: t.columns ?? null,
            row_filter: t.row_filter ?? null,
          })),
          ...shared,
        };
  return {
    name,
    config,
    tables: tables.map(({ id, schema, name: table, kind, partition_parent_id }) => ({
      id,
      schema,
      name: table,
      kind,
      partition_parent_id,
    })) as SourceTable[],
  };
}

/** Thrown for a body the database cannot turn into a publication; the route answers 400. */
export class PublicationInputError extends Error {}

/** Create the publication, or change an existing one to match `body`. */
export async function putPublication(
  client: pg.Client,
  name: string,
  body: PublicationBody,
): Promise<'created' | 'updated'> {
  const id = (s: string) => client.escapeIdentifier(s);
  const options = `publish = '${body.operations.join(', ')}', publish_via_partition_root = ${
    body.publish_via_partition_root ? 'true' : 'false'
  }`;

  let target: string;
  if (body.type === 'all_tables') {
    target = 'ALL TABLES';
  } else if (body.type === 'tables_in_schema') {
    if (body.schemas.length === 0) throw new PublicationInputError('pick at least one schema');
    target = `TABLES IN SCHEMA ${body.schemas.map(id).join(', ')}`;
  } else {
    if (body.tables.length === 0) throw new PublicationInputError('pick at least one table');
    const { rows } = await client.query(
      `select c.oid::int as id, n.nspname as schema, c.relname as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.oid = any($1::oid[]) and ${USER_TABLE_FILTER}`,
      [body.tables.map((t) => t.id)],
    );
    const byId = new Map(rows.map((r) => [r.id as number, r]));
    target =
      'TABLE ' +
      body.tables
        .map((t) => {
          const row = byId.get(t.id);
          if (!row) throw new PublicationInputError(`table ${t.id} does not exist`);
          const columns = t.columns?.length ? ` (${t.columns.map(id).join(', ')})` : '';
          // the row filter is SQL by design; the caller already holds replication.write
          const filter = t.row_filter ? ` WHERE (${t.row_filter})` : '';
          return `${id(row.schema)}.${id(row.name)}${columns}${filter}`;
        })
        .join(', ');
  }

  const { rows: existing } = await client.query(
    `select puballtables from pg_publication where pubname = $1`,
    [name],
  );
  if (existing.length === 0) {
    await client.query(`CREATE PUBLICATION ${id(name)} FOR ${target} WITH (${options})`);
    return 'created';
  }
  // Postgres cannot turn a table list into ALL TABLES or back
  if (existing[0].puballtables !== (body.type === 'all_tables')) {
    throw new PublicationInputError(
      'a publication cannot change between all tables and a table list; create a new one',
    );
  }
  await client.query('BEGIN');
  try {
    if (body.type !== 'all_tables') {
      await client.query(`ALTER PUBLICATION ${id(name)} SET ${target}`);
    }
    await client.query(`ALTER PUBLICATION ${id(name)} SET (${options})`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
  return 'updated';
}

/** What a pipeline needs from the source before it can start. */
export async function sourceReadiness(client: pg.Client, publication: string) {
  const { rows } = await client.query(
    `select current_setting('wal_level') as wal_level,
            current_setting('max_replication_slots')::int
              - (select count(*) from pg_replication_slots)::int as free_slots,
            (select count(*) from pg_publication where pubname = $1)::int as publication_count,
            (select count(*) from pg_publication_tables where pubname = $1)::int as table_count,
            (select count(*) from pg_publication_tables
              where pubname = $1 and schemaname = 'etl')::int as etl_table_count`,
    [publication],
  );
  return rows[0] as {
    wal_level: string;
    free_slots: number;
    publication_count: number;
    table_count: number;
    etl_table_count: number;
  };
}

export type TableStateRow = {
  table_id: number;
  schema: string | null;
  name: string | null;
  metadata: { type: string; reason?: string; solution?: string | null; retry_policy?: unknown };
};

/** Current per-table state of one pipeline; empty until the replicator has run once. */
export async function tableStates(client: pg.Client, pipelineId: string): Promise<TableStateRow[]> {
  const { rows: found } = await client.query(`select to_regclass('etl.replication_state') as t`);
  if (!found[0]?.t) return [];
  const { rows } = await client.query(
    `select rs.table_id::int as table_id, n.nspname as schema, c.relname as name, rs.metadata
       from etl.replication_state rs
       left join pg_class c on c.oid = rs.table_id
       left join pg_namespace n on n.oid = c.relnamespace
      where rs.pipeline_id_v2 = $1 and rs.is_current order by 2, 3`,
    [pipelineId],
  );
  return rows;
}

export type SlotLag = {
  slot_name: string;
  active: boolean;
  wal_status: string | null;
  restart_lsn_bytes: number | null;
  confirmed_flush_lsn_bytes: number | null;
  safe_wal_size_bytes: number | null;
  write_lag: number | null;
  flush_lag: number | null;
  reply_time_lag: number | null;
};

/** Lag of the pipeline's apply slot and of each table-sync slot (query from supabase/etl's lag.rs). */
export async function slotLags(client: pg.Client, pipelineId: string): Promise<SlotLag[]> {
  const { rows } = await client.query(
    `with source as materialized (
       select pg_current_wal_flush_lsn() as decoding_lsn, pg_current_wal_lsn() as write_lsn)
     select s.slot_name::text as slot_name, s.active, s.wal_status,
       case when s.wal_status in ('reserved','extended','unreserved') and s.restart_lsn is not null
            then greatest(pg_wal_lsn_diff(source.write_lsn, s.restart_lsn), 0)::bigint end
         as restart_lsn_bytes,
       case when s.wal_status in ('reserved','extended','unreserved')
                 and s.confirmed_flush_lsn is not null
            then greatest(pg_wal_lsn_diff(source.decoding_lsn, s.confirmed_flush_lsn), 0)::bigint end
         as confirmed_flush_lsn_bytes,
       s.safe_wal_size as safe_wal_size_bytes,
       round(extract(epoch from r.write_lag) * 1000)::bigint as write_lag,
       round(extract(epoch from r.flush_lag) * 1000)::bigint as flush_lag,
       round(extract(epoch from clock_timestamp() - r.reply_time) * 1000)::bigint as reply_time_lag
     from source
     join pg_replication_slots s on s.slot_type = 'logical' and s.database = current_database()
       and (s.slot_name = $1 or starts_with(s.slot_name::text, $2))
     left join pg_stat_replication r on s.active_pid = r.pid`,
    [`supabase_etl_apply_${pipelineId}`, `supabase_etl_table_sync_${pipelineId}_`],
  );
  return rows;
}
