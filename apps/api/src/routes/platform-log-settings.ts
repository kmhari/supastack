/**
 * Log volume control: Studio's Project Settings > General > Logs
 * (`enableLogVolumeControls`). The mode is stored on the project and applied
 * by the worker, which rewrites the project's vector config (`log-settings`
 * lifecycle job). These explicit routes win over the analytics wildcard proxy.
 */
import { errors, LOG_DEBUG_MODES, type Action } from '@supastack/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getLogSettings, setLogDebugMode } from '../services/log-settings.js';
import { audit } from '../services/replication-store.js';

type Ref = { Params: { ref: string } };
const Body = z.object({ debug_mode: z.enum(LOG_DEBUG_MODES).optional() });

export const platformLogSettingsRoutes: FastifyPluginAsync = async (app) => {
  async function load(req: FastifyRequest<Ref>, action: Action) {
    const user = app.requireAuth(req);
    const settings = await getLogSettings(req.params.ref);
    if (!settings) throw errors.notFound('project not found');
    await app.authorizeOrg(req, action, settings.orgId);
    return { user, mode: settings.mode };
  }

  app.get<Ref>('/platform/projects/:ref/analytics/log-settings', async (req) => {
    const { mode } = await load(req, 'log_config.read');
    return { debug_mode: mode };
  });

  app.patch<Ref>('/platform/projects/:ref/analytics/log-settings', async (req) => {
    const { user, mode } = await load(req, 'log_config.write');
    const body = Body.safeParse(req.body);
    if (!body.success) throw errors.invalidInput('debug_mode must be "all" or "errors_only"');
    const wanted = body.data.debug_mode;
    if (!wanted || wanted === mode) return { debug_mode: mode };
    await setLogDebugMode(req.params.ref, wanted);
    await audit(user.id, 'log_config.update', req.params.ref, { debug_mode: wanted });
    return { debug_mode: wanted };
  });
};
