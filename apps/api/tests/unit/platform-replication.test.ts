import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { errors } from '@supastack/shared';

const h = vi.hoisted(() => ({
  store: {
    instanceOrg: vi.fn(),
    getSource: vi.fn(),
    enableSource: vi.fn(),
    disableSource: vi.fn(),
    listDestinations: vi.fn(),
    listPipelines: vi.fn(),
    getPipeline: vi.fn(),
    getDestination: vi.fn(),
    createDestinationPipeline: vi.fn(),
    updateDestinationPipeline: vi.fn(),
    setDesiredState: vi.fn(),
    deletePipeline: vi.fn(),
    enqueueReplication: vi.fn(),
    audit: vi.fn(),
  },
  source: {
    listTables: vi.fn(),
    listColumns: vi.fn(),
    listPublications: vi.fn(),
    getPublication: vi.fn(),
    putPublication: vi.fn(),
    sourceReadiness: vi.fn(),
    tableStates: vi.fn(),
    slotLags: vi.fn(),
  },
  containerState: vi.fn(),
  pgError: null as Error | null,
}));

vi.mock('../../src/services/replication-store.js', async (original) => ({
  ...h.store,
  // the real splitter: it is pure and decides what gets encrypted
  splitDestinationConfig: (
    await original<typeof import('../../src/services/replication-store.js')>()
  ).splitDestinationConfig,
}));
vi.mock('../../src/services/replication-source.js', () => ({
  ...h.source,
  PUBLICATION_OPERATIONS: ['insert', 'update', 'delete', 'truncate'],
  PublicationInputError: class PublicationInputError extends Error {},
}));
vi.mock('../../src/services/per-instance-pg.js', () => {
  class InstanceNotRunningError extends Error {}
  class PerInstancePgConnectError extends Error {}
  return {
    InstanceNotRunningError,
    PerInstancePgConnectError,
    withPerInstancePg: async (_ref: string, fn: (client: unknown) => unknown) => {
      if (h.pgError) throw new InstanceNotRunningError('paused');
      return fn({});
    },
  };
});
vi.mock('@supastack/docker-control', () => ({ containerState: h.containerState }));
vi.mock('@supastack/db', () => ({ db: () => ({}), schema: {} }));
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  encryptJson: () => Buffer.alloc(0),
  loadMasterKey: () => Buffer.alloc(32),
}));

import {
  pipelineStatus,
  platformReplicationRoutes,
  tableState,
} from '../../src/routes/platform-replication.js';
import { splitDestinationConfig } from '../../src/services/replication-store.js';

const REF = 'abcdefghijklmnopqrst';
const PID = 'a1b2c3d4e5f6';
const BASE = `/platform/replication/${REF}`;
const pipeline = {
  id: PID,
  instanceRef: REF,
  destinationId: 7,
  config: { publication_name: 'orders_pub' },
  desiredState: 'started',
  lastError: null,
};
const destination = {
  id: 7,
  instanceRef: REF,
  name: 'warehouse',
  config: { clickhouse: { url: 'http://ch:8123', user: 'etl', database: 'dw' } },
  encryptedSecrets: null,
};
const createBody = {
  destination_name: 'warehouse',
  destination_config: {
    clickhouse: { url: 'http://ch:8123', user: 'etl', database: 'dw', password: 'hunter2' },
  },
  source_id: 3,
  pipeline_config: { publication_name: 'orders_pub', max_table_sync_workers: 2 },
};

let auth: 'member' | 'anonymous' | 'outsider' | 'read_only';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate('requireAuth', () => {
    if (auth === 'anonymous') throw errors.unauthenticated();
    return { id: 'user-1', email: 'user@example.test', role: 'owner' as const };
  });
  app.decorate('authorizeOrg', async (_req, action) => {
    if (auth === 'outsider') throw errors.forbidden('not a member');
    if (auth === 'read_only' && action === 'replication.write') throw errors.forbidden('read only');
    return 'owner' as const;
  });
  await app.register(platformReplicationRoutes as never);
  return app;
}

