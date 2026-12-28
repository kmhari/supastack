/**
 * Replication pipelines: one supabase/etl replicator container per pipeline.
 *
 * The api stores the pipeline and its destination and enqueues start / stop /
 * delete. This job turns the stored rows into a config directory and a compose
 * project of its own, `supastack-<ref>-etl-<id>`, joined to the project's
 * network so the replicator reaches Postgres as `db:5432`.
 *
 * It is a separate compose project because the project stack loads exactly one
 * stack file (INSTANCE_COMPOSE_FILE) and that file is a frozen copy of the
 * template.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { db, schema } from '@supastack/db';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import { composeDown, composeUp, type ComposeContext } from '@supastack/docker-control';
import {
  ETL_REPLICATOR_IMAGE,
  REPLICATION_PIPELINE_ID_RE,
  REPLICATION_PIPELINE_KEYS,
  REPLICATION_SECRET_FIELDS,
  logger,
  replicationContainerName,
  type ReplicationJobData,
} from '@supastack/shared';

const INSTANCES_DIR = process.env.INSTANCES_DIR ?? '/var/supastack/instances';
const REF_RE = /^[a-z]{20}$/;

type Json = Record<string, unknown>;

const dropNulls = (obj: Json): Json =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined));

/**
 * The files of one pipeline's compose project. Pure, so the shape the
 * replicator is given can be tested without docker.
 *
 * Secrets are environment variables in the compose file (written 0600, like
 * the project's own .env): the replicator reads any config key from
 * `APP_<A>__<B>`, and JSON escaping carries a multi-line key or a PEM intact
 * where an env file would not.
 */
export function renderReplicatorFiles(input: {
  ref: string;
  pipelineId: string;
  pipelineConfig: Json;
  /** `{ <type>: { ...settings without secrets } }` */
  destinationConfig: Json;
  /** `{ <type>: { ...secret fields } }` */
  destinationSecrets: Json;
  postgresPassword: string;
}): { compose: string; config: string } {
  const { ref, pipelineId, pipelineConfig } = input;
  const [type] = Object.keys(input.destinationConfig);
  if (!type || !REPLICATION_SECRET_FIELDS[type]) {
    throw new Error(`replication: unsupported destination type '${type}'`);
  }

  const config = {
    destination: { [type]: dropNulls(input.destinationConfig[type] as Json) },
    pipeline: {
      ...dropNulls(
        Object.fromEntries(REPLICATION_PIPELINE_KEYS.map((key) => [key, pipelineConfig[key]])),
      ),
      id: pipelineId,
      pg_connection: {
        host: 'db',
        port: 5432,
        name: 'postgres',
        // superuser: the replicator's own source migrations create an event trigger
        username: 'supabase_admin',
        tls: { enabled: false, trusted_root_certs: '' },
      },
    },
  };

  const secrets = dropNulls((input.destinationSecrets[type] as Json | undefined) ?? {});
  const environment: Record<string, string> = {
    APP_CONFIG_DIR: '/etc/etl',
    // `prod` logs to files inside the container; `dev` logs to stdout
    APP_ENVIRONMENT: 'dev',
    RUST_LOG: typeof pipelineConfig.log_level === 'string' ? pipelineConfig.log_level : 'info',
    APP_PIPELINE__PG_CONNECTION__PASSWORD: input.postgresPassword,
    ...Object.fromEntries(
      Object.entries(secrets).map(([key, value]) => [
        `APP_DESTINATION__${type.toUpperCase()}__${key.toUpperCase()}`,
        String(value),
      ]),
    ),
  };

  const compose = {
    services: {
      replicator: {
        image: ETL_REPLICATOR_IMAGE,
        container_name: replicationContainerName(ref, pipelineId),
        restart: 'unless-stopped',
        // the replicator drains for up to 30s on SIGTERM
        stop_grace_period: '45s',
        // compose expands `$` in values; `$$` is a literal dollar
        environment: Object.fromEntries(
          Object.entries(environment).map(([key, value]) => [
            key,
            value.replaceAll('$', () => '$$'),
          ]),
        ),
        volumes: ['./conf:/etc/etl:ro'],
        networks: ['project'],
      },
    },
    networks: { project: { external: true, name: `supastack-${ref}_default` } },
  };

  // JSON is valid YAML, and the replicator loads base.json as readily as base.yaml.
  return { compose: JSON.stringify(compose, null, 2), config: JSON.stringify(config, null, 2) };
}

