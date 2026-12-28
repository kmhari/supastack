/**
 * Postgrest config endpoints — `GET/PATCH /v1/projects/:ref/postgrest`.
 *
 * Powers `supabase postgres-config get/update` (feature 009 US2).
 *
 * Spec: specs/009-runtime-config-tunables/spec.md FR-001, FR-002, FR-008.
 * Contract: specs/009-runtime-config-tunables/contracts/postgrest-config.md
 */
import type { FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { db, schema } from '@supastack/db';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import { ManagementApiError } from '../../plugins/mgmt-api-errors.js';
import { getProjectByRef } from '../../services/project-store.js';
import { getConfig, patchConfig } from '../../services/runtime-config-store.js';

export const postgrestConfigRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { ref: string } }>('/projects/:ref/postgrest', async (req) => {
    const user = app.requireAuth(req);
    const inst = await getProjectByRef(user.id, req.params.ref);
    if (!inst) {
      throw new ManagementApiError(404, 'Project not found', 'not_found', {
        ref: req.params.ref,
      });
    }
    await app.authorizeOrg(req, 'data_api_config.read', inst.orgId);
    const config = await getConfig(req.params.ref, 'postgrest');
    // Inject jwt_secret from encryptedSecrets — PostgrestConfigWithJWTSecretResponse
    const [row] = await db()
      .select({ encryptedSecrets: schema.supabaseInstances.encryptedSecrets })
      .from(schema.supabaseInstances)
      .where(eq(schema.supabaseInstances.ref, req.params.ref))
      .limit(1);
    const secrets = row?.encryptedSecrets
      ? (decryptJson(row.encryptedSecrets, loadMasterKey()) as { jwtSecret?: string })
      : {};
    return {
      // upstream requires these; supastack does not manage the pool lifetimes
      db_pool_acquisition_timeout: null,
      db_pool_max_lifetime: null,
      db_pool_max_idletime: null,
      ...config,
      jwt_secret: secrets.jwtSecret ?? '',
    };
  });

  app.patch<{ Params: { ref: string }; Body: unknown }>('/projects/:ref/postgrest', async (req) => {
    const user = app.requireAuth(req);
    const inst = await getProjectByRef(user.id, req.params.ref);
    if (!inst) {
      throw new ManagementApiError(404, 'Project not found', 'not_found', {
        ref: req.params.ref,
      });
    }
    await app.authorizeOrg(req, 'data_api_config.write', inst.orgId); // SEC-002
    if (inst.status !== 'running') {
      throw new ManagementApiError(
        409,
        `Project ${req.params.ref} is ${inst.status}; runtime config can only be updated while running.`,
        'project_not_running',
        { ref: req.params.ref, status: inst.status },
      );
    }
    return patchConfig(req.params.ref, 'postgrest', req.body ?? {}, { userId: user.id });
  });
};