let app: FastifyInstance;
beforeEach(async () => {
  vi.clearAllMocks();
  auth = 'member';
  h.pgError = null;
  h.store.instanceOrg.mockResolvedValue('org-1');
  h.store.getSource.mockResolvedValue({ id: 3, instanceRef: REF });
  h.store.getPipeline.mockResolvedValue(pipeline);
  h.store.getDestination.mockResolvedValue(destination);
  h.store.listPipelines.mockResolvedValue([pipeline]);
  h.store.listDestinations.mockResolvedValue([destination]);
  app = await buildApp();
});

describe('enabling replication', () => {
  it('happy: no source row reads as not enabled; enabling returns the source id', async () => {
    h.store.getSource.mockResolvedValueOnce(null);
    expect((await app.inject({ url: `${BASE}/sources` })).json()).toEqual({ sources: [] });

    h.store.enableSource.mockResolvedValue({ id: 3 });
    const res = await app.inject({ method: 'POST', url: `${BASE}/tenants-sources` });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ tenant_id: REF, source_id: 3 });

    // Studio decides "enabled" by a source named after the project
    const { sources } = (await app.inject({ url: `${BASE}/sources` })).json();
    expect(sources[0]).toMatchObject({ id: 3, name: REF, tenant_id: REF });
  });

  it('happy: regions name one cluster that accepts pipelines in the project region', async () => {
    const body = (await app.inject({ url: '/platform/replication/regions' })).json();
    expect(body.regions).toEqual([
      expect.objectContaining({
        cluster_id: body.default_cluster_id,
        region_code: 'local',
        accepts_new_pipelines: true,
      }),
    ]);
  });

  it('sad: disabling with pipelines left is a 409', async () => {
    const res = await app.inject({ method: 'DELETE', url: `${BASE}/tenants` });
    expect(res.statusCode).toBe(409);
    expect(h.store.disableSource).not.toHaveBeenCalled();
  });
});

describe('tenant boundary', () => {
  const calls = [
    ['GET', `${BASE}/sources`],
    ['GET', `${BASE}/pipelines`],
    ['GET', `${BASE}/pipelines/${PID}/status`],
    ['POST', `${BASE}/pipelines/${PID}/start`],
    ['POST', `${BASE}/destinations-pipelines`],
    ['GET', `/platform/replication/v2/${REF}/sources/3/tables`],
  ] as const;

  it.each(calls)('sad: %s %s needs a session', async (method, url) => {
    auth = 'anonymous';
    expect((await app.inject({ method, url })).statusCode).toBe(401);
  });

  it.each(calls)('sad: %s %s refuses a member of another organization', async (method, url) => {
    auth = 'outsider';
    expect((await app.inject({ method, url, payload: createBody })).statusCode).toBe(403);
    expect(h.store.enqueueReplication).not.toHaveBeenCalled();
    expect(h.store.createDestinationPipeline).not.toHaveBeenCalled();
  });

  it('sad: a read-only member can look but not start', async () => {
    auth = 'read_only';
    h.containerState.mockResolvedValue(null);
    expect((await app.inject({ url: `${BASE}/pipelines/${PID}/status` })).statusCode).toBe(200);
    const res = await app.inject({ method: 'POST', url: `${BASE}/pipelines/${PID}/start` });
    expect(res.statusCode).toBe(403);
  });

  it('sad: an unknown project and a pipeline of another project are 404', async () => {
    h.store.getPipeline.mockResolvedValueOnce(null);
    expect((await app.inject({ url: `${BASE}/pipelines/${PID}` })).statusCode).toBe(404);
    // never reaches the store with an id that is not a pipeline id
    expect((await app.inject({ url: `${BASE}/pipelines/..%2F..%2Fetc` })).statusCode).toBe(404);
    expect(h.store.getPipeline).toHaveBeenCalledTimes(1);

    h.store.instanceOrg.mockResolvedValueOnce(null);
    expect((await app.inject({ url: `${BASE}/pipelines` })).statusCode).toBe(404);
  });
});

