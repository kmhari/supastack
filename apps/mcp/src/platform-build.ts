/**
 * Build the MCP server for one user: upstream `@supabase/mcp-server-supabase`
 * AS-IS, pointed at supastack's management API and limited to what that api
 * answers.
 *
 * - `FEATURES` leaves out whole tool groups we do not serve: branching,
 *   notebooks (`/v2/projects/{ref}/notebooks`) and feedback (it reports to
 *   Supabase, not to this deployment).
 * - `HIDDEN_TOOLS` are single tools inside a kept group whose API path we do
 *   not answer. They are dropped from `tools/list` and refused on `tools/call`.
 *   Deleting the platform method instead is not an option: the upstream server
 *   binds every method of a group it registers and throws when one is missing.
 */
import { ProtocolError, type Server } from '@modelcontextprotocol/server';
import { createSupabaseMcpServer } from '@supabase/mcp-server-supabase';
import { createSupabaseApiPlatform } from '@supabase/mcp-server-supabase/platform/api';

export const FEATURES = [
  'docs',
  'account',
  'database',
  'debugging',
  'development',
  'functions',
  'storage',
];

export const HIDDEN_TOOLS = new Set([
  // account: projects are created in the dashboard; there is no cost to confirm
  'create_project',
  'get_cost',
  'confirm_cost',
  // debugging: no /v1/projects/{ref}/advisors/* here
  'get_advisors',
  'get_issues',
  // storage: bucket listing only
  'get_storage_config',
  'update_storage_config',
]);

export interface BuildServerArgs {
  accessToken: string;
  apiUrl: string;
}

export function buildServer(args: BuildServerArgs): Server {
  const server = createSupabaseMcpServer({
    platform: createSupabaseApiPlatform({ accessToken: args.accessToken, apiUrl: args.apiUrl }),
    features: FEATURES,
  });

  server.use('tools/list', async (req, ctx, next) => {
    const result = (await next(req, ctx)) as { tools?: { name: string }[] };
    return { ...result, tools: (result.tools ?? []).filter((t) => !HIDDEN_TOOLS.has(t.name)) };
  });
  server.use('tools/call', async (req, ctx, next) => {
    const name = (req.params as { name?: unknown } | undefined)?.name;
    if (typeof name === 'string' && HIDDEN_TOOLS.has(name)) {
      // -32602 Invalid Params: what the SDK answers for an unknown tool name
      throw new ProtocolError(-32602, `Tool ${name} is not available on this deployment`);
    }
    return next(req, ctx);
  });

  return server;
}
