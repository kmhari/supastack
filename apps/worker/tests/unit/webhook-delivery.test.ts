import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pending: [] as any[],
  updates: [] as any[],
  executed: 0,
  guardedPost: vi.fn(),
}));
vi.mock('@supastack/db', () => ({
  db: () => ({
    execute: async () => void (h.executed += 1),
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({ orderBy: () => ({ limit: async () => h.pending }) }),
        }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => ({ where: async () => void h.updates.push(values) }),
    }),
  }),
  schema: { webhookEndpoints: {}, webhookDeliveries: {} },
}));
vi.mock('@supastack/crypto', () => ({
  decryptJson: () => ({ signing_secret: 'whsec_c2VjcmV0c2VjcmV0', custom_headers: {} }),
  loadMasterKey: () => Buffer.alloc(32),
}));
vi.mock('../../src/services/guarded-fetch.js', () => ({ guardedPost: h.guardedPost }));

import {
  buildWebhookRequest,
  handleWebhookDeliveryTick,
  RETRY_DELAYS_S,
  signWebhook,
} from '../../src/jobs/webhook-delivery.js';

const row = (over: Record<string, unknown> = {}, endpoint: Record<string, unknown> = {}) => ({
  delivery: {
    id: 1,
    eventId: '6f1f8c7e-0000-4000-8000-000000000001',
    eventType: 'v1.project.paused',
    eventPayload: { organization_slug: 'org-1', project_ref: 'ref' },
    eventTimestamp: new Date('2026-12-28T00:00:00Z'),
    attempt: 1,
    ...over,
  },
  endpoint: {
    url: 'https://hooks.example.com/in',
    enabled: true,
    encryptedSecrets: Buffer.alloc(1),
    ...endpoint,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.pending = [];
  h.updates = [];
  h.executed = 0;
  h.guardedPost.mockResolvedValue({ status: 200, headers: { 'x-a': 'b' }, body: 'ok' });
});

describe('signWebhook', () => {
  it('happy: matches the Standard Webhooks reference vector', () => {
    expect(
      signWebhook(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        '1614265330',
        '{"test": 2432232314}',
      ),
    ).toBe('g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('sad: another secret, id, time or body gives another signature', () => {
    const base = ['whsec_c2VjcmV0c2VjcmV0', 'id', '1', '{}'] as const;
    const reference = signWebhook(...base);
    expect(signWebhook('whsec_b3RoZXJvdGhlcm90', 'id', '1', '{}')).not.toBe(reference);
    expect(signWebhook(base[0], 'id2', '1', '{}')).not.toBe(reference);
    expect(signWebhook(base[0], 'id', '2', '{}')).not.toBe(reference);
    expect(signWebhook(base[0], 'id', '1', '{"a":1}')).not.toBe(reference);
  });
});

describe('buildWebhookRequest', () => {
  const event = { id: 'evt-1', type: 'v1.project.paused', timestamp: new Date(0), payload: {} };
  const now = new Date('2026-12-28T00:00:00Z');

  it('happy: the body carries the event and the headers sign that exact body', () => {
    const secrets = { signing_secret: 'whsec_c2VjcmV0c2VjcmV0', custom_headers: { 'x-team': 'a' } };
    const req = buildWebhookRequest(event, secrets, now);
    expect(JSON.parse(req.body)).toEqual({
      id: 'evt-1',
      type: 'v1.project.paused',
      timestamp: '1970-01-01T00:00:00.000Z',
      payload: {},
    });
    const sentAt = String(now.getTime() / 1000);
    expect(req.headers).toMatchObject({
      'x-team': 'a',
      'webhook-id': 'evt-1',
      'webhook-timestamp': sentAt,
      'webhook-signature': `v1,${signWebhook(secrets.signing_secret, 'evt-1', sentAt, req.body)}`,
    });
  });

  it('sad: a custom header cannot replace the signature headers or the content type', () => {
    const req = buildWebhookRequest(
      event,
      {
        signing_secret: 'whsec_c2VjcmV0c2VjcmV0',
        custom_headers: { 'webhook-signature': 'v1,forged', 'content-type': 'text/plain' },
      },
      now,
    );
    expect(req.headers['webhook-signature']).not.toBe('v1,forged');
    expect(req.headers['content-type']).toBe('application/json');
  });
});

describe('handleWebhookDeliveryTick', () => {
  it('happy: a 2xx answer is stored as success with code, headers and body', async () => {
    h.pending = [row()];
    await handleWebhookDeliveryTick();
    expect(h.guardedPost).toHaveBeenCalledWith('https://hooks.example.com/in', expect.any(Object));
    expect(h.updates[0]).toMatchObject({
      status: 'success',
      responseCode: 200,
      responseHeaders: { 'x-a': 'b' },
      responseBody: 'ok',
      retryAt: null,
    });
    expect(h.executed).toBe(1); // the due-retries statement ran
  });

  it('happy: nothing pending sends nothing', async () => {
    await handleWebhookDeliveryTick();
    expect(h.guardedPost).not.toHaveBeenCalled();
  });

  it('sad: a failure schedules the next attempt at each step, and the fifth is final', async () => {
    h.guardedPost.mockResolvedValue({ status: 500, headers: {}, body: 'boom' });
    for (const [i, delay] of RETRY_DELAYS_S.entries()) {
      h.pending = [row({ attempt: i + 1 })];
      const before = Date.now();
      await handleWebhookDeliveryTick();
      const update = h.updates.at(-1);
      expect(update).toMatchObject({ status: 'failure', responseCode: 500 });
      expect(update.retryAt.getTime() - before).toBeGreaterThanOrEqual(delay * 1000);
      expect(update.retryAt.getTime() - before).toBeLessThan(delay * 1000 + 5000);
    }
    h.pending = [row({ attempt: 5 })];
    await handleWebhookDeliveryTick();
    expect(h.updates.at(-1)).toMatchObject({ status: 'failure', retryAt: null });
  });

  it('sad: a redirect is a failure', async () => {
    h.guardedPost.mockResolvedValue({ status: 302, headers: { location: 'x' }, body: '' });
    h.pending = [row()];
    await handleWebhookDeliveryTick();
    expect(h.updates[0]).toMatchObject({ status: 'failure', responseCode: 302 });
  });

  it('sad: a failed test delivery is not sent again', async () => {
    h.guardedPost.mockResolvedValue({ status: 500, headers: {}, body: '' });
    h.pending = [row({ eventPayload: { is_test: true } })];
    await handleWebhookDeliveryTick();
    expect(h.updates[0]).toMatchObject({ status: 'failure', retryAt: null });
  });

  it('sad: a blocked address or a timeout is a failure with code 0 and the reason', async () => {
    h.guardedPost.mockRejectedValueOnce(
      Object.assign(new Error('10.0.0.1 is not a public address'), {
        code: 'endpoint_url_blocked',
      }),
    );
    h.guardedPost.mockRejectedValueOnce(
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );
    h.pending = [row(), row({ id: 2 })];
    await handleWebhookDeliveryTick();
    expect(h.updates.map((u) => [u.status, u.responseCode, u.errorCode])).toEqual([
      ['failure', 0, 'endpoint_url_blocked'],
      ['failure', 0, 'timeout'],
    ]);
  });

  it('sad: an endpoint disabled since the event is skipped without a request', async () => {
    h.pending = [row({}, { enabled: false })];
    await handleWebhookDeliveryTick();
    expect(h.guardedPost).not.toHaveBeenCalled();
    expect(h.updates[0]).toMatchObject({ status: 'skipped', retryAt: null });
  });

  it('sad: one receiver that throws does not stop the others in the tick', async () => {
    h.guardedPost.mockRejectedValueOnce(new Error('socket hang up'));
    h.pending = [row(), row({ id: 2 })];
    await handleWebhookDeliveryTick();
    expect(h.updates.map((u) => u.status)).toEqual(['failure', 'success']);
  });
});