describe('create, update, delete', () => {
  it('happy: create stores the secret apart from the config and returns both ids', async () => {
    h.store.createDestinationPipeline.mockResolvedValue({ destinationId: 7, pipelineId: PID });
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/destinations-pipelines`,
      payload: createBody,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ destination_id: 7, pipeline_id: PID });
    const stored = h.store.createDestinationPipeline.mock.calls[0]![0];
    expect(stored.destination.config).toEqual({
      clickhouse: { url: 'http://ch:8123', user: 'etl', database: 'dw' },
    });
    expect(stored.destination.secrets).toEqual({ clickhouse: { password: 'hunter2' } });
    expect(JSON.stringify(h.store.audit.mock.calls)).not.toContain('hunter2');
  });

  it('happy: lists never carry a secret', async () => {
    const { destinations } = (await app.inject({ url: `${BASE}/destinations` })).json();
    expect(destinations).toEqual([
      { tenant_id: REF, id: 7, name: 'warehouse', config: destination.config },
    ]);
    const { pipelines } = (await app.inject({ url: `${BASE}/pipelines` })).json();
    expect(pipelines[0]).toMatchObject({
      id: PID,
      source_id: 3,
      destination_id: 7,
      destination_name: 'warehouse',
      lifecycle_state: 'ready',
    });
  });

  it('sad: create is refused for a bad body, an unknown destination, or replication off', async () => {
    const post = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: `${BASE}/destinations-pipelines`,
        payload: payload as object,
      });
    expect((await post({ ...createBody, pipeline_config: {} })).statusCode).toBe(400);
    expect((await post({ ...createBody, destination_config: { redshift: {} } })).statusCode).toBe(
      400,
    );
    h.store.getSource.mockResolvedValueOnce(null);
    expect((await post(createBody)).statusCode).toBe(404);
    expect(h.store.createDestinationPipeline).not.toHaveBeenCalled();
  });

  it('happy: updating a running pipeline restarts it; a stopped one stays stopped', async () => {
    const url = `${BASE}/destinations-pipelines/7/${PID}`;
    expect((await app.inject({ method: 'POST', url, payload: createBody })).statusCode).toBe(200);
    expect(h.store.enqueueReplication).toHaveBeenCalledWith({
      ref: REF,
      pipelineId: PID,
      action: 'start',
    });

    h.store.enqueueReplication.mockClear();
    h.store.getPipeline.mockResolvedValueOnce({ ...pipeline, desiredState: 'stopped' });
    expect((await app.inject({ method: 'POST', url, payload: createBody })).statusCode).toBe(200);
    expect(h.store.enqueueReplication).not.toHaveBeenCalled();
  });

  it('happy: delete removes the rows and hands cleanup to the worker', async () => {
    h.store.deletePipeline.mockResolvedValue({ destinationDeleted: true });
    const res = await app.inject({
      method: 'DELETE',
      url: `${BASE}/destinations-pipelines/7/${PID}`,
    });
    expect(res.json()).toEqual({ destination_id: 7, pipeline_id: PID, destination_deleted: true });
    expect(h.store.enqueueReplication).toHaveBeenCalledWith({
      ref: REF,
      pipelineId: PID,
      action: 'delete',
    });
  });

  it('sad: delete with the wrong destination id touches nothing', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: `${BASE}/destinations-pipelines/8/${PID}`,
    });
    expect(res.statusCode).toBe(404);
    expect(h.store.deletePipeline).not.toHaveBeenCalled();
  });
});

describe('run control', () => {
  it('happy: start, stop and restart record the wish and enqueue the work', async () => {
    expect(
      (await app.inject({ method: 'POST', url: `${BASE}/pipelines/${PID}/start` })).statusCode,
    ).toBe(200);
    expect(h.store.setDesiredState).toHaveBeenLastCalledWith(PID, 'started');
    expect(
      (await app.inject({ method: 'POST', url: `${BASE}/pipelines/${PID}/stop` })).statusCode,
    ).toBe(202);
    expect(h.store.setDesiredState).toHaveBeenLastCalledWith(PID, 'stopped');
    expect(
      (await app.inject({ method: 'POST', url: `${BASE}/pipelines/${PID}/restart` })).statusCode,
    ).toBe(202);
    expect(h.store.enqueueReplication.mock.calls.map((c) => c[0].action)).toEqual([
      'start',
      'stop',
      'start',
    ]);
  });

  it('sad: restarting a stopped pipeline is a 409', async () => {
    h.store.getPipeline.mockResolvedValueOnce({ ...pipeline, desiredState: 'stopped' });
    const res = await app.inject({ method: 'POST', url: `${BASE}/pipelines/${PID}/restart` });
    expect(res.statusCode).toBe(409);
    expect(h.store.enqueueReplication).not.toHaveBeenCalled();
  });

  it('happy: rollback resolves the target and tells the worker which tables', async () => {
    h.source.tableStates.mockResolvedValue([
      { table_id: 10, schema: 'public', name: 'a', metadata: { type: 'ready' } },
      { table_id: 11, schema: 'public', name: 'b', metadata: { type: 'errored', reason: 'x' } },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/pipelines/${PID}/rollback-tables`,
      payload: { target: { type: 'all_errored_tables' } },
    });
    expect(res.json()).toEqual({
      pipeline_id: PID,
      tables: [{ table_id: 11, new_state: { name: 'queued' } }],
    });
    expect(h.store.enqueueReplication).toHaveBeenCalledWith({
      ref: REF,
      pipelineId: PID,
      action: 'rollback',
      tableIds: [11],
    });
  });

  it('sad: a rollback that matches no table is a 400 and stops nothing', async () => {
    h.source.tableStates.mockResolvedValue([]);
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/pipelines/${PID}/rollback-tables`,
      payload: { target: { type: 'single_table', table_id: 99 } },
    });
    expect(res.statusCode).toBe(400);
    expect(h.store.enqueueReplication).not.toHaveBeenCalled();
  });
});

describe('status', () => {
  const running = { status: 'running', exitCode: 0, restartCount: 0, oomKilled: false };

  it('happy: maps the container to the names Studio shows', () => {
    const name = (...args: Parameters<typeof pipelineStatus>) =>
      pipelineStatus(...args).status.name;
    expect(name(pipeline, running)).toBe('started');
    expect(name(pipeline, null)).toBe('starting');
    expect(name(pipeline, { ...running, status: 'created' })).toBe('starting');
    expect(name({ ...pipeline, desiredState: 'stopped' }, null)).toBe('stopped');
    expect(name({ ...pipeline, desiredState: 'stopped' }, running)).toBe('stopping');
  });

  it('sad: failures say why', () => {
    const code = (...args: Parameters<typeof pipelineStatus>) => {
      const body = pipelineStatus(...args);
      return [body.status.name, body.diagnostic?.code];
    };
    expect(code({ ...pipeline, lastError: 'pull failed' }, null)).toEqual([
      'failed',
      'startup_failed',
    ]);
    expect(code(pipeline, { ...running, status: 'restarting', restartCount: 4 })).toEqual([
      'failed',
      'crash_loop',
    ]);
    expect(code(pipeline, { ...running, status: 'exited', exitCode: 1 })).toEqual([
      'failed',
      'process_exited',
    ]);
    expect(code(pipeline, { ...running, status: 'exited', oomKilled: true })).toEqual([
      'failed',
      'out_of_memory',
    ]);
  });

  it('happy: table states use upstream names and rename the retry discriminator', () => {
    expect(tableState({ type: 'init' })).toEqual({ name: 'queued' });
    expect(tableState({ type: 'data_sync' })).toEqual({ name: 'copying_table' });
    expect(tableState({ type: 'finished_copy' })).toEqual({ name: 'copied_table' });
    expect(tableState({ type: 'sync_done' })).toEqual({ name: 'following_wal' });
    expect(
      tableState({
        type: 'errored',
        reason: 'boom',
        retry_policy: { type: 'timed_retry', next_retry: '2026-12-25T00:00:00Z' },
      }),
    ).toEqual({
      name: 'error',
      reason: 'boom',
      solution: null,
      retry_policy: { policy: 'timed_retry', next_retry: '2026-12-25T00:00:00Z' },
    });
  });

  it('happy: replication-status joins table state with slot lag', async () => {
    const lag = { active: true, wal_status: 'reserved', restart_lsn_bytes: 0 };
    h.source.tableStates.mockResolvedValue([
      { table_id: 10, schema: 'public', name: 'orders', metadata: { type: 'data_sync' } },
    ]);
    h.source.slotLags.mockResolvedValue([
      { slot_name: `supabase_etl_apply_${PID}`, ...lag },
      { slot_name: `supabase_etl_table_sync_${PID}_10`, ...lag, active: false },
    ]);
    const body = (await app.inject({ url: `${BASE}/pipelines/${PID}/replication-status` })).json();
    expect(body.apply_lag).toEqual(lag);
    expect(body.table_statuses).toEqual([
      {
        id: 10,
        schema: 'public',
        name: 'orders',
        table_id: 10,
        table_name: 'orders',
        state: { name: 'copying_table' },
        table_sync_lag: { ...lag, active: false },
      },
    ]);
  });

  it('sad: a paused project answers 409, not 500', async () => {
    h.pgError = new Error('paused');
    const res = await app.inject({ url: `${BASE}/pipelines/${PID}/replication-status` });
    expect(res.statusCode).toBe(409);
  });
});

describe('validation', () => {
  const ready = {
    wal_level: 'logical',
    free_slots: 4,
    publication_count: 1,
    table_count: 2,
    etl_table_count: 0,
  };
  const validate = async (state: object, config: object = { publication_name: 'orders_pub' }) => {
    h.source.sourceReadiness.mockResolvedValue(state);
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/pipelines/validate`,
      payload: { source_id: 3, config },
    });
    expect(res.statusCode).toBe(201);
    return res.json().validation_failures as { name: string; failure_type: string }[];
  };

  it('happy: a ready source with room for the slots has no failures', async () => {
    expect(
      await validate(ready, { publication_name: 'orders_pub', max_table_sync_workers: 3 }),
    ).toEqual([]);
  });

  it('sad: each missing prerequisite is named, and slots are a warning', async () => {
    expect((await validate({ ...ready, publication_count: 0 }))[0]).toMatchObject({
      name: 'Publication Not Found',
      failure_type: 'critical',
    });
    expect((await validate({ ...ready, table_count: 0 }))[0]!.name).toBe('Publication Empty');
    expect((await validate({ ...ready, wal_level: 'replica' }))[0]!.name).toBe('Invalid WAL Level');
    // default is 4 table-sync workers + 1 apply slot
    expect(await validate(ready)).toEqual([
      expect.objectContaining({ name: 'Replication Slots', failure_type: 'warning' }),
    ]);
  });

  it('sad: an unknown destination fails validation with a 2xx, as Studio needs', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/destinations/validate`,
      payload: { config: { redshift: {} } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().validation_failures[0].failure_type).toBe('critical');
  });
});

describe('splitDestinationConfig', () => {
  it('happy: separates secrets and drops an unchanged (empty) secret', () => {
    expect(
      splitDestinationConfig({
        big_query: { project_id: 'p', dataset_id: 'd', service_account_key: '{}' },
      }),
    ).toEqual({
      type: 'big_query',
      config: { big_query: { project_id: 'p', dataset_id: 'd' } },
      secrets: { big_query: { service_account_key: '{}' } },
    });
    expect(splitDestinationConfig({ clickhouse: { url: 'u', password: '' } })!.secrets).toEqual({
      clickhouse: {},
    });
  });

  it('sad: anything but exactly one known type is refused', () => {
    expect(splitDestinationConfig(null)).toBeNull();
    expect(splitDestinationConfig({})).toBeNull();
    expect(splitDestinationConfig({ unknown: {} })).toBeNull();
    expect(splitDestinationConfig({ clickhouse: {}, big_query: {} })).toBeNull();
    expect(splitDestinationConfig({ clickhouse: 'x' })).toBeNull();
  });
});
