/**
 * Per-project API keys (upstream Management API, `/v1/projects/:ref/api-keys*`),
 * driven by Studio's Project Settings > API Keys page and the CLI.
 *
 * Every project has its two legacy keys (anon, service_role), answered from
 * the instance's encrypted secrets; each one's id is its name, as in upstream's
 * self-hosted Studio. Projects created with a gateway key can also have
 * publishable and secret keys (services/api-key-store.ts), which the project's
 * gateway swaps for internal JWTs. The legacy keys cannot be switched off yet:
 * the platform's own calls into a project use the legacy service key.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import {
  API_KEY_TYPES,
  ApiKeyDescriptionSchema,
  ApiKeyNameSchema,
  type ApiKey,
  type Action,
} from '@supastack/shared';
import { ManagementApiError } from '../../plugins/mgmt-api-errors.js';
import { getProjectByRef } from '../../services/project-store.js';
import { instanceApiKeys } from '../../services/mgmt-api-mapping.js';
import type { InstanceSecrets } from '../../services/instance-secrets.js';
import {
  SECRET_JWT_TEMPLATE,
  getApiKey,
  listApiKeys,
  toApiKeyResponse,
  updateApiKey,
  writeApiKey,
  type ApiKeyResponse,
} from '../../services/api-key-store.js';

type RefP = { Params: { ref: string }; Querystring: { reveal?: string } };
type KeyP = { Params: { ref: string; id: string }; Querystring: { reveal?: string } };

const Template = z.record(z.unknown()).nullish();
// Upstream `CreateApiKeyBody`; name rules as Studio's create dialog.
const CreateBody = z.object({
  type: z.enum(API_KEY_TYPES),
  name: ApiKeyNameSchema,
  description: ApiKeyDescriptionSchema.nullish(),
  secret_jwt_template: Template,
});
// Upstream `UpdateApiKeyBody`.
const UpdateBody = z.object({
  name: ApiKeyNameSchema.optional(),
  description: ApiKeyDescriptionSchema.nullish(),
  secret_jwt_template: Template,
});

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) return parsed.data;
  const details: Record<string, string> = {};
  for (const issue of parsed.error.issues) details[issue.path.join('.') || '_root'] = issue.message;
  throw new ManagementApiError(400, 'Validation failed', 'validation_failed', details);
}

/** A secret key acts as service_role and nothing else; a publishable key carries no template. */
function checkTemplate(type: string, template: Record<string, unknown> | null | undefined): void {
  if (template === null || template === undefined) return;
  const serviceRole =
    Object.keys(template).length === 1 && template.role === SECRET_JWT_TEMPLATE.role;
  if (type === 'secret' && serviceRole) return;
  throw new ManagementApiError(
    400,
    type === 'secret'
      ? 'secret_jwt_template can only be {"role":"service_role"} on this platform.'
      : 'A publishable key has no secret_jwt_template.',
    'validation_failed',
    { secret_jwt_template: 'unsupported' },
  );
}

const notFound = (id: string) =>
  new ManagementApiError(404, 'API key not found', 'not_found', { id });

