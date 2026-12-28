/**
 * Platform webhooks: Studio's Project Settings > Webhooks and Organization >
 * Webhooks (`platformWebhooks` flag). Same eight operations for both scopes,
 * shapes from upstream's Management API v2 contract (api-v2.d.ts). Sending is
 * the worker's job (`jobs/webhook-delivery.ts`); "test" and "retry" here only
 * queue a delivery row.
 */
import { isIP } from 'node:net';
import { schema } from '@supastack/db';
import { errors, WEBHOOK_EVENT_TYPES, type Action } from '@supastack/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { tryConsume } from '../services/oauth-register-bucket.js';
import { instanceOrg } from '../services/replication-store.js';
import * as store from '../services/webhook-store.js';

class WebhookError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const invalid = (message: string) => new WebhookError(400, 'validation_failed', message);
const endpointNotFound = () =>
  new WebhookError(404, 'endpoint_not_found', 'Webhook endpoint not found');
const deliveryNotFound = () =>
  new WebhookError(404, 'delivery_not_found', 'Webhook delivery not found');

// Syntax rules only. The check that counts is the worker's, at send time, on
// the address the name resolves to (`guarded-fetch.ts`).
function isAllowedUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    host.includes('.') &&
    isIP(host) === 0
  );
}

// headers the sender sets itself
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'user-agent',
  'webhook-id',
  'webhook-timestamp',
  'webhook-signature',
]);
const CustomHeaders = z
  .record(
    z
      .string()
      .max(1024)
      .regex(/^[^\r\n]*$/),
  )
  .refine(
    (headers) =>
      Object.keys(headers).length <= 20 &&
      Object.keys(headers).every(
        (name) =>
          /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && !RESERVED_HEADERS.has(name.toLowerCase()),
      ),
    'at most 20 headers; a name must be a valid header name the sender does not set itself',
  );
const Attributes = z.object({
  url: z
    .string()
    .max(2048)
    .refine(isAllowedUrl, 'must be an https URL with a public host name, without credentials'),
  enabled: z.boolean().optional(),
  description: z.string().max(512).nullable().optional(),
  event_types: z.array(z.object({ type: z.enum([...WEBHOOK_EVENT_TYPES, '*']) })).min(1),
  custom_headers: CustomHeaders.optional(),
  signing_secret: z.string().regex(/^(whsec_)?[A-Za-z0-9+/=]{16,128}$/),
});
const endpointBody = (attributes: z.ZodTypeAny) =>
  z.object({ data: z.object({ type: z.literal('endpoint'), attributes }) });
const CreateBody = endpointBody(Attributes);
const PatchBody = endpointBody(Attributes.partial());
const TestBody = z
  .object({
    data: z
      .object({
        type: z.literal('event'),
        attributes: z.object({ type: z.enum(WEBHOOK_EVENT_TYPES) }),
      })
      .optional(),
  })
  .nullish();

