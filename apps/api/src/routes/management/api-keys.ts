/**
 * Per-project API keys (upstream Management API, `/v1/projects/:ref/api-keys*`).
 *
 * Spec: contracts/management-api.yaml `operationId: listApiKeys`.
 * Decrypts the instance's encryptedSecrets blob to surface the legacy
 * HS256-signed anon and service_role keys. The CLI calls the list for
 * `supabase projects api-keys` and during a few link-time flows.
 *
 * A project has exactly these two legacy keys; each key's id is its name, as in
 * upstream's self-hosted Studio. Publishable/secret keys are not issued here:
 * the per-project gateway accepts at most one of each, fixed at container start,
 * and the legacy keys cannot be switched off (the platform's own calls into a
 * project use them). So `POST …/api-keys` and `PUT …/api-keys/legacy` stay on
 * the /v1 catch-all (501), and the dashboard's controls for them are disabled
 * (NOT_SERVED in services/fga-permissions.ts).
 */
import type { FastifyPluginAsync } from 'fastify';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import type { ApiKey } from '@supastack/shared';
import { ManagementApiError } from '../../plugins/mgmt-api-errors.js';
import { getProjectByRef } from '../../services/project-store.js';
import { instanceApiKeys } from '../../services/mgmt-api-mapping.js';
import type { InstanceSecrets } from '../../services/instance-secrets.js';

export const apiKeysRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { ref: string } }>(
    '/projects/:ref/api-keys',
    async (req): Promise<ApiKey[]> => {
      const user = app.requireAuth(req);
      const row = await getProjectByRef(user.id, req.params.ref);
      if (!row) {
        throw new ManagementApiError(404, 'Project not found', 'not_found', {
          ref: req.params.ref,
        });
      }
      const secrets = decryptJson<InstanceSecrets>(row.encryptedSecrets, loadMasterKey());
      return instanceApiKeys(secrets);
    },
  );

  // `v1-get-project-api-key`. Upstream's `reveal` only masks `secret`-type keys;
  // legacy keys come back whole either way, as they do from the list above.
  app.get<{ Params: { ref: string; id: string }; Querystring: { reveal?: string } }>(
    '/projects/:ref/api-keys/:id',
    async (req): Promise<ApiKey> => {
      const user = app.requireAuth(req);
      const row = await getProjectByRef(user.id, req.params.ref);
      if (!row)
        throw new ManagementApiError(404, 'Project not found', 'not_found', {
          ref: req.params.ref,
        });
      await app.authorizeOrg(req, 'instance.reveal-credentials', row.orgId);
      const secrets = decryptJson<InstanceSecrets>(row.encryptedSecrets, loadMasterKey());
      const key = instanceApiKeys(secrets).find((k) => k.id === req.params.id);
      if (!key)
        throw new ManagementApiError(404, 'API key not found', 'not_found', { id: req.params.id });
      return key;
    },
  );

  app.delete<{ Params: { ref: string; id: string } }>(
    '/projects/:ref/api-keys/:id',
    async (req) => {
      const user = app.requireAuth(req);
      const row = await getProjectByRef(user.id, req.params.ref);
      if (!row)
        throw new ManagementApiError(404, 'Project not found', 'not_found', {
          ref: req.params.ref,
        });
      throw new ManagementApiError(404, 'API key not found', 'not_found', { id: req.params.id });
    },
  );

  app.patch<{ Params: { ref: string; id: string } }>('/projects/:ref/api-keys/:id', async (req) => {
    const user = app.requireAuth(req);
    const row = await getProjectByRef(user.id, req.params.ref);
    if (!row)
      throw new ManagementApiError(404, 'Project not found', 'not_found', { ref: req.params.ref });
    throw new ManagementApiError(404, 'API key not found', 'not_found', { id: req.params.id });
  });
};
