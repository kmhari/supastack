import { createMcpHandler } from '@modelcontextprotocol/server';
import { createToolSchemas, CURRENT_FEATURE_GROUPS } from '@supabase/mcp-server-supabase';
import { describe, expect, it } from 'vitest';

import { buildServer, FEATURES, HIDDEN_TOOLS } from '../src/platform-build.js';

/**
 * Drives the real upstream server the way an MCP client does (JSON-RPC over the
 * SDK's HTTP handler), so an upstream rename or a new tool shows up here.
 * No request leaves the process: tools/list and a refused tools/call never
 * reach the platform.
 */
const handler = createMcpHandler(() =>
  buildServer({ accessToken: 'sbp_test_token', apiUrl: 'http://test:3001' }),
);

async function rpc(method: string, params?: unknown) {
  const res = await handler.fetch(
    new Request('http://test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  const text = await res.text();
  // the stateless leg answers either plain JSON or one SSE `data:` frame
  const frame = text.split('\n').find((l) => l.startsWith('data:'));
  const json = frame ? frame.slice(5) : text;
  return JSON.parse(json) as {
    result?: { tools?: { name: string }[] };
    error?: { code: number; message: string };
  };
}

describe('buildServer — tools/list', () => {
  it('offers the tools our api answers', async () => {
    const names = ((await rpc('tools/list')).result?.tools ?? []).map((t) => t.name);
    for (const tool of [
      'list_projects',
      'get_project',
      'execute_sql',
      'list_tables',
      'apply_migration',
      'query_logs',
      'generate_typescript_types',
      'list_edge_functions',
      'deploy_edge_function',
      'list_storage_buckets',
      'search_docs',
    ]) {
      expect(names, tool).toContain(tool);
    }
  });

  it('offers no hidden tool and nothing from a group we leave out', async () => {
    const names = ((await rpc('tools/list')).result?.tools ?? []).map((t) => t.name);
    expect(names.length).toBeGreaterThan(0);
    for (const tool of HIDDEN_TOOLS) expect(names, tool).not.toContain(tool);
    for (const tool of [
      'create_branch',
      'list_branches',
      'create_notebook',
      'list_notebooks',
      'submit_feedback',
      'delete_feedback',
    ]) {
      expect(names, tool).not.toContain(tool);
    }
  });
});

describe('buildServer — tools/call', () => {
  it('refuses a hidden tool before it reaches the platform', async () => {
    for (const name of HIDDEN_TOOLS) {
      const res = await rpc('tools/call', { name, arguments: { project_id: 'abc' } });
      expect(res.result, name).toBeUndefined();
      expect(res.error?.code, name).toBe(-32602);
      expect(res.error?.message, name).toContain('not available on this deployment');
    }
  });
});

describe('upstream drift guards', () => {
  it('every hidden tool still exists upstream — otherwise the entry is dead', () => {
    const upstream = Object.keys(createToolSchemas());
    for (const tool of HIDDEN_TOOLS) expect(upstream, tool).toContain(tool);
  });

  it('every feature group we ask for is one upstream knows', () => {
    for (const feature of FEATURES) expect(CURRENT_FEATURE_GROUPS, feature).toContain(feature);
  });
});
