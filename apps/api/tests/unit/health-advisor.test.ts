import type { ContainerSnapshot } from '@supastack/docker-control';
import { describe, expect, it } from 'vitest';
import {
  evaluateHealth,
  type AdvisorLintName,
  type GatewayRequest,
  type HealthInputs,
} from '../../src/services/health-advisor.js';

const NOW = new Date('2026-12-28T00:00:00Z');
const up = (service: string): ContainerSnapshot => ({
  name: `supastack-ref-${service}-1`,
  service,
  state: 'running',
  health: 'healthy',
});
const healthy: HealthInputs = {
  containers: [up('db'), up('kong'), up('auth')],
  pg: { ok: true, connections: 10, maxConnections: 100 },
  logs: [],
};
const requests = (path: string, ok: number, failed: number): GatewayRequest[] => [
  ...Array.from({ length: ok }, () => ({ status: 200, path })),
  ...Array.from({ length: failed }, () => ({ status: 502, path })),
];
const ALL: AdvisorLintName[] = [
  'instance_db_down',
  'instance_alert_firing',
  'db_not_reachable',
  'db_connection_limit_reached',
  'log_data_api_error_rate_high',
  'log_auth_error_rate_high',
  'log_storage_error_rate_high',
  'log_edge_function_error_rate_high',
];
const names = (inputs: HealthInputs, asked: AdvisorLintName[] = ALL) =>
  evaluateHealth(asked, inputs, NOW).map((l) => l.name);

describe('evaluateHealth', () => {
  it('happy: a healthy project has no findings', () => {
    expect(names(healthy)).toEqual([]);
  });

  it('happy: a stopped db container is reported once, as instance_db_down', () => {
    const inputs: HealthInputs = {
      ...healthy,
      containers: [{ ...up('db'), state: 'exited', health: 'none' }, up('kong')],
      pg: { ok: false, tooManyConnections: false, message: 'ECONNREFUSED' },
    };
    const lints = evaluateHealth(ALL, inputs, NOW);
    expect(lints.map((l) => l.name)).toEqual(['instance_db_down']);
    expect(lints[0]).toMatchObject({
      level: 'ERROR',
      facing: 'EXTERNAL',
      categories: ['HEALTH'],
      metadata: { type: 'health', entity: 'Database' },
      cache_key: 'instance_db_down',
      observed_at: NOW.toISOString(),
    });
  });

  it('happy: a running db that refuses a connection is db_not_reachable', () => {
    const pg = { ok: false as const, tooManyConnections: false, message: 'timeout' };
    expect(names({ ...healthy, pg })).toEqual(['db_not_reachable']);
  });

  it('happy: an unhealthy service other than db raises instance_alert_firing', () => {
    const containers = [up('db'), { ...up('auth'), health: 'unhealthy' as const }];
    const lints = evaluateHealth(ALL, { ...healthy, containers }, NOW);
    expect(lints.map((l) => l.name)).toEqual(['instance_alert_firing']);
    expect(lints[0]!.detail).toContain('`auth`');
  });

  it('happy: connections at 90% of the limit, or a "too many clients" refusal, are reported', () => {
    const at = (connections: number) =>
      names({ ...healthy, pg: { ok: true, connections, maxConnections: 100 } });
    expect(at(89)).toEqual([]);
    expect(at(90)).toEqual(['db_connection_limit_reached']);
    const refused = { ok: false as const, tooManyConnections: true, message: 'too many clients' };
    expect(names({ ...healthy, pg: refused })).toEqual(['db_connection_limit_reached']);
  });

  it('happy: a 5xx rate of 10% over at least 20 requests is reported per service', () => {
    const logs = [...requests('/rest/v1/todos', 18, 2), ...requests('/auth/v1/token', 30, 0)];
    const lints = evaluateHealth(ALL, { ...healthy, logs }, NOW);
    expect(lints.map((l) => l.name)).toEqual(['log_data_api_error_rate_high']);
    expect(lints[0]!.detail).toBe('2 of 20 requests failed.');
  });

  it('sad: too few requests, a low rate, or 4xx answers are not an error rate', () => {
    expect(names({ ...healthy, logs: requests('/rest/v1/x', 0, 19) })).toEqual([]);
    expect(names({ ...healthy, logs: requests('/rest/v1/x', 91, 9) })).toEqual([]);
    const notFound = Array.from({ length: 50 }, () => ({ status: 404, path: '/storage/v1/o' }));
    expect(names({ ...healthy, logs: notFound })).toEqual([]);
  });

  it('sad: a check we have no data for says so instead of passing silently', () => {
    const lints = evaluateHealth(
      ['realtime_authorization_timeouts', 'log_auth_error_rate_high', 'instance_db_down'],
      { containers: healthy.containers, pg: null, logs: null },
      NOW,
    );
    expect(lints.map((l) => l.name)).toEqual([
      'advisor_check_unavailable',
      'advisor_check_unavailable',
    ]);
    // one distinct key per check, so a client can tell them apart
    expect(lints.map((l) => l.cache_key)).toEqual([
      'advisor_check_unavailable:realtime_authorization_timeouts',
      'advisor_check_unavailable:log_auth_error_rate_high',
    ]);
  });

  it('sad: only the checks asked for run, and a repeated name is reported once', () => {
    const inputs: HealthInputs = {
      ...healthy,
      containers: [{ ...up('db'), state: 'exited' }],
      logs: requests('/rest/v1/x', 0, 40),
    };
    expect(names(inputs, ['log_data_api_error_rate_high', 'log_data_api_error_rate_high'])).toEqual(
      ['log_data_api_error_rate_high'],
    );
    expect(names(inputs, [])).toEqual([]);
  });
});