export const apiKeysRoutes: FastifyPluginAsync = async (app) => {
  async function project(req: FastifyRequest, ref: string, action?: Action) {
    const user = app.requireAuth(req);
    const row = await getProjectByRef(user.id, ref);
    if (!row) throw new ManagementApiError(404, 'Project not found', 'not_found', { ref });
    if (action) await app.authorizeOrg(req, action, row.orgId);
    const secrets = decryptJson<InstanceSecrets>(row.encryptedSecrets, loadMasterKey());
    return { row, secrets };
  }

  /** `reveal=true` shows secret keys whole, for a caller who may see credentials. */
  async function reveals(req: FastifyRequest<{ Querystring: { reveal?: string } }>, orgId: string) {
    if (req.query.reveal !== 'true') return false;
    return app.authorizeOrg(req, 'instance.reveal-credentials', orgId).then(
      () => true,
      () => false,
    );
  }

  app.get<RefP>('/projects/:ref/api-keys', async (req): Promise<(ApiKey | ApiKeyResponse)[]> => {
    const { row, secrets } = await project(req, req.params.ref);
    const reveal = await reveals(req, row.orgId);
    const stored = await listApiKeys(row.ref);
    return [...instanceApiKeys(secrets), ...stored.map((k) => toApiKeyResponse(k, reveal))];
  });

  app.post<RefP>('/projects/:ref/api-keys', async (req, reply): Promise<ApiKeyResponse> => {
    const { row, secrets } = await project(req, req.params.ref, 'api_keys.write');
    const body = parse(CreateBody, req.body);
    checkTemplate(body.type, body.secret_jwt_template);
    const key = await writeApiKey(
      { ref: row.ref, hasGatewayKey: Boolean(secrets.gateway) },
      {
        kind: 'create',
        type: body.type,
        name: body.name,
        description: body.description ?? null,
      },
    );
    reply.status(201);
    return toApiKeyResponse(key, await reveals(req, row.orgId));
  });

  // Upstream's `LegacyApiKeysResponse`: the legacy keys are always on here.
  app.get<RefP>('/projects/:ref/api-keys/legacy', async (req) => {
    await project(req, req.params.ref);
    return { enabled: true };
  });

  app.put<{ Params: { ref: string }; Querystring: { enabled?: string } }>(
    '/projects/:ref/api-keys/legacy',
    async (req) => {
      await project(req, req.params.ref, 'api_keys.write');
      if (req.query.enabled === 'true') return { enabled: true };
      if (req.query.enabled === 'false') {
        throw new ManagementApiError(
          400,
          "The legacy API keys cannot be turned off on this platform yet: the platform's own calls into a project use the legacy service key.",
          'not_supported',
          {},
        );
      }
      throw new ManagementApiError(400, 'Validation failed', 'validation_failed', {
        enabled: 'must be true or false',
      });
    },
  );

  // `v1-get-project-api-key`. `reveal` masks secret keys only; legacy keys
  // come back whole either way, as they do from the list.
  app.get<KeyP>('/projects/:ref/api-keys/:id', async (req): Promise<ApiKey | ApiKeyResponse> => {
    const { row, secrets } = await project(req, req.params.ref, 'instance.reveal-credentials');
    const legacy = instanceApiKeys(secrets).find((k) => k.id === req.params.id);
    if (legacy) return legacy;
    const key = await getApiKey(row.ref, req.params.id);
    if (!key) throw notFound(req.params.id);
    return toApiKeyResponse(key, req.query.reveal === 'true');
  });

  app.patch<KeyP>('/projects/:ref/api-keys/:id', async (req): Promise<ApiKeyResponse> => {
    const { row } = await project(req, req.params.ref, 'api_keys.write');
    const body = parse(UpdateBody, req.body);
    const current = await getApiKey(row.ref, req.params.id);
    if (!current) throw notFound(req.params.id);
    checkTemplate(current.type, body.secret_jwt_template);
    const patch: { name?: string; description?: string | null } = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    const key = await updateApiKey(row.ref, req.params.id, patch);
    if (!key) throw notFound(req.params.id);
    return toApiKeyResponse(key, await reveals(req, row.orgId));
  });

  app.delete<KeyP>('/projects/:ref/api-keys/:id', async (req): Promise<ApiKeyResponse> => {
    const { row, secrets } = await project(req, req.params.ref, 'api_keys.write');
    // the legacy keys are not deleted this way (they cannot be turned off yet)
    if (instanceApiKeys(secrets).some((k) => k.id === req.params.id)) throw notFound(req.params.id);
    const key = await writeApiKey(
      { ref: row.ref, hasGatewayKey: Boolean(secrets.gateway) },
      { kind: 'delete', id: req.params.id },
    );
    return toApiKeyResponse(key, await reveals(req, row.orgId));
  });
};
