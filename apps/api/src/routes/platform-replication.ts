/**
 * Replication pipelines — what Studio's Database > Pipelines screens call.
 *
 * Upstream runs these routes on a closed control service in front of
 * Kubernetes. Here the api stores sources, destinations and pipelines, reads
 * tables, publications and replication state straight from the project's
 * Postgres, and asks the worker to run one supabase/etl replicator container
 * per pipeline. Shapes follow packages/api-types/types/platform.d.ts.
 *
 * Every route is scoped to the project's organization: read routes need
 * `replication.read`, anything that changes state needs `replication.write`.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { containerState } from '@supastack/docker-control';
import {
  ETL_REPLICATOR_IMAGE,
  REPLICATION_PIPELINE_ID_RE,
  errors,
  replicationContainerName,
  replicationSlotsNeeded,
  type Action,
} from '@supastack/shared';
import {
  InstanceNotRunningError,
  PerInstancePgConnectError,
  withPerInstancePg,
} from '../services/per-instance-pg.js';
import * as source from '../services/replication-source.js';
import * as store from '../services/replication-store.js';

/** Self-hosted has one place pipelines run: this host. */
const CLUSTER_ID = 'default';
const VERSION = { id: 1, name: ETL_REPLICATOR_IMAGE.split(':')[1]!.slice(0, 12) };

type Ref = { Params: { ref: string } };
type RefId = { Params: { ref: string; id: string } };
type RefSource = { Params: { ref: string; source_id: string } };
type RefPublication = { Params: { ref: string; source_id: string; name: string } };
type RefPair = { Params: { ref: string; did: string; pid: string } };

type ContainerState = Awaited<ReturnType<typeof containerState>>;

/** A pipeline's run state, from what the user asked for and what the container is doing. */
export function pipelineStatus(
  pipeline: { id: string; desiredState: string; lastError: string | null },
  container: ContainerState,
) {
  const body = (name: string, diagnostic?: { code: string; message: string }) => ({
    pipeline_id: pipeline.id,
    status: { name },
    ...(diagnostic ? { diagnostic } : {}),
  });
  if (pipeline.desiredState !== 'started') return body(container ? 'stopping' : 'stopped');
  if (!container) {
    // the worker records why it could not start the container
    return pipeline.lastError
      ? body('failed', { code: 'startup_failed', message: pipeline.lastError })
      : body('starting');
  }
  if (container.status === 'running') return body('started');
  if (container.status === 'created') return body('starting');
  if (container.oomKilled) {
    return body('failed', { code: 'out_of_memory', message: 'the replicator ran out of memory' });
  }
  return container.status === 'restarting'
    ? body('failed', {
        code: 'crash_loop',
        message: `the replicator keeps exiting (${container.restartCount} restarts)`,
      })
    : body('failed', {
        code: 'process_exited',
        message: `the replicator exited with code ${container.exitCode}`,
      });
}

/** The replicator's stored table state, in the names Studio shows. */
export function tableState(metadata: source.TableStateRow['metadata']) {
  switch (metadata.type) {
    case 'init':
      return { name: 'queued' };
    case 'data_sync':
      return { name: 'copying_table' };
    case 'finished_copy':
      return { name: 'copied_table' };
    case 'errored': {
      // the store calls the discriminator `type`; Studio reads `policy`
      const { type, ...rest } = (metadata.retry_policy ?? { type: 'no_retry' }) as {
        type: string;
      };
      return {
        name: 'error',
        reason: metadata.reason ?? 'unknown error',
        solution: metadata.solution ?? null,
        retry_policy: { policy: type, ...rest },
      };
    }
    default:
      // sync_wait, catchup, sync_done, ready
      return { name: 'following_wal' };
  }
}

const destinationBody = (d: store.Destination) => ({
  tenant_id: d.instanceRef,
  id: d.id,
  name: d.name,
  config: d.config,
});

