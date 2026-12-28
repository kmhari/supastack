import { errors } from '@supastack/shared';
import { PgDialect } from 'drizzle-orm/pg-core';
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: {
    listEndpoints: vi.fn(),
    getEndpoint: vi.fn(),
    createEndpoint: vi.fn(),
    updateEndpoint: vi.fn(),
    deleteEndpoint: vi.fn(),
    listDeliveries: vi.fn(),
    getDelivery: vi.fn(),
    queueDelivery: vi.fn(),
    cancelAutoRetry: vi.fn(),
  },
  instanceOrg: vi.fn(),
  tryConsume: vi.fn(),
}));
vi.mock('../../src/services/webhook-store.js', () => h.store);
vi.mock('../../src/services/replication-store.js', () => ({ instanceOrg: h.instanceOrg }));
vi.mock('../../src/services/oauth-register-bucket.js', () => ({ tryConsume: h.tryConsume }));

import { parseDeliveryFilter, platformWebhooksRoutes } from '../../src/routes/platform-webhooks.js';

const REF = 'abcdefghijklmnopqrst';
const ID = '0b0e7a52-9a45-4c0e-8f0e-3d3a4f1c2b10';
const P = `/v2/projects/${REF}/webhooks`;
const O = '/v2/organizations/org-1/webhooks';
const endpoint = {
  id: ID,
  url: 'https://hooks.example.com/in',
  enabled: true,
  description: null,
  eventTypes: ['v1.project.paused'],
  customHeaders: { 'x-team': 'a' },
  createdBy: 'user@example.test',
  createdAt: new Date('2026-12-28T00:00:00Z'),
};
const delivery = {
  id: 7,
  endpointId: ID,
  eventId: '6f1f8c7e-0000-4000-8000-000000000001',
  eventType: 'v1.project.paused',
  eventPayload: { organization_slug: 'org-1', project_ref: REF },
  eventTimestamp: new Date('2026-12-28T00:00:00Z'),
  attempt: 1,
  status: 'failure',
  responseCode: 500,
  responseHeaders: {},
  responseBody: 'boom',
  errorCode: 'http_error',
  errorMessage: 'receiver answered 500',
  attemptTimestamp: new Date('2026-12-28T00:00:05Z'),
  retryAt: null,
};
const attributes = {
  url: 'https://hooks.example.com/in',
  event_types: [{ type: 'v1.project.paused' }],
  signing_secret: 'whsec_0123456789abcdef',
};
const doc = (a: unknown) => ({ data: { type: 'endpoint', attributes: a } });

let role: 'owner' | 'developer' | 'read_only' | 'outsider' | 'anonymous';
let app: FastifyInstance;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });

beforeEach(async () => {
  vi.clearAllMocks();
  role = 'owner';
  h.instanceOrg.mockResolvedValue('org-1');
  h.tryConsume.mockReturnValue({ allowed: true, retryAfterSeconds: 0 });
  h.store.listEndpoints.mockResolvedValue([endpoint]);
  h.store.getEndpoint.mockResolvedValue(endpoint);
  h.store.createEndpoint.mockResolvedValue(endpoint);
  h.store.updateEndpoint.mockResolvedValue(endpoint);
  h.store.listDeliveries.mockResolvedValue([delivery]);
  h.store.getDelivery.mockResolvedValue(delivery);
  h.store.queueDelivery.mockResolvedValue('event-id');
  app = Fastify();
  app.decorate('requireAuth', () => {
    if (role === 'anonymous') throw errors.unauthenticated();
    return { id: 'user-1', email: 'user@example.test', role: 'owner' as const };
  });
  app.decorate('authorizeOrg', async (_req, action) => {
    const denied =
      role === 'outsider' ||
      role === 'read_only' ||
      (role === 'developer' && action === 'webhook.write');
    if (denied) throw errors.forbidden('not allowed');
    return 'owner' as const;
  });
  await app.register(platformWebhooksRoutes);
});