const COMPARE = { eq: '=', neq: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
const FILTERS: Record<string, { column: SQL; cast: (value: string) => unknown }> = {
  status: {
    column: sql`${schema.webhookDeliveries.status}`,
    cast: (v) => v,
  },
  response_code: {
    column: sql`${schema.webhookDeliveries.responseCode}`,
    cast: (v) => {
      if (!/^\d{1,3}$/.test(v)) throw invalid('response_code filter needs a number');
      return Number(v);
    },
  },
  attempt_timestamp: {
    column: sql`${schema.webhookDeliveries.attemptTimestamp}`,
    cast: (v) => {
      if (Number.isNaN(Date.parse(v))) throw invalid('attempt_timestamp filter needs a date');
      return new Date(v).toISOString();
    },
  },
  'event.type': {
    column: sql`${schema.webhookDeliveries.eventType}`,
    cast: (v) => v,
  },
};

/**
 * One `filter[<field>]` value, e.g. `eq(failure)`, `in(a,b)`,
 * `and(gte(200),lt(300))`. Values are always bound parameters.
 */
export function parseDeliveryFilter(field: string, input: string): SQL {
  const spec = FILTERS[field];
  if (!spec) throw invalid(`cannot filter on '${field}'`);
  const bad = () => invalid(`bad filter for '${field}'`);
  let i = 0;
  const expression = (): SQL => {
    const open = /^([a-z]+)\(/.exec(input.slice(i));
    if (!open) throw bad();
    i += open[0].length;
    const op = open[1]!;
    if (op === 'and' || op === 'or') {
      const parts = [expression()];
      while (input[i] === ',') {
        i += 1;
        parts.push(expression());
      }
      if (input[i] !== ')') throw bad();
      i += 1;
      return sql`(${sql.join(parts, op === 'and' ? sql` AND ` : sql` OR `)})`;
    }
    const close = input.indexOf(')', i);
    if (close < 0) throw bad();
    const values = input.slice(i, close).split(',').map(spec.cast);
    i = close + 1;
    if (op === 'in') {
      return sql`${spec.column} IN (${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )})`;
    }
    if (!(op in COMPARE) || values.length !== 1) throw bad();
    return sql`${spec.column} ${sql.raw(COMPARE[op as keyof typeof COMPARE])} ${values[0]}`;
  };
  const out = expression();
  if (i !== input.length) throw bad();
  return out;
}

const endpointResource = (e: store.Endpoint) => ({
  type: 'endpoint' as const,
  id: e.id,
  attributes: {
    id: e.id,
    url: e.url,
    enabled: e.enabled,
    description: e.description,
    event_types: e.eventTypes.map((type) => ({ type })),
    custom_headers: e.customHeaders,
    created_by: e.createdBy,
    created_at: e.createdAt.toISOString(),
  },
});
const deliveryResource = (d: store.Delivery) => ({
  type: 'delivery' as const,
  id: String(d.id),
  attributes: {
    id: String(d.id),
    event_id: d.eventId,
    status: d.status,
    response_code: d.responseCode,
    response_headers: d.responseHeaders,
    response_body: d.responseBody,
    error_code: d.errorCode,
    error_message: d.errorMessage,
    attempt_timestamp: d.attemptTimestamp.toISOString(),
    event: {
      type: d.eventType,
      payload: d.eventPayload,
      timestamp: d.eventTimestamp.toISOString(),
    },
  },
});
const ingress = (id: string) => ({ data: { type: 'ingress' as const, id } });

const toStoreInput = (a: Partial<z.infer<typeof Attributes>>): store.EndpointInput => ({
  url: a.url,
  enabled: a.enabled,
  description: a.description,
  eventTypes: a.event_types?.map((e) => e.type),
  customHeaders: a.custom_headers,
  signingSecret: a.signing_secret,
});
function parse<T extends z.ZodTypeAny>(shape: T, body: unknown): z.infer<T> {
  const result = shape.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw invalid(`${issue.path.slice(2).join('.') || 'body'}: ${issue.message}`);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Req = FastifyRequest<{
  Params: { scopeId: string; id: string };
  Querystring: Record<string, string | undefined>;
}>;

export const platformWebhooksRoutes: FastifyPluginAsync = async (app) => {
  // v2 error envelope: { error: { code, message } } with upstream's codes
  const CODES: Record<number, string> = {
    400: 'bad_request',
    401: 'unauthorized',
    403: 'forbidden',
    404: 'not_found',
  };
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err }, 'webhooks route failed');
      return reply
        .status(500)
        .send({ error: { code: 'internal_server_error', message: 'Internal Server Error' } });
    }
    const code = err instanceof WebhookError ? err.code : (CODES[status] ?? 'bad_request');
    return reply.status(status).send({ error: { code, message: err.message } });
  });

  for (const kind of ['projects', 'organizations'] as const) {
    const base = `/v2/${kind}/:scopeId/webhooks`;

    /** Authorize in the organization that owns the scope; returns the scope and the caller. */
    async function authorize(req: Req, action: Action) {
      const user = app.requireAuth(req);
      let scope: store.Scope;
      if (kind === 'organizations') {
        scope = { orgId: req.params.scopeId, ref: null };
      } else {
        const orgId = await instanceOrg(req.params.scopeId);
        if (!orgId) throw errors.notFound('project not found');
        scope = { orgId, ref: req.params.scopeId };
      }
      await app.authorizeOrg(req, action, scope.orgId);
      return { scope, user };
    }
    async function loadEndpoint(req: Req, action: Action) {
      const { scope } = await authorize(req, action);
      const endpoint = UUID.test(req.params.id)
        ? await store.getEndpoint(scope, req.params.id)
        : null;
      if (!endpoint) throw endpointNotFound();
      return { scope, endpoint };
    }
    /** Upstream allows 10 test or retry requests a minute; Studio's toast matches this message. */
    function limit(endpointId: string) {
      if (!tryConsume(`webhook:${endpointId}`, 10, 60_000).allowed) {
        throw new WebhookError(429, 'rate_limit_exceeded', 'Rate limit exceeded');
      }
    }

    app.get(`${base}/endpoints`, async (req: Req) => {
      const { scope } = await authorize(req, 'webhook.read');
      const limitRows = Math.min(Number(req.query['page[limit]']) || 100, 100);
      const offset = Math.max(Number(req.query['page[offset]']) || 0, 0);
      const rows = await store.listEndpoints(scope, limitRows, offset);
      return { data: rows.map(endpointResource), links: { prev: null, next: null } };
    });

    app.post(`${base}/endpoints`, async (req: Req, reply) => {
      const { scope, user } = await authorize(req, 'webhook.write');
      const { attributes } = parse(CreateBody, req.body).data;
      const endpoint = await store.createEndpoint(scope, user.email, {
        ...toStoreInput(attributes),
        url: attributes.url,
        eventTypes: attributes.event_types.map((e: { type: string }) => e.type),
        signingSecret: attributes.signing_secret,
      });
      return reply.status(201).send({ data: endpointResource(endpoint) });
    });

    app.get(`${base}/endpoints/:id`, async (req: Req) => {
      const { endpoint } = await loadEndpoint(req, 'webhook.read');
      return { data: endpointResource(endpoint) };
    });

    app.patch(`${base}/endpoints/:id`, async (req: Req) => {
      const { scope, endpoint } = await loadEndpoint(req, 'webhook.write');
      const { attributes } = parse(PatchBody, req.body).data;
      const updated = await store.updateEndpoint(scope, endpoint.id, toStoreInput(attributes));
      if (!updated) throw endpointNotFound();
      return { data: endpointResource(updated) };
    });

    app.delete(`${base}/endpoints/:id`, async (req: Req) => {
      const { scope, endpoint } = await loadEndpoint(req, 'webhook.write');
      await store.deleteEndpoint(scope, endpoint.id);
      return { data: endpointResource(endpoint) };
    });

    app.get(`${base}/endpoints/:id/deliveries`, async (req: Req) => {
      const { endpoint } = await loadEndpoint(req, 'webhook.read');
      const after = req.query['page[after]'];
      if (after !== undefined && !/^\d{1,15}$/.test(after)) {
        throw new WebhookError(
          400,
          'pagination_cursor_invalid',
          'page[after] is not a delivery id',
        );
      }
      const filters = Object.entries(req.query).flatMap(([key, value]) => {
        const field = /^filter\[(.+)\]$/.exec(key)?.[1];
        return field && value ? [parseDeliveryFilter(field, value)] : [];
      });
      const rows = await store.listDeliveries(endpoint.id, {
        size: Math.min(Math.max(Number(req.query['page[size]']) || 25, 1), 100),
        after: after === undefined ? undefined : Number(after),
        filters,
      });
      return { data: rows.map(deliveryResource), links: { prev: null, next: null } };
    });

    app.post(`${base}/endpoints/:id/test`, async (req: Req, reply) => {
      const { scope, endpoint } = await loadEndpoint(req, 'webhook.write');
      const wanted = parse(TestBody, req.body)?.data?.attributes.type;
      if (!endpoint.enabled) {
        throw new WebhookError(400, 'endpoint_disabled', 'Webhook endpoint is disabled');
      }
      const all = endpoint.eventTypes.includes('*');
      if (wanted && !all && !endpoint.eventTypes.includes(wanted)) {
        throw new WebhookError(
          400,
          'endpoint_event_type_not_subscribed',
          'Webhook endpoint is not subscribed to this event type',
        );
      }
      limit(endpoint.id);
      const type = wanted ?? endpoint.eventTypes.find((t) => t !== '*') ?? WEBHOOK_EVENT_TYPES[0];
      const eventId = await store.queueDelivery(endpoint.id, {
        type,
        payload: { organization_slug: scope.orgId, project_ref: scope.ref, is_test: true },
      });
      return reply.status(201).send(ingress(eventId));
    });

    async function loadDelivery(req: Req, action: Action) {
      const { scope } = await authorize(req, action);
      const delivery = /^\d{1,15}$/.test(req.params.id)
        ? await store.getDelivery(scope, Number(req.params.id))
        : null;
      if (!delivery) throw deliveryNotFound();
      return delivery;
    }

    app.get(`${base}/deliveries/:id`, async (req: Req) => {
      return { data: deliveryResource(await loadDelivery(req, 'webhook.read')) };
    });

    // a retry is a new delivery row for the same event
    app.post(`${base}/deliveries/:id/retry`, async (req: Req, reply) => {
      const delivery = await loadDelivery(req, 'webhook.write');
      limit(delivery.endpointId);
      await store.cancelAutoRetry(delivery.id);
      const eventId = await store.queueDelivery(delivery.endpointId, {
        id: delivery.eventId,
        type: delivery.eventType,
        payload: delivery.eventPayload,
        timestamp: delivery.eventTimestamp,
      });
      return reply.status(201).send(ingress(eventId));
    });
  }
};