const pipelineBody = (p: store.Pipeline, destinationName: string, sourceId: number) => ({
  cluster_id: CLUSTER_ID,
  id: p.id,
  tenant_id: p.instanceRef,
  source_id: sourceId,
  source_name: p.instanceRef,
  destination_id: p.destinationId,
  destination_name: destinationName,
  replicator_id: 1,
  config: p.config,
  lifecycle_state: 'ready',
});

const pipelineConfigSchema = z
  .object({
    publication_name: z.string().min(1),
    max_table_sync_workers: z.number().int().min(1).max(64).nullish(),
  })
  .passthrough();

const destinationPipelineSchema = z.object({
  destination_name: z.string().min(1).max(200),
  destination_config: z.unknown(),
  source_id: z.number(),
  pipeline_config: pipelineConfigSchema,
});

const publicationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('all_tables'),
    operations: z.array(z.enum(source.PUBLICATION_OPERATIONS)).min(1),
    publish_via_partition_root: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('tables_in_schema'),
    schemas: z.array(z.string().min(1)),
    operations: z.array(z.enum(source.PUBLICATION_OPERATIONS)).min(1),
    publish_via_partition_root: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('tables'),
    tables: z.array(
      z.object({
        id: z.number().int(),
        columns: z.array(z.string()).nullish(),
        row_filter: z.string().nullish(),
      }),
    ),
    operations: z.array(z.enum(source.PUBLICATION_OPERATIONS)).min(1),
    publish_via_partition_root: z.boolean().optional(),
  }),
]);