function pipelineContext(ref: string, pipelineId: string): ComposeContext {
  if (!REF_RE.test(ref) || !REPLICATION_PIPELINE_ID_RE.test(pipelineId)) {
    throw new Error('replication: malformed ref or pipeline id');
  }
  return {
    projectName: `supastack-${ref}-etl-${pipelineId}`,
    dir: path.join(INSTANCES_DIR, ref, 'replication', pipelineId),
  };
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

async function down(ctx: ComposeContext): Promise<void> {
  if (await exists(path.join(ctx.dir, 'docker-compose.yml'))) await composeDown(ctx);
}

/** Stop every pipeline of a project. Called before the project stack is removed: its network cannot go while a replicator is attached. */
export async function stopAllReplication(ref: string): Promise<void> {
  const root = path.join(INSTANCES_DIR, ref, 'replication');
  for (const id of await fs.readdir(root).catch(() => [] as string[])) {
    if (REPLICATION_PIPELINE_ID_RE.test(id)) await down(pipelineContext(ref, id));
  }
}

async function loadInstanceSecrets(ref: string) {
  const [inst] = await db()
    .select({
      encryptedSecrets: schema.supabaseInstances.encryptedSecrets,
      portDbDirect: schema.supabaseInstances.portDbDirect,
      portPostgres: schema.supabaseInstances.portPostgres,
    })
    .from(schema.supabaseInstances)
    .where(eq(schema.supabaseInstances.ref, ref))
    .limit(1);
  if (!inst) return null;
  const { postgresPassword } = decryptJson(inst.encryptedSecrets, loadMasterKey()) as {
    postgresPassword: string;
  };
  return { postgresPassword, port: inst.portDbDirect ?? inst.portPostgres };
}

async function start(ref: string, pipelineId: string, ctx: ComposeContext): Promise<void> {
  const [pipeline] = await db()
    .select()
    .from(schema.replicationPipelines)
    .where(eq(schema.replicationPipelines.id, pipelineId))
    .limit(1);
  // deleted, or stopped again, while the job waited
  if (!pipeline || pipeline.instanceRef !== ref || pipeline.desiredState !== 'started') return;
  const [destination] = await db()
    .select()
    .from(schema.replicationDestinations)
    .where(eq(schema.replicationDestinations.id, pipeline.destinationId))
    .limit(1);
  const instance = await loadInstanceSecrets(ref);
  if (!destination || !instance) return;

  const files = renderReplicatorFiles({
    ref,
    pipelineId,
    pipelineConfig: pipeline.config as Json,
    destinationConfig: destination.config as Json,
    destinationSecrets: destination.encryptedSecrets
      ? decryptJson<Json>(destination.encryptedSecrets, loadMasterKey())
      : {},
    postgresPassword: instance.postgresPassword,
  });

  // a config change only reaches the replicator through a new container
  await down(ctx);
  await fs.mkdir(path.join(ctx.dir, 'conf'), { recursive: true });
  await fs.writeFile(path.join(ctx.dir, 'conf', 'base.json'), files.config, { mode: 0o644 });
  await fs.writeFile(path.join(ctx.dir, 'conf', 'dev.json'), '{}', { mode: 0o644 });
  const composeFile = path.join(ctx.dir, 'docker-compose.yml');
  await fs.writeFile(composeFile, files.compose, { mode: 0o600 });
  await fs.chmod(composeFile, 0o600);
  await composeUp(ctx);
}

async function withSourceDb<T>(
  ref: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T | void> {
  const instance = await loadInstanceSecrets(ref);
  if (!instance) return;
  const client = new pg.Client({
    host: 'host.docker.internal',
    port: instance.port,
    user: 'supabase_admin',
    password: instance.postgresPassword,
    database: 'postgres',
    ssl: false,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Put tables back to `init` so the replicator copies them again (what upstream's etl-api did). */
async function resetTables(ref: string, pipelineId: string, tableIds: number[]): Promise<void> {
  await withSourceDb(ref, async (client) => {
    await client.query('BEGIN');
    try {
      for (const tableId of tableIds) {
        await client.query(
          `delete from etl.replication_state where pipeline_id_v2 = $1 and table_id = $2`,
          [pipelineId, tableId],
        );
        await client.query(
          `insert into etl.replication_state (pipeline_id_v2, table_id, state, metadata, prev, is_current)
           values ($1, $2, 'init', '{"type":"init"}', null, true)`,
          [pipelineId, tableId],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
}

/** Drop what the replicator leaves in the project's Postgres: it never drops its own slots. */
async function dropSourceState(ref: string, pipelineId: string): Promise<void> {
  await withSourceDb(ref, async (client) => {
    await client.query(
      `select pg_drop_replication_slot(slot_name) from pg_replication_slots
        where not active and (slot_name = $1 or starts_with(slot_name::text, $2))`,
      [`supabase_etl_apply_${pipelineId}`, `supabase_etl_table_sync_${pipelineId}_`],
    );
    const { rows } = await client.query(`select 1 from pg_namespace where nspname = 'etl'`);
    if (rows.length === 0) return;
    for (const table of [
      'replication_state',
      'replication_progress',
      'destination_tables_metadata',
      'table_schemas',
    ]) {
      await client.query(`delete from etl.${table} where pipeline_id_v2 = $1`, [pipelineId]);
    }
  });
}

export async function handleReplication(data: ReplicationJobData): Promise<void> {
  const { ref, pipelineId, action } = data;
  const log = logger.child({ job: 'replication', ref, pipelineId, action });
  const ctx = pipelineContext(ref, pipelineId);

  if (action === 'start') {
    try {
      await start(ref, pipelineId, ctx);
      await setLastError(pipelineId, null);
    } catch (err) {
      // surfaced by the api as the pipeline's `failed` status
      await setLastError(pipelineId, err instanceof Error ? err.message : String(err));
      throw err;
    }
  } else if (action === 'rollback') {
    // the replicator must be down while its state rows are reset
    await down(ctx);
    await resetTables(ref, pipelineId, data.tableIds ?? []);
    await start(ref, pipelineId, ctx);
  } else {
    await down(ctx);
    if (action === 'delete') {
      await dropSourceState(ref, pipelineId).catch((err) =>
        log.warn({ err }, 'could not drop slots and state in the project database'),
      );
      await fs.rm(ctx.dir, { recursive: true, force: true });
    }
  }
  log.info('done');
}

async function setLastError(pipelineId: string, lastError: string | null): Promise<void> {
  await db()
    .update(schema.replicationPipelines)
    .set({ lastError, updatedAt: new Date() })
    .where(eq(schema.replicationPipelines.id, pipelineId));
}
