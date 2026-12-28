/**
 * JWT signing keys (upstream Management API, `/v1/projects/:ref/config/auth/signing-keys*`),
 * driven by Studio's Project Settings > JWT Keys page.
 *
 * A project that never changed its keys has no rows and one key: its original
 * HS256 secret, id = the project ref, answered from the instance's secrets
 * exactly as before. Writes go through services/signing-key-store.ts, which
 * documents what a response says while the project's services take new keys.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { decryptJson, loadMasterKey } from '@supastack/crypto';
import { SIGNING_KEY_ALGORITHMS, SIGNING_KEY_STATUSES } from '@supastack/shared';
import { ManagementApiError } from '../../plugins/mgmt-api-errors.js';
import { getProjectByRef } from '../../services/project-store.js';
import {
  listAppliedSigningKeys,
  toSigningKeyResponse,
  writeSigningKeys,
  type SigningKeyResponse,
} from '../../services/signing-key-store.js';

type RefP = { Params: { ref: string } };
type KeyP = { Params: { ref: string; id: string } };

// Upstream `CreateSigningKeyBody`; Studio sends no private_jwk for a generated key.
const CreateBody = z.object({
  algorithm: z.enum(SIGNING_KEY_ALGORITHMS),
  status: z.enum(['in_use', 'standby']).default('standby'),
  private_jwk: z.record(z.unknown()).nullish(),
});
// Upstream `UpdateSigningKeyBody`.
const UpdateBody = z.object({ status: z.enum(SIGNING_KEY_STATUSES) });

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) return parsed.data;
  const details: Record<string, string> = {};
  for (const issue of parsed.error.issues) details[issue.path.join('.') || '_root'] = issue.message;
  throw new ManagementApiError(400, 'Validation failed', 'validation_failed', details);
}

export const signingKeysRoutes: FastifyPluginAsync = async (app) => {
  async function project(
    req: FastifyRequest,
    ref: string,
    action: 'signing_keys.read' | 'signing_keys.write',
  ) {
    const user = app.requireAuth(req);
    const row = await getProjectByRef(user.id, ref);
    if (!row) throw new ManagementApiError(404, 'Project not found', 'not_found', { ref });
    await app.authorizeOrg(req, action, row.orgId);
    return row;
  }

  type Project = Awaited<ReturnType<typeof project>>;
  // The original secret as a key, for a project with no rows.
  const legacyKey = (row: Project): SigningKeyResponse => ({
    id: row.ref,
    algorithm: 'HS256',
    status: 'in_use',
    public_jwk: null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  });
  const jwtSecret = (row: Project) =>
    (decryptJson(row.encryptedSecrets, loadMasterKey()) as { jwtSecret: string }).jwtSecret;

  app.get<RefP>('/projects/:ref/config/auth/signing-keys', async (req) => {
    const row = await project(req, req.params.ref, 'signing_keys.read');
    const keys = await listAppliedSigningKeys(row.ref);
    if (keys.length > 0) return { keys: keys.map(toSigningKeyResponse) };
    return {
      // the older answer, kept for a project that never changed its keys
      signing_keys: [{ algorithm: 'HS256', status: 'active', secret: jwtSecret(row) }],
      keys: [legacyKey(row)],
    };
  });

  // Upstream's `SigningKeyResponse`: ONE key object. `secret` is our addition.
  // Never 404s: the original secret is always a key here, so Studio shows the
  // key table rather than its "migrate the JWT secret" banner.
  app.get<RefP>('/projects/:ref/config/auth/signing-keys/legacy', async (req) => {
    const row = await project(req, req.params.ref, 'signing_keys.read');
    const stored = (await listAppliedSigningKeys(row.ref)).find((k) => k.id === row.ref);
    return {
      ...(stored ? toSigningKeyResponse(stored) : legacyKey(row)),
      secret: jwtSecret(row),
    };
  });

  app.get<KeyP>('/projects/:ref/config/auth/signing-keys/:id', async (req) => {
    const row = await project(req, req.params.ref, 'signing_keys.read');
    const keys = await listAppliedSigningKeys(row.ref);
    const found =
      keys.length > 0
        ? keys.map(toSigningKeyResponse).find((k) => k.id === req.params.id)
        : [legacyKey(row)].find((k) => k.id === req.params.id);
    if (!found) throw new ManagementApiError(404, 'Signing key not found', 'not_found', {});
    return found;
  });

  app.post<RefP>('/projects/:ref/config/auth/signing-keys', async (req, reply) => {
    const row = await project(req, req.params.ref, 'signing_keys.write');
    const body = parse(CreateBody, req.body);
    // Storage and Realtime check HS256 only against the project's own secret,
    // and EdDSA has not been run against the project's services.
    if (body.algorithm === 'HS256' || body.algorithm === 'EdDSA') {
      throw new ManagementApiError(
        400,
        `${body.algorithm} signing keys are not supported on this platform yet; use ES256 or RS256.`,
        'validation_failed',
        { algorithm: 'unsupported' },
      );
    }
    const key = await writeSigningKeys(row, {
      kind: 'create',
      algorithm: body.algorithm,
      status: body.status,
      privateJwk: body.private_jwk,
    });
    return reply.status(201).send(key);
  });

  // Store the original secret as a key row. Idempotent.
  app.post<RefP>('/projects/:ref/config/auth/signing-keys/legacy', async (req, reply) => {
    const row = await project(req, req.params.ref, 'signing_keys.write');
    return reply.status(201).send(await writeSigningKeys(row, { kind: 'legacy' }));
  });

  app.patch<KeyP>('/projects/:ref/config/auth/signing-keys/:id', async (req) => {
    const row = await project(req, req.params.ref, 'signing_keys.write');
    const { status } = parse(UpdateBody, req.body);
    return writeSigningKeys(row, { kind: 'update', id: req.params.id, status });
  });

  app.delete<KeyP>('/projects/:ref/config/auth/signing-keys/:id', async (req) => {
    const row = await project(req, req.params.ref, 'signing_keys.write');
    return writeSigningKeys(row, { kind: 'delete', id: req.params.id });
  });
};