const rollbackSchema = z.object({
  target: z.discriminatedUnion('type', [
    z.object({ type: z.literal('single_table'), table_id: z.number().int() }),
    z.object({ type: z.literal('all_errored_tables') }),
    z.object({ type: z.literal('all_tables') }),
  ]),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw errors.invalidInput('invalid request body', result.error.issues);
  return result.data;
}

/** Run against the project's Postgres as the role the replicator uses. */
async function withSource<T>(ref: string, fn: Parameters<typeof withPerInstancePg<T>>[1]) {
  try {
    return await withPerInstancePg(ref, fn, { user: 'supabase_admin' });
  } catch (err) {
    if (err instanceof InstanceNotRunningError || err instanceof PerInstancePgConnectError) {
      throw errors.conflict('the project database is not running');
    }
    throw err;
  }
}

export const platformReplicationRoutes: FastifyPluginAsync = async (app) => {
  /** Resolve the project, then authorize in ITS organization; returns the caller. */
  async function authorize(req: FastifyRequest<Ref>, action: Action) {
    const user = app.requireAuth(req);
    const orgId = await store.instanceOrg(req.params.ref);
    if (!orgId) throw errors.notFound('project not found');
    await app.authorizeOrg(req, action, orgId);
    return user;
  }

  async function loadPipeline(ref: string, id: string) {
    const pipeline = REPLICATION_PIPELINE_ID_RE.test(id) ? await store.getPipeline(ref, id) : null;
    if (!pipeline) throw errors.notFound('pipeline not found');
    return pipeline;
  }

  async function requireSource(ref: string, sourceId: number | string) {
    const row = await store.getSource(ref);
    if (!row || row.id !== Number(sourceId)) throw errors.notFound('replication is not enabled');
    return row;
  }

  // ── Where pipelines run, and whether the project has replication on ───────

  app.get('/platform/replication/regions', async (req, reply) => {
    app.requireAuth(req);
    return reply.send({
      default_cluster_id: CLUSTER_ID,
      regions: [
        // `local` is the region every project reports
        {
          cluster_id: CLUSTER_ID,
          region_code: 'local',
          region_name: 'Self-hosted',
          accepts_new_pipelines: true,
        },
      ],
    });
  });

  app.get<Ref>('/platform/replication/:ref/sources', async (req, reply) => {
    await authorize(req, 'replication.read');
    const row = await store.getSource(req.params.ref);
    return reply.send({
      sources: row
        ? [
            {
              tenant_id: req.params.ref,
              id: row.id,
              // Studio reads "enabled" as a source named after the project
              name: req.params.ref,
              config: { host: 'db', port: 5432, name: 'postgres', username: 'supabase_admin' },
            },
          ]
        : [],
    });
  });

  app.post<Ref>('/platform/replication/:ref/tenants-sources', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    const row = await store.enableSource(req.params.ref);
    await store.audit(user.id, 'replication.enable', req.params.ref, {});
    return reply.status(201).send({ tenant_id: req.params.ref, source_id: row.id });
  });

  app.delete<Ref>('/platform/replication/:ref/tenants', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    if ((await store.listPipelines(req.params.ref)).length > 0) {
      throw errors.conflict('delete the pipelines first');
    }
    await store.disableSource(req.params.ref);
    await store.audit(user.id, 'replication.disable', req.params.ref, {});
    return reply.status(200).send();
  });

  // ── Tables and publications of the project database ───────────────────────

  app.get<RefSource>(
    '/platform/replication/v2/:ref/sources/:source_id/tables',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      await requireSource(req.params.ref, req.params.source_id);
      return reply.send({ tables: await withSource(req.params.ref, source.listTables) });
    },
  );

  app.get<{ Params: { ref: string; source_id: string; table_id: string } }>(
    '/platform/replication/v2/:ref/sources/:source_id/tables/:table_id/columns',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      await requireSource(req.params.ref, req.params.source_id);
      const tableId = Number(req.params.table_id);
      if (!Number.isInteger(tableId)) throw errors.invalidInput('table_id must be a number');
      return reply.send({
        columns: await withSource(req.params.ref, (client) => source.listColumns(client, tableId)),
      });
    },
  );

  app.get<RefSource>(
    '/platform/replication/v2/:ref/sources/:source_id/publications',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      await requireSource(req.params.ref, req.params.source_id);
      return reply.send({
        publications: await withSource(req.params.ref, source.listPublications),
      });
    },
  );

  app.get<RefPublication>(
    '/platform/replication/v2/:ref/sources/:source_id/publications/:name',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      await requireSource(req.params.ref, req.params.source_id);
      const publication = await withSource(req.params.ref, (client) =>
        source.getPublication(client, req.params.name),
      );
      if (!publication) throw errors.notFound('publication not found');
      return reply.send(publication);
    },
  );

  app.put<RefPublication>(
    '/platform/replication/v2/:ref/sources/:source_id/publications/:name',
    async (req, reply) => {
      const user = await authorize(req, 'replication.write');
      await requireSource(req.params.ref, req.params.source_id);
      const body = parse(publicationSchema, req.body);
      const { name, ref } = req.params;
      try {
        const { outcome, publication } = await withSource(ref, async (client) => ({
          outcome: await source.putPublication(client, name, body),
          publication: await source.getPublication(client, name),
        }));
        await store.audit(user.id, 'replication.publication.write', ref, { name, outcome });
        return reply.status(outcome === 'created' ? 201 : 200).send(publication);
      } catch (err) {
        if (err instanceof source.PublicationInputError) throw errors.invalidInput(err.message);
        // a bad row filter or column name is the caller's input, not a server fault
        if ((err as { code?: string }).code?.match(/^(42|22)/)) {
          throw errors.invalidInput((err as Error).message);
        }
        throw err;
      }
    },
  );

  // Self-hosted pipelines cost nothing; the zeros keep Studio's cost dialog honest.
  app.get<RefPublication>(
    '/platform/replication/:ref/sources/:source_id/publications/:name/cost-estimate',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      return reply.send({
        currency: 'usd',
        pipeline: { hourly_cost: 0, monthly_cost: 0 },
        table_copy: { rate_per_gb: 0, total_bytes: 0, total_cost: 0, tables: [] },
        streaming: { rate_per_gb: 0 },
      });
    },
  );

  // ── Destinations and pipelines ────────────────────────────────────────────

  app.get<Ref>('/platform/replication/:ref/destinations', async (req, reply) => {
    await authorize(req, 'replication.read');
    const rows = await store.listDestinations(req.params.ref);
    return reply.send({ destinations: rows.map(destinationBody) });
  });

  app.get<RefId>('/platform/replication/:ref/destinations/:id', async (req, reply) => {
    await authorize(req, 'replication.read');
    const row = await store.getDestination(req.params.ref, Number(req.params.id));
    if (!row) throw errors.notFound('destination not found');
    return reply.send(destinationBody(row));
  });

  app.get<Ref>('/platform/replication/:ref/pipelines', async (req, reply) => {
    await authorize(req, 'replication.read');
    const { ref } = req.params;
    const [pipelines, destinations, src] = await Promise.all([
      store.listPipelines(ref),
      store.listDestinations(ref),
      store.getSource(ref),
    ]);
    const names = new Map(destinations.map((d) => [d.id, d.name]));
    return reply.send({
      pipelines: pipelines.map((p) =>
        pipelineBody(p, names.get(p.destinationId) ?? '', src?.id ?? 0),
      ),
    });
  });

  app.get<RefId>('/platform/replication/:ref/pipelines/:id', async (req, reply) => {
    await authorize(req, 'replication.read');
    const { ref, id } = req.params;
    const pipeline = await loadPipeline(ref, id);
    const [destination, src] = await Promise.all([
      store.getDestination(ref, pipeline.destinationId),
      store.getSource(ref),
    ]);
    return reply.send(pipelineBody(pipeline, destination?.name ?? '', src?.id ?? 0));
  });

  // Both validate calls must answer 2xx: Studio stops the form on any HTTP error.
  app.post<Ref>('/platform/replication/:ref/destinations/validate', async (req, reply) => {
    await authorize(req, 'replication.write');
    const config = (req.body as { config?: unknown } | null)?.config;
    // shortcut: shape only. The api cannot reach a destination on the project's
    // network, so a wrong host or password shows up as the pipeline's failed status.
    const failures = store.splitDestinationConfig(config)
      ? []
      : [
          {
            name: 'Unsupported Destination',
            reason: 'The destination must be one of BigQuery, ClickHouse, Snowflake or DuckLake.',
            failure_type: 'critical',
          },
        ];
    return reply.status(201).send({ validation_failures: failures });
  });

  app.post<Ref>('/platform/replication/:ref/pipelines/validate', async (req, reply) => {
    await authorize(req, 'replication.write');
    const { config } = parse(z.object({ config: pipelineConfigSchema }), req.body);
    const state = await withSource(req.params.ref, (client) =>
      source.sourceReadiness(client, config.publication_name),
    );
    const needed = replicationSlotsNeeded(config);
    const failures: { name: string; reason: string; failure_type: 'critical' | 'warning' }[] = [];
    const critical = (name: string, reason: string) =>
      failures.push({ name, reason, failure_type: 'critical' });
    if (state.wal_level !== 'logical') {
      critical('Invalid WAL Level', `wal_level is '${state.wal_level}'; it must be 'logical'.`);
    }
    if (state.publication_count === 0) {
      critical('Publication Not Found', `Publication '${config.publication_name}' does not exist.`);
    } else if (state.table_count === 0) {
      critical('Publication Empty', 'The publication has no tables.');
    } else if (state.etl_table_count > 0) {
      critical(
        'Publication Includes Pipeline Metadata Tables',
        "The publication covers the 'etl' schema, where the pipeline keeps its own state.",
      );
    }
    if (state.free_slots < needed) {
      // a warning, not a block: when editing, this pipeline's own slots count as used
      failures.push({
        name: 'Replication Slots',
        reason:
          `This pipeline can use ${needed} replication slots and the database has ` +
          `${state.free_slots} free. Lower "max table sync workers" to ` +
          `${Math.max(state.free_slots - 1, 1)}, or raise max_replication_slots.`,
        failure_type: 'warning',
      });
    }
    return reply.status(201).send({ validation_failures: failures });
  });

  app.post<Ref>('/platform/replication/:ref/destinations-pipelines', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    const { ref } = req.params;
    const body = parse(destinationPipelineSchema, req.body);
    await requireSource(ref, body.source_id);
    const destination = store.splitDestinationConfig(body.destination_config);
    if (!destination) throw errors.invalidInput('unsupported destination_config');
    const created = await store.createDestinationPipeline({
      ref,
      name: body.destination_name,
      destination,
      pipelineConfig: body.pipeline_config,
    });
    await store.audit(user.id, 'replication.pipeline.create', ref, {
      pipeline_id: created.pipelineId,
      destination: destination.type,
    });
    return reply
      .status(201)
      .send({ destination_id: created.destinationId, pipeline_id: created.pipelineId });
  });

  app.post<RefPair>(
    '/platform/replication/:ref/destinations-pipelines/:did/:pid',
    async (req, reply) => {
      const user = await authorize(req, 'replication.write');
      const { ref, did, pid } = req.params;
      const body = parse(destinationPipelineSchema, req.body);
      const pipeline = await loadPipeline(ref, pid);
      const destination = await store.getDestination(ref, Number(did));
      if (!destination || pipeline.destinationId !== destination.id) {
        throw errors.notFound('destination not found');
      }
      const next = store.splitDestinationConfig(body.destination_config);
      if (!next) throw errors.invalidInput('unsupported destination_config');
      await store.updateDestinationPipeline({
        destination,
        pipelineId: pipeline.id,
        name: body.destination_name,
        next,
        pipelineConfig: body.pipeline_config,
      });
      // a running replicator only sees the change in a new container
      if (pipeline.desiredState === 'started') {
        await store.enqueueReplication({ ref, pipelineId: pipeline.id, action: 'start' });
      }
      await store.audit(user.id, 'replication.pipeline.update', ref, { pipeline_id: pipeline.id });
      return reply.status(200).send();
    },
  );

  app.delete<RefPair>(
    '/platform/replication/:ref/destinations-pipelines/:did/:pid',
    async (req, reply) => {
      const user = await authorize(req, 'replication.write');
      const { ref, pid } = req.params;
      const pipeline = await loadPipeline(ref, pid);
      if (pipeline.destinationId !== Number(req.params.did)) {
        throw errors.notFound('destination not found');
      }
      const { destinationDeleted } = await store.deletePipeline(pipeline);
      // the worker removes the container, the replication slots and the state rows
      await store.enqueueReplication({ ref, pipelineId: pipeline.id, action: 'delete' });
      await store.audit(user.id, 'replication.pipeline.delete', ref, { pipeline_id: pipeline.id });
      return reply.send({
        destination_id: pipeline.destinationId,
        pipeline_id: pipeline.id,
        destination_deleted: destinationDeleted,
      });
    },
  );

  // ── Run control ───────────────────────────────────────────────────────────

  app.post<RefId>('/platform/replication/:ref/pipelines/:id/start', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    const { ref } = req.params;
    const pipeline = await loadPipeline(ref, req.params.id);
    await store.setDesiredState(pipeline.id, 'started');
    await store.enqueueReplication({ ref, pipelineId: pipeline.id, action: 'start' });
    await store.audit(user.id, 'replication.pipeline.start', ref, { pipeline_id: pipeline.id });
    return reply.status(200).send();
  });

  app.post<RefId>('/platform/replication/:ref/pipelines/:id/stop', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    const { ref } = req.params;
    const pipeline = await loadPipeline(ref, req.params.id);
    await store.setDesiredState(pipeline.id, 'stopped');
    await store.enqueueReplication({ ref, pipelineId: pipeline.id, action: 'stop' });
    await store.audit(user.id, 'replication.pipeline.stop', ref, { pipeline_id: pipeline.id });
    return reply.status(202).send();
  });

  app.post<RefId>('/platform/replication/:ref/pipelines/:id/restart', async (req, reply) => {
    const user = await authorize(req, 'replication.write');
    const { ref } = req.params;
    const pipeline = await loadPipeline(ref, req.params.id);
    if (pipeline.desiredState !== 'started') throw errors.conflict('the pipeline is stopped');
    await store.setDesiredState(pipeline.id, 'started');
    await store.enqueueReplication({ ref, pipelineId: pipeline.id, action: 'start' });
    await store.audit(user.id, 'replication.pipeline.restart', ref, { pipeline_id: pipeline.id });
    return reply.status(202).send();
  });

  app.get<RefId>('/platform/replication/:ref/pipelines/:id/status', async (req, reply) => {
    await authorize(req, 'replication.read');
    const { ref } = req.params;
    const pipeline = await loadPipeline(ref, req.params.id);
    const container = await containerState(replicationContainerName(ref, pipeline.id));
    return reply.send(pipelineStatus(pipeline, container));
  });

  app.get<RefId>(
    '/platform/replication/:ref/pipelines/:id/replication-status',
    async (req, reply) => {
      await authorize(req, 'replication.read');
      const { ref } = req.params;
      const pipeline = await loadPipeline(ref, req.params.id);
      const { states, lags } = await withSource(ref, async (client) => ({
        states: await source.tableStates(client, pipeline.id),
        lags: await source.slotLags(client, pipeline.id),
      }));
      const lagBody = ({ slot_name: _slot, ...lag }: source.SlotLag) => lag;
      const applySlot = `supabase_etl_apply_${pipeline.id}`;
      const apply = lags.find((l) => l.slot_name === applySlot);
      // a table-sync slot is named ..._<pipeline>_<table oid>
      const byTable = new Map(
        lags
          .filter((l) => l.slot_name !== applySlot)
          .map((l) => [Number(l.slot_name.slice(l.slot_name.lastIndexOf('_') + 1)), l]),
      );
      return reply.send({
        pipeline_id: pipeline.id,
        apply_lag: apply ? lagBody(apply) : null,
        table_statuses: states.map((row) => {
          const name = row.name ?? String(row.table_id);
          const lag = byTable.get(row.table_id);
          return {
            id: row.table_id,
            schema: row.schema ?? '',
            name,
            table_id: row.table_id,
            table_name: name,
            state: tableState(row.metadata),
            table_sync_lag: lag ? lagBody(lag) : null,
          };
        }),
      });
    },
  );

  // One pinned replicator image: there is never a newer version to offer.
  app.get<RefId>('/platform/replication/:ref/pipelines/:id/version', async (req, reply) => {
    await authorize(req, 'replication.read');
    const pipeline = await loadPipeline(req.params.ref, req.params.id);
    return reply.send({ pipeline_id: pipeline.id, version: VERSION, new_version: null });
  });

  app.post<RefId>('/platform/replication/:ref/pipelines/:id/version', async (req, reply) => {
    await authorize(req, 'replication.write');
    await loadPipeline(req.params.ref, req.params.id);
    return reply.status(200).send();
  });

  app.post<RefId>(
    '/platform/replication/:ref/pipelines/:id/rollback-tables',
    async (req, reply) => {
      const user = await authorize(req, 'replication.write');
      const { ref } = req.params;
      const pipeline = await loadPipeline(ref, req.params.id);
      const { target } = parse(rollbackSchema, req.body);
      const states = await withSource(ref, (client) => source.tableStates(client, pipeline.id));
      const tableIds = states
        .filter(
          (row) =>
            target.type === 'all_tables' ||
            (target.type === 'all_errored_tables' && row.metadata.type === 'errored') ||
            (target.type === 'single_table' && row.table_id === target.table_id),
        )
        .map((row) => row.table_id);
      if (tableIds.length === 0) throw errors.invalidInput('No tables matched the rollback target');
      // the worker stops the replicator, resets the rows, then starts it again if it was running
      await store.enqueueReplication({
        ref,
        pipelineId: pipeline.id,
        action: 'rollback',
        tableIds,
      });
      await store.audit(user.id, 'replication.pipeline.rollback', ref, {
        pipeline_id: pipeline.id,
        tables: tableIds.length,
      });
      return reply.send({
        pipeline_id: pipeline.id,
        tables: tableIds.map((table_id) => ({ table_id, new_state: { name: 'queued' } })),
      });
    },
  );
};