describe('webhook endpoints', () => {
  it('happy: list answers the JSON:API envelope and never a signing secret', async () => {
    const res = await call('GET', `${P}/endpoints`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      data: [
        {
          type: 'endpoint',
          id: ID,
          attributes: {
            id: ID,
            url: 'https://hooks.example.com/in',
            enabled: true,
            description: null,
            event_types: [{ type: 'v1.project.paused' }],
            custom_headers: { 'x-team': 'a' },
            created_by: 'user@example.test',
            created_at: '2026-12-28T00:00:00.000Z',
          },
        },
      ],
      links: { prev: null, next: null },
    });
    expect(res.body).not.toContain('signing_secret');
    expect(h.store.listEndpoints).toHaveBeenCalledWith({ orgId: 'org-1', ref: REF }, 100, 0);
  });

  it('happy: the organization scope uses the slug and no project', async () => {
    await call('GET', `${O}/endpoints`);
    expect(h.store.listEndpoints).toHaveBeenCalledWith({ orgId: 'org-1', ref: null }, 100, 0);
    expect(h.instanceOrg).not.toHaveBeenCalled();
  });

  it('happy: create stores the endpoint for the caller and answers 201', async () => {
    const res = await call(
      'POST',
      `${P}/endpoints`,
      doc({ ...attributes, custom_headers: { 'x-team': 'a' }, description: 'ci' }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json().data.id).toBe(ID);
    expect(h.store.createEndpoint).toHaveBeenCalledWith(
      { orgId: 'org-1', ref: REF },
      'user@example.test',
      expect.objectContaining({
        url: attributes.url,
        eventTypes: ['v1.project.paused'],
        signingSecret: attributes.signing_secret,
        customHeaders: { 'x-team': 'a' },
        description: 'ci',
      }),
    );
  });

  it('happy: a patch with only a new secret changes nothing else', async () => {
    const res = await call(
      'PATCH',
      `${P}/endpoints/${ID}`,
      doc({ signing_secret: 'whsec_fedcba9876543210' }),
    );
    expect(res.statusCode).toBe(200);
    const input = h.store.updateEndpoint.mock.calls[0]![2];
    expect(input.signingSecret).toBe('whsec_fedcba9876543210');
    expect(Object.entries(input).filter(([, v]) => v !== undefined)).toHaveLength(1);
  });

  it('happy: delete answers the removed endpoint', async () => {
    const res = await call('DELETE', `${P}/endpoints/${ID}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(ID);
    expect(h.store.deleteEndpoint).toHaveBeenCalledWith({ orgId: 'org-1', ref: REF }, ID);
  });

  it('sad: URLs that are not https, public and without credentials are refused', async () => {
    for (const url of [
      'http://hooks.example.com/in',
      'https://127.0.0.1/in',
      'https://[::1]/in',
      'https://2130706433/in',
      'https://localhost/in',
      'https://api/internal',
      'https://user:pass@hooks.example.com/in',
      'not a url',
    ]) {
      const res = await call('POST', `${P}/endpoints`, doc({ ...attributes, url }));
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
    }
    const patch = await call('PATCH', `${P}/endpoints/${ID}`, doc({ url: 'http://10.0.0.1/' }));
    expect(patch.statusCode).toBe(400);
    expect(h.store.createEndpoint).not.toHaveBeenCalled();
    expect(h.store.updateEndpoint).not.toHaveBeenCalled();
  });

  it('sad: bad event types, headers and secrets are refused', async () => {
    for (const bad of [
      { event_types: [] },
      { event_types: [{ type: 'v1.project.exploded' }] },
      { custom_headers: { host: 'internal' } },
      { custom_headers: { 'Webhook-Signature': 'v1,x' } },
      { custom_headers: { 'x-a': 'one\r\nx-b: two' } },
      { custom_headers: { 'bad name': 'v' } },
      { signing_secret: 'short' },
      { signing_secret: undefined },
      { description: 'x'.repeat(513) },
    ]) {
      const res = await call('POST', `${P}/endpoints`, doc({ ...attributes, ...bad }));
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await call('POST', `${P}/endpoints`, { data: { type: 'other' } })).statusCode).toBe(
      400,
    );
    expect(h.store.createEndpoint).not.toHaveBeenCalled();
  });

  it('sad: an endpoint of another scope, or a malformed id, is a 404 with the upstream code', async () => {
    h.store.getEndpoint.mockResolvedValue(null);
    for (const res of [
      await call('GET', `${P}/endpoints/${ID}`),
      await call('PATCH', `${P}/endpoints/${ID}`, doc({ enabled: false })),
      await call('DELETE', `${P}/endpoints/${ID}`),
      await call('GET', `${P}/endpoints/${ID}/deliveries`),
      await call('POST', `${P}/endpoints/${ID}/test`, {}),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({
        error: { code: 'endpoint_not_found', message: 'Webhook endpoint not found' },
      });
    }
    h.store.getEndpoint.mockClear();
    expect((await call('GET', `${P}/endpoints/not-a-uuid`)).statusCode).toBe(404);
    expect(h.store.getEndpoint).not.toHaveBeenCalled();
  });

  it('sad: 401 without a session, 403 outside the organization, 404 for an unknown project', async () => {
    role = 'anonymous';
    const anonymous = await call('GET', `${P}/endpoints`);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('unauthorized');
    role = 'outsider';
    const outsider = await call('GET', `${O}/endpoints`);
    expect(outsider.statusCode).toBe(403);
    expect(outsider.json().error.code).toBe('forbidden');
    role = 'owner';
    h.instanceOrg.mockResolvedValue(null);
    expect((await call('GET', `${P}/endpoints`)).statusCode).toBe(404);
    expect(h.store.listEndpoints).not.toHaveBeenCalled();
  });

  it('sad: a developer can read but not change; a read-only member cannot read', async () => {
    role = 'developer';
    expect((await call('GET', `${P}/endpoints`)).statusCode).toBe(200);
    expect((await call('POST', `${P}/endpoints`, doc(attributes))).statusCode).toBe(403);
    expect((await call('DELETE', `${P}/endpoints/${ID}`)).statusCode).toBe(403);
    expect((await call('POST', `${P}/endpoints/${ID}/test`, {})).statusCode).toBe(403);
    expect((await call('POST', `${P}/deliveries/7/retry`)).statusCode).toBe(403);
    role = 'read_only';
    expect((await call('GET', `${P}/endpoints`)).statusCode).toBe(403);
    expect((await call('GET', `${P}/deliveries/7`)).statusCode).toBe(403);
    expect(h.store.createEndpoint).not.toHaveBeenCalled();
    expect(h.store.queueDelivery).not.toHaveBeenCalled();
  });

  it('sad: an unexpected failure answers the v2 envelope without details', async () => {
    h.store.listEndpoints.mockRejectedValue(new Error('connection refused to 10.0.0.5'));
    const res = await call('GET', `${P}/endpoints`);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'internal_server_error', message: 'Internal Server Error' },
    });
  });
});

describe('webhook deliveries', () => {
  it('happy: list passes page size, cursor and filters as Studio sends them', async () => {
    const res = await call(
      'GET',
      `${P}/endpoints/${ID}/deliveries?page[size]=6&page[after]=40&filter[status]=eq(failure)&filter[response_code]=and(gte(500),lt(600))`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0]).toMatchObject({
      type: 'delivery',
      id: '7',
      attributes: {
        event_id: delivery.eventId,
        status: 'failure',
        response_code: 500,
        response_body: 'boom',
        attempt_timestamp: '2026-12-28T00:00:05.000Z',
        event: { type: 'v1.project.paused', payload: delivery.eventPayload },
      },
    });
    const opts = h.store.listDeliveries.mock.calls[0]![1];
    expect(opts).toMatchObject({ size: 6, after: 40 });
    expect(opts.filters).toHaveLength(2);
  });

  it('happy: test queues one delivery marked as a test and answers 201', async () => {
    const res = await call('POST', `${P}/endpoints/${ID}/test`, {
      data: { type: 'event', attributes: { type: 'v1.project.paused' } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ data: { type: 'ingress', id: 'event-id' } });
    expect(h.store.queueDelivery).toHaveBeenCalledWith(ID, {
      type: 'v1.project.paused',
      payload: { organization_slug: 'org-1', project_ref: REF, is_test: true },
    });
  });

  it('happy: test with no body uses the first subscribed type', async () => {
    expect((await call('POST', `${O}/endpoints/${ID}/test`)).statusCode).toBe(201);
    expect(h.store.queueDelivery.mock.calls[0]![1]).toMatchObject({
      type: 'v1.project.paused',
      payload: { organization_slug: 'org-1', project_ref: null, is_test: true },
    });
  });

  it('happy: retry queues the same event again and cancels the waiting automatic retry', async () => {
    const res = await call('POST', `${P}/deliveries/7/retry`);
    expect(res.statusCode).toBe(201);
    expect(h.store.cancelAutoRetry).toHaveBeenCalledWith(7);
    expect(h.store.queueDelivery).toHaveBeenCalledWith(ID, {
      id: delivery.eventId,
      type: 'v1.project.paused',
      payload: delivery.eventPayload,
      timestamp: delivery.eventTimestamp,
    });
  });

  it('happy: one delivery can be read', async () => {
    const res = await call('GET', `${P}/deliveries/7`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe('7');
    expect(h.store.getDelivery).toHaveBeenCalledWith({ orgId: 'org-1', ref: REF }, 7);
  });

  it('sad: test on a disabled endpoint or an unsubscribed type is a 400 with the upstream code', async () => {
    h.store.getEndpoint.mockResolvedValue({ ...endpoint, enabled: false });
    const disabled = await call('POST', `${P}/endpoints/${ID}/test`, {});
    expect([disabled.statusCode, disabled.json().error.code]).toEqual([400, 'endpoint_disabled']);
    h.store.getEndpoint.mockResolvedValue(endpoint);
    const other = await call('POST', `${P}/endpoints/${ID}/test`, {
      data: { type: 'event', attributes: { type: 'v1.project.created' } },
    });
    expect([other.statusCode, other.json().error.code]).toEqual([
      400,
      'endpoint_event_type_not_subscribed',
    ]);
    expect(h.store.queueDelivery).not.toHaveBeenCalled();
  });

  it('sad: past the rate limit, test and retry answer 429 with the message Studio matches', async () => {
    h.tryConsume.mockReturnValue({ allowed: false, retryAfterSeconds: 6 });
    for (const res of [
      await call('POST', `${P}/endpoints/${ID}/test`, {}),
      await call('POST', `${P}/deliveries/7/retry`),
    ]) {
      expect(res.statusCode).toBe(429);
      expect(res.json()).toEqual({
        error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' },
      });
    }
    expect(h.store.queueDelivery).not.toHaveBeenCalled();
  });

  it('sad: a delivery of another scope, or a malformed id, is a 404', async () => {
    h.store.getDelivery.mockResolvedValue(null);
    for (const res of [
      await call('GET', `${P}/deliveries/7`),
      await call('POST', `${P}/deliveries/7/retry`),
      await call('GET', `${P}/deliveries/7;drop`),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('delivery_not_found');
    }
    expect(h.store.queueDelivery).not.toHaveBeenCalled();
  });

  it('sad: a bad cursor or filter is a 400 and nothing is queried', async () => {
    const cursor = await call('GET', `${P}/endpoints/${ID}/deliveries?page[after]=abc`);
    expect([cursor.statusCode, cursor.json().error.code]).toEqual([
      400,
      'pagination_cursor_invalid',
    ]);
    for (const filter of [
      'filter[status]=failure',
      'filter[secret]=eq(1)',
      'filter[response_code]=eq(1 OR 1=1)',
      'filter[status]=eq(a))',
      'filter[status]=drop(a)',
    ]) {
      const res = await call('GET', `${P}/endpoints/${ID}/deliveries?${filter}`);
      expect(res.statusCode, filter).toBe(400);
    }
    expect(h.store.listDeliveries).not.toHaveBeenCalled();
  });
});

describe('parseDeliveryFilter', () => {
  const render = (field: string, input: string) =>
    new PgDialect().sqlToQuery(parseDeliveryFilter(field, input));

  it('happy: every operand Studio sends becomes SQL with bound values', () => {
    expect(render('status', 'eq(failure)')).toMatchObject({ params: ['failure'] });
    expect(render('event.type', 'in(v1.project.paused,v1.project.created)')).toMatchObject({
      params: ['v1.project.paused', 'v1.project.created'],
    });
    const range = render('response_code', 'and(gte(200),lt(300))');
    expect(range.params).toEqual([200, 300]);
    expect(range.sql).toMatch(/\(.+ >= \$1 AND .+ < \$2\)/);
    expect(render('attempt_timestamp', 'gte(2026-12-27T10:00:00.000Z)').params).toEqual([
      '2026-12-27T10:00:00.000Z',
    ]);
    expect(render('response_code', 'or(eq(0),neq(200))').sql).toMatch(/ = \$1 OR .+ <> \$2/);
  });

  it('sad: text that looks like SQL only ever lands in a bound value', () => {
    const q = render('status', "eq(x' OR '1'='1)");
    expect(q.params).toEqual(["x' OR '1'='1"]);
    expect(q.sql).not.toContain("'1'");
  });

  it('sad: unknown fields, operators and trailing text are refused', () => {
    for (const [field, input] of [
      ['id', 'eq(1)'],
      ['status', 'like(a)'],
      ['status', 'eq(a)x'],
      ['status', 'and(eq(a)'],
      ['status', 'eq(a,b)'],
      ['response_code', 'eq(abc)'],
      ['attempt_timestamp', 'gte(yesterday)'],
    ]) {
      expect(() => parseDeliveryFilter(field!, input!), `${field} ${input}`).toThrow();
    }
  });
});
