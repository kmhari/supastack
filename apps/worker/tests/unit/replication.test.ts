import { describe, expect, it, vi } from 'vitest';

vi.mock('@supastack/db', () => ({ db: () => ({}), schema: {} }));
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({}),
  loadMasterKey: () => Buffer.alloc(32),
}));
vi.mock('@supastack/docker-control', () => ({ composeDown: vi.fn(), composeUp: vi.fn() }));

import { ETL_REPLICATOR_IMAGE } from '@supastack/shared';
import { handleReplication, renderReplicatorFiles } from '../../src/jobs/replication.js';

const REF = 'abcdefghijklmnopqrst';
const input = {
  ref: REF,
  pipelineId: 'a1b2c3d4e5f6',
  pipelineConfig: {
    publication_name: 'orders_pub',
    max_table_sync_workers: 2,
    batch: null,
    log_level: 'debug',
    not_a_replicator_key: true,
  },
  destinationConfig: {
    clickhouse: { url: 'http://ch:8123', user: 'etl', database: 'dw', engine: null },
  },
  destinationSecrets: { clickhouse: { password: 'pa$$word' } },
  postgresPassword: 'pg-secret',
};

describe('renderReplicatorFiles', () => {
  it('happy: writes the replicator config without secrets', () => {
    const config = JSON.parse(renderReplicatorFiles(input).config);
    expect(config.destination).toEqual({
      clickhouse: { url: 'http://ch:8123', user: 'etl', database: 'dw' },
    });
    expect(config.pipeline).toMatchObject({
      id: 'a1b2c3d4e5f6',
      publication_name: 'orders_pub',
      max_table_sync_workers: 2,
      pg_connection: { host: 'db', port: 5432, username: 'supabase_admin' },
    });
    // nulls and keys the replicator does not know are left out
    expect(config.pipeline).not.toHaveProperty('batch');
    expect(config.pipeline).not.toHaveProperty('not_a_replicator_key');
    expect(JSON.stringify(config)).not.toContain('secret');
    expect(JSON.stringify(config)).not.toContain('pa$$word');
  });

  it('happy: secrets reach the container as APP_ variables on the project network', () => {
    const compose = JSON.parse(renderReplicatorFiles(input).compose);
    const service = compose.services.replicator;
    expect(service.image).toBe(ETL_REPLICATOR_IMAGE);
    expect(service.container_name).toBe(`supastack-${REF}-etl-a1b2c3d4e5f6`);
    expect(service.environment).toMatchObject({
      APP_ENVIRONMENT: 'dev',
      RUST_LOG: 'debug',
      APP_PIPELINE__PG_CONNECTION__PASSWORD: 'pg-secret',
      // compose would expand a bare `$`
      APP_DESTINATION__CLICKHOUSE__PASSWORD: 'pa$$$$word',
    });
    expect(compose.networks.project).toEqual({ external: true, name: `supastack-${REF}_default` });
  });

  it('sad: a destination type the replicator does not have is refused', () => {
    expect(() => renderReplicatorFiles({ ...input, destinationConfig: { redshift: {} } })).toThrow(
      /unsupported destination type 'redshift'/,
    );
    expect(() => renderReplicatorFiles({ ...input, destinationConfig: {} })).toThrow(/unsupported/);
  });
});

describe('handleReplication', () => {
  it('sad: an id that could leave the instance directory is refused before any work', async () => {
    await expect(
      handleReplication({ ref: REF, pipelineId: '../../etc', action: 'stop' }),
    ).rejects.toThrow(/malformed/);
    await expect(
      handleReplication({ ref: '../other', pipelineId: 'a1b2c3d4e5f6', action: 'delete' }),
    ).rejects.toThrow(/malformed/);
  });
});
