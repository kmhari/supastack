/**
 * GET /v1/projects/:ref/analytics/endpoints/logs.all
 *
 * The Management API retired this route (`v1-get-project-logs-all` declares
 * 401, 403, 410 and 429 only). Logs are read with ClickHouse SQL through
 * `/v1/projects/:ref/analytics/endpoints/logs` (routes/platform-telemetry.ts).
 */
import type { FastifyPluginAsync } from 'fastify';

import { ManagementApiError } from '../../plugins/mgmt-api-errors.js';

export const logsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { ref: string } }>(
    '/projects/:ref/analytics/endpoints/logs.all',
    async (req) => {
      app.requireAuth(req);
      throw new ManagementApiError(
        410,
        `This endpoint is gone. Query logs at /v1/projects/${req.params.ref}/analytics/endpoints/logs`,
        'gone',
      );
    },
  );
};
