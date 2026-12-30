/**
 * What Studio's scoped-token form reads to show which endpoints a permission
 * unlocks. Its server fetches three documents from `NEXT_PUBLIC_API_DOMAIN`
 * (set to this api in infra/docker-compose.yml; unset, it asks Supabase Cloud):
 *
 *   GET /api/v1-json, /api/v2-json   OpenAPI with `x-fga-permissions` per operation
 *   GET /platform/mcp-tools-permissions   MCP tool -> permission groups
 *
 * The two specs list only the routes this api serves and maps to permission
 * ids, which is exactly what a scoped token can call. Public, as on Cloud:
 * route names and permission ids, nothing per user.
 */
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { requiredPermissions } from '../services/credential-scope.js';

type Operation = { 'x-fga-permissions': readonly (readonly string[])[] };
type Paths = Record<string, Record<string, Operation>>;

const plugin: FastifyPluginAsync = async (app) => {
  const paths: Record<'v1' | 'v2', Paths> = { v1: {}, v2: {} };
  app.addHook('onRoute', (route) => {
    const version = /^\/(v1|v2)\//.exec(route.url)?.[1] as 'v1' | 'v2' | undefined;
    if (!version) return;
    for (const method of [route.method].flat()) {
      const groups = method === 'HEAD' ? undefined : requiredPermissions(method, route.url);
      if (!groups) continue;
      const path = route.url.replace(/:(\w+)/g, '{$1}');
      (paths[version][path] ??= {})[method.toLowerCase()] = { 'x-fga-permissions': groups };
    }
  });

  for (const version of ['v1', 'v2'] as const) {
    app.get(`/api/${version}-json`, async () => ({
      openapi: '3.0.0',
      info: { title: `Supastack Management API (${version})`, version: '1.0.0' },
      paths: paths[version],
    }));
  }

  // shortcut: no tool list. The hosted MCP takes browser sign-in tokens, not
  // access tokens, so a scoped token is never used there. Fill this in when
  // MCP sign-in can carry permissions.
  app.get('/platform/mcp-tools-permissions', async () => ({}));
};

// fp + registered before the route plugins, so `onRoute` sees every route.
export const permissionSpecRoutes = fp(plugin);
