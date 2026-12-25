#!/usr/bin/env node
// api-contract-diff.mjs — what a Studio upgrade would demand of our api.
//
// The two source patches are ~106 lines. The real coupling to upstream is that
// a rebuilt Studio bundle calls whatever upstream Studio now calls, and supastack's
// api has to answer it: 333 `/platform/*` paths, none of which we control.
//
// Upstream's generated `packages/api-types/types/*.d.ts` are the contracts Studio
// is typed against, so diffing them between the commit our current image was built
// from and upstream head tells us exactly which endpoints a sync would move under
// us — before we build the image, not after an operator hits a 404.
//
// Three surfaces are compared: platform, v1 and v2. Upstream renames these files
// as the surface grows, so each surface resolves its filename per ref.
//
// Usage:
//   node scripts/studio-sync/api-contract-diff.mjs <supabase-checkout-dir> [options]
//
//   --base <ref>     contract our current Studio was built against
//                    (default: merge-base of upstream master and the patch branch)
//   --head <ref>     contract we would move to (default: upstream master)
//   --api-dir <dir>  supastack api routes (default: ./apps/api/src/routes)
//   --json           emit machine-readable findings instead of the report
//   --probe <url>    also GET every implemented route on a running api and check
//                    its JSON against head. Read-only. Needs SUPASTACK_PROBE_TOKEN
//                    in the environment, plus --ref <project> and --org <slug> to
//                    fill `{ref}` and `{slug}`; routes with other params are skipped.
//
// Exit: 0 no actionable drift | 1 endpoints we implement moved, or a probed
//       response does not match upstream | 2 usage error

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import ts from 'typescript';

const UPSTREAM_REPO = 'supabase/supabase';
const FORK_REPO = 'kmhari/supabase';
const PATCH_BRANCH = 'supastack-studio';
const MAIN_BRANCH = 'master';

const argv = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--json') opts.json = true;
  else if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
  else positional.push(argv[i]);
}

const dir = positional[0] ?? process.env.SUPABASE_FORK_DIR;
if (!dir) {
  console.error(`usage: ${process.argv[1]} <supabase-checkout-dir> [--base <ref>] [--head <ref>]`);
  process.exit(2);
}

function git(args, { allowFail = false, quiet = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
      // Probing for a file that may not exist at a ref is a normal outcome here,
      // so keep git's `fatal: path ... does not exist` off the operator's screen.
      stdio: quiet ? ['ignore', 'pipe', 'ignore'] : undefined,
    });
  } catch (err) {
    if (allowFail) return null;
    console.error(`FATAL: git ${args.join(' ')} failed in ${dir}\n${err.stderr ?? err.message}`);
    process.exit(2);
  }
}

function remoteFor(slug) {
  for (const line of git(['remote', '-v']).split('\n')) {
    const [name, url, kind] = line.split(/\s+/);
    if (kind === '(fetch)' && url && new RegExp(`${slug.replace('/', '\\/')}(\\.git)?$`).test(url))
      return name;
  }
  return null;
}

const upstreamRemote = remoteFor(UPSTREAM_REPO) ?? 'origin';
const forkRemote = remoteFor(FORK_REPO);

const head = opts.head ?? `${upstreamRemote}/${MAIN_BRANCH}`;
const base =
  opts.base ??
  (forkRemote
    ? git(['merge-base', head, `${forkRemote}/${PATCH_BRANCH}`], { allowFail: true })?.trim()
    : null) ??
  null;

if (!base) {
  console.error('FATAL: could not determine --base (fetch the fork, or pass --base <ref>)');
  process.exit(2);
}

// ------------------------------------------------- parse the generated contract

// Upstream renames the generated type files as the API surface grows: at
// 628c7e08d6 ("Add generation for v2 APIs") `api.d.ts` became `api-v1.d.ts`
// alongside a new `api-v2.d.ts`. base and head therefore straddle the rename,
// and a single hard-coded filename makes this whole tool exit 2. Each surface
// names its candidates newest-first and we resolve per ref.
function resolveTypesFile(ref, candidates) {
  for (const f of candidates) {
    if (git(['cat-file', '-e', `${ref}:${f}`], { allowFail: true, quiet: true }) !== null) return f;
  }
  return null;
}

// A path's block in the generated file is only operation NAMES
// (`get: operations['X']`), so comparing that text sees a rename and nothing
// else: a field added to X's response leaves the block identical. Resolve every
// operation through the TypeScript checker instead and compare what it expands
// to, one line per leaf:
//   GET responses.200.content.application/json[].identifier: string
// Flat lines make the report able to say WHAT moved, not just that something did.
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const NULLISH = ts.TypeFlags.Null | ts.TypeFlags.Undefined;

function shapeWriter(checker) {
  const isObject = (t) => Boolean(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection));
  const optional = (p) => (p.flags & ts.SymbolFlags.Optional ? '?' : '');
  const members = (t, dropUndefined) =>
    (t.isUnion() ? t.types : [t]).filter(
      (m) => !(dropUndefined && m.flags & ts.TypeFlags.Undefined),
    );

  // One canonical line for a whole type. Used for leaves and for unions that
  // mix object shapes, where there is no single dotted path to hang a field on.
  function inline(type, seen, dropUndefined = false) {
    const parts = members(type, dropUndefined).map((t) => {
      if (t.flags & ts.TypeFlags.StringLiteral) return JSON.stringify(t.value);
      if (t.flags & ts.TypeFlags.NumberLiteral) return String(t.value);
      if (!isObject(t)) return checker.typeToString(t);
      // Recursive JSON types come back to the same array or object.
      if (seen.has(t)) return '<cycle>';
      const inner = new Set(seen).add(t);
      if (checker.isArrayType(t) || checker.isTupleType(t))
        return `[${checker
          .getTypeArguments(t)
          .map((x) => inline(x, inner))
          .join(', ')}]`;
      const props = checker
        .getPropertiesOfType(t)
        .map((p) => `${p.name}${optional(p)}: ${inline(checker.getTypeOfSymbol(p), inner, true)}`)
        .concat(
          checker
            .getIndexInfosOfType(t)
            .map((i) => `[${checker.typeToString(i.keyType)}]: ${inline(i.type, inner)}`),
        );
      return `{${props.sort().join('; ')}}`;
    });
    const set = new Set(parts);
    // The checker hands back `boolean` as true | false once it is in a union.
    if (set.has('true') && set.has('false')) {
      set.delete('true');
      set.delete('false');
      set.add('boolean');
    }
    return [...set].sort().join(' | ') || 'never';
  }

  // `segs` is the route to a leaf: ['GET', 'responses', '200', …, 'items', '[]', 'id?'].
  // Kept as a list because property names contain dots (`pg_net.batch_size`).
  function flatten(type, segs, out, seen, dropUndefined = false) {
    const all = members(type, dropUndefined);
    const solid = all.filter((t) => !(t.flags & NULLISH));
    const only = solid.length === 1 ? solid[0] : null;
    if (!only || !isObject(only) || seen.has(only)) {
      const text = inline(type, seen, dropUndefined);
      // `query?: never` and friends: the generator's way of saying "absent".
      if (text !== 'never') out.push({ segs, text });
      return;
    }
    if (all.length > 1) out.push({ segs, text: 'nullable' });
    const inner = new Set(seen).add(only);
    if (checker.isArrayType(only))
      return flatten(checker.getTypeArguments(only)[0], [...segs, '[]'], out, inner);
    const props = checker.getPropertiesOfType(only);
    const index = checker.getIndexInfosOfType(only);
    if (!props.length && !index.length) return void out.push({ segs, text: '{}' });
    for (const p of props)
      flatten(checker.getTypeOfSymbol(p), [...segs, p.name + optional(p)], out, inner, true);
    for (const i of index)
      flatten(i.type, [...segs, `[${checker.typeToString(i.keyType)}]`], out, inner);
  }
  return flatten;
}

// Returns Map<path, leaf[]>: every leaf `{ segs, text }` of every method on the path.
function extractPaths(ref, typesFile, match) {
  // A surface can be absent at one end of the range (api-v2.d.ts does not exist
  // before the split). That is not an error: it means every path on that surface
  // is new, which is exactly what the caller should report.
  if (typesFile === null) return new Map();
  const src = git(['show', `${ref}:${typesFile}`], { allowFail: true });
  if (src === null) {
    console.error(`FATAL: ${typesFile} missing at ${ref} — upstream moved the generated types`);
    process.exit(2);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'api-contract-diff-'));
  try {
    const file = join(tmp, 'types.d.ts');
    writeFileSync(file, src);
    const program = ts.createProgram([file], { strict: true, noEmit: true, skipLibCheck: true });
    const checker = program.getTypeChecker();
    const paths = program
      .getSourceFile(file)
      .statements.find(
        (n) =>
          (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name.text === 'paths',
      );
    if (!paths) {
      console.error(`FATAL: no \`paths\` type in ${typesFile} at ${ref} — the generator changed`);
      process.exit(2);
    }
    const flatten = shapeWriter(checker);
    const out = new Map();
    for (const p of checker.getPropertiesOfType(checker.getTypeAtLocation(paths.name))) {
      if (!match.test(p.name)) continue;
      const item = checker.getTypeOfSymbol(p);
      const lines = [];
      for (const method of METHODS) {
        const op = item.getProperty(method);
        if (op)
          flatten(checker.getTypeOfSymbol(op), [method.toUpperCase()], lines, new Set(), true);
      }
      out.set(p.name, lines);
    }
    return out;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Fastify `:ref` and OpenAPI `{ref}` describe the same slot, and the two sides
// disagree on parameter NAMES constantly (`{id}` vs `:connectionId`). Compare on
// shape so a naming difference is not reported as a missing endpoint.
const shape = (p) => p.replace(/\{[^}]*\}/g, '{}').replace(/:[A-Za-z0-9_]+/g, '{}');

// `mount` is what Fastify prepends at registration time. The /platform routes
// carry their full path in the literal; everything under routes/management/ is
// registered with `{ prefix: '/v1' }` (server.ts) and its literals are RELATIVE,
// so scanning for '/v1/...' strings there finds nothing. Prepend the mount or the
// entire Management API compatibility surface reads as unimplemented.
function collectRoutes(roots, { match, mount = '' }) {
  const found = new Map();
  const scan = (full) => {
    const src = readFileSync(full, 'utf8');
    for (const m of src.matchAll(/['"`](\/[^'"`\s]*)['"`]/g)) {
      // A literal that already carries the mount is a full path (server.ts).
      const path = m[1].startsWith(`${mount}/`) ? m[1] : mount + m[1];
      if (!match.test(path)) continue;
      const s = shape(path);
      if (!found.has(s)) found.set(s, { path, file: full });
    }
  };
  const walk = (full) => {
    if (!statSync(full).isDirectory()) return /\.(ts|mts|js|mjs)$/.test(full) && scan(full);
    for (const entry of readdirSync(full)) walk(join(full, entry));
  };
  for (const root of roots) walk(root);
  return found;
}

// ---------------------------------------------------------------- triage

// Upstream paths we deliberately do NOT serve, with the reason, keyed by shape
// (see `shape()` — `{ref}` normalises to `{}`).
//
// Why this exists: the `added` bucket means "new since base", so it goes quiet
// on its own once a sync moves base forward. That is right for Cloud-only
// surface nobody calls, and wrong for the handful Studio DOES call — those
// would disappear from the report having never been decided. Recording the
// gate here keeps the decision, and `staleTriage` below fails when upstream
// deletes something we are still explaining.
//
// `gate` is the thing that currently keeps a demanded path dark. When a gate
// moves, the path goes live and we 404 — so each one names a file:line to
// re-check on the next sync.
const UNSERVED_TRIAGE = [
  {
    reason:
      'Cloud eventing. Org- and project-scoped webhook endpoints plus their delivery ' +
      'log and retry/test actions. Self-hosted has no equivalent concept and no ' +
      'Studio screen reaches them.',
    paths: [
      '/v2/organizations/{}/webhooks/deliveries/{}',
      '/v2/organizations/{}/webhooks/deliveries/{}/retry',
      '/v2/organizations/{}/webhooks/endpoints',
      '/v2/organizations/{}/webhooks/endpoints/{}',
      '/v2/organizations/{}/webhooks/endpoints/{}/deliveries',
      '/v2/organizations/{}/webhooks/endpoints/{}/test',
      '/v2/projects/{}/webhooks/deliveries/{}',
      '/v2/projects/{}/webhooks/deliveries/{}/retry',
      '/v2/projects/{}/webhooks/endpoints',
      '/v2/projects/{}/webhooks/endpoints/{}',
      '/v2/projects/{}/webhooks/endpoints/{}/deliveries',
      '/v2/projects/{}/webhooks/endpoints/{}/test',
    ],
  },
  {
    reason:
      'AWS PrivateLink association management and cross-org project transfers. Both ' +
      'describe Cloud infrastructure that does not exist on a single self-hosted VM.',
    paths: [
      '/v2/projects/{}/private-link/associations',
      '/v2/projects/{}/private-link/associations/aws-account/{}',
      '/v2/projects/{}/private-link/associations/aws-account/{}/database/{}',
      '/v2/projects/{}/transfers',
      '/v2/projects/{}/transfers/previews',
      '/platform/warehouse/{}/setup',
    ],
  },
  {
    reason:
      'v2 twins of org surface we already serve on /platform. Do NOT close these by ' +
      'proxying the v1 or /platform handler: v2 is a different envelope (JSON:API ' +
      '{data,links} with cursor pagination) and for members it replaces ' +
      'role_name: string with roles[] carrying scope organization|project. Studio ' +
      'calls our /platform handlers, never these.',
    paths: [
      '/v2/organizations/{}/integrations/github/connections',
      '/v2/organizations/{}/members',
      '/v2/organizations/{}/members/{}/roles',
      '/v2/organizations/{}/members/invitations',
      '/v2/organizations/{}/projects',
      '/v2/organizations/{}/roles',
      '/v2/projects/{}/analytics/log-drains',
      '/v2/projects/{}/analytics/log-drains/{}',
    ],
  },
  {
    reason:
      'Compute (called Edge Workers until 2026-12). Studio DOES call the first two, ' +
      'but the layout returns null before the query mounts. The query`s own `enabled` ' +
      'does NOT check the flag — only the layout stops it.',
    gate:
      'useFlag(`compute`) in components/layouts/ComputeLayout/ComputeLayout.tsx:57; ' +
      'useFlag returns false on an empty ConfigCat store ' +
      '(packages/common/feature-flags.tsx:334), which is the self-hosted case.',
    paths: [
      '/v2/projects/{}/compute',
      '/v2/projects/{}/compute/{}',
      '/v2/projects/{}/compute/{}/deploy',
      '/v2/projects/{}/compute/{}/uploads',
    ],
  },
  {
    reason:
      'GitHub config drift. Studio calls this, but only for a project that has a ' +
      'GitHub connection. Sturdier than a feature flag: the gate is driven by our own ' +
      'api returning no connections, not by upstream config.',
    gate:
      'hasConnection in hooks/misc/useGitHubConfigDrift.ts; our ' +
      'GET /platform/integrations/github/connections returns { connections: [] } ' +
      '(apps/api/src/routes/platform-misc.ts).',
    paths: ['/v2/projects/{}/config'],
  },
  {
    reason:
      'Feeds Studio`s own /api/scoped-access-token-permissions route, which is ' +
      'allowlisted for hosted mode (lib/hosted-api-allowlist.ts) and so IS live here. ' +
      'NOT a regression from any one sync: that route already fetched /api/v1-json ' +
      'and /api/v2-json, which we also do not serve, so the Scoped Access Tokens ' +
      'screen was already dead. Upstream asserts the route THROWS when this endpoint ' +
      'is unavailable, so there is no partial degradation to rely on. Closing the ' +
      'screen means serving all three, not just this one.',
    gate: 'none — this one is genuinely broken, not gated.',
    paths: ['/platform/mcp-tools-permissions'],
  },
  // ── Triaged at upstream b904e1ac81 (2026-12-24). "No call site" means none in
  //    apps/studio/data, which is all studio-demand-diff scans. ────────────────
  {
    reason:
      'Replication (ETL pipelines). Studio calls these from Database > Pipelines, ' +
      'which we hide: supastack has no ETL backend and every /platform/replication ' +
      'route we do serve is a stub. Un-hiding the page makes `regions` live at once.',
    gate:
      '`database:replication` in disabled_features of our GET/POST /platform/profile ' +
      '(apps/api/src/routes/platform-misc.ts), read by useIsFeatureEnabled in ' +
      'routes/project/$ref/database/pipelines/index.tsx:40. The v2 calls also need a ' +
      'sourceId our sources stub never returns.',
    paths: [
      '/platform/replication/regions',
      '/platform/replication/v2/{}/sources/{}/publications',
      '/platform/replication/v2/{}/sources/{}/publications/{}',
      '/platform/replication/v2/{}/sources/{}/tables',
      '/platform/replication/v2/{}/sources/{}/tables/{}/columns',
    ],
  },
  {
    reason:
      'Scoped OAuth app approvals and grants. Studio calls the first six, each behind ' +
      'a rollout flag; with the flag off the older AuthorizedApps screens render.',
    gate:
      'useFlag(`enableScopedOAuthManage`) in ' +
      'components/interfaces/Organization/OAuthApps/OAuthApps.tsx:14 and ' +
      'routes/_app/account/apps.tsx:24; useFlag(`enableScopedOAuthConsent`) in ' +
      'routes/authorize.tsx:22 for preflight.',
    paths: [
      '/platform/organizations/{}/oauth/approvals',
      '/platform/organizations/{}/oauth/approvals/{}',
      '/platform/organizations/{}/oauth/approvals/{}/grants',
      '/platform/organizations/{}/oauth/authorizations/{}/preflight',
      '/platform/profile/oauth/grants',
      '/platform/profile/oauth/grants/{}',
      '/platform/organizations/{}/oauth/authorizations/{}/projects/{}/database-access',
    ],
  },
  {
    reason:
      'Flag-gated previews Studio calls only once a ConfigCat flag resolves: log ' +
      'volume controls, the collation-upgrade notice, the Health Advisor run and the ' +
      'trace waterfall. Watch db-integrity: its toast hook is mounted in ProjectLayout, ' +
      'so if its flag ever resolves it fires on every project page.',
    gate:
      'useFlag(`enableLogVolumeControls`) and useFlag(`enableTracesWaterfall`) in ' +
      'components/interfaces/App/FeaturePreview/FeaturePreviewContext.tsx:192,185; ' +
      'useFlag(`collationUpgradeUxOrgs`) in ' +
      'components/interfaces/Database/Collation/useIsCollationUpgradeUxEnabled.ts:8; ' +
      'useFlag(`healthAdvisor`) in data/lint/health-lints-query.ts:84.',
    paths: [
      '/platform/projects/{}/analytics/log-settings',
      '/platform/database/{}/db-integrity/operations/{}',
      '/v2/projects/{}/advisors/run',
      '/v2/projects/{}/analytics/traces/{}',
    ],
  },
  {
    reason: 'Analytics warehouse reads Studio calls. Cloud product, no self-hosted backend.',
    gate:
      'ConfigCat list `warehouse` in hooks/misc/useIsWarehouseEnabled.ts:12; ' +
      'packages/common/configcat.ts returns [] with no client.',
    paths: ['/platform/warehouse/{}', '/platform/warehouse/{}/metrics'],
  },
  {
    reason: 'The rest of the analytics warehouse surface: same product, no call site.',
    paths: [
      '/platform/warehouse/{}/resync',
      '/v2/projects/{}/warehouse',
      '/v2/projects/{}/warehouse/capacity',
      '/v2/projects/{}/warehouse/connection',
      '/v2/projects/{}/warehouse/enable',
      '/v2/projects/{}/warehouse/ingestion-stats',
      '/v2/projects/{}/warehouse/query-stats',
      '/v2/projects/{}/warehouse/replication/add',
      '/v2/projects/{}/warehouse/replication/remove',
      '/v2/projects/{}/warehouse/replication/restart',
      '/v2/projects/{}/warehouse/replication/resync',
      '/v2/projects/{}/warehouse/setups',
      '/v2/projects/{}/warehouse/setups/current',
      '/v2/projects/{}/warehouse/status',
      '/v2/projects/{}/warehouse/storage-stats',
      '/v2/projects/{}/warehouse/tables',
      '/v2/projects/{}/warehouse/tables/{}',
      '/v2/projects/{}/warehouse/tables/{}/layout',
      '/v2/projects/{}/warehouse/teardowns/current',
    ],
  },
  {
    reason:
      'Stripe Atlas partner onboarding. Studio calls both, but only on ' +
      '/stripe-atlas-application with a token from Stripe.',
    gate: 'token check in data/stripe-atlas/stripe-atlas-application-query.ts:43.',
    paths: ['/platform/stripe/atlas/application', '/platform/stripe/atlas/application/complete'],
  },
  {
    reason:
      'Cloud commercial and compliance surface: HIPAA agreements, billing, usage ' +
      'meters, maintenance windows, provisioning limits, support CSAT. No call site, ' +
      'and nothing on a self-hosted VM to back them.',
    paths: [
      '/platform/hipaa/agreements/{}/accept',
      '/platform/hipaa/agreements/{}/preview',
      '/platform/organizations/{}/hipaa',
      '/platform/organizations/{}/hipaa/agreements/accept',
      '/platform/organizations/{}/hipaa/agreements/delegate',
      '/platform/organizations/{}/hipaa/agreements/{}',
      '/platform/organizations/{}/hipaa/agreements/{}/cancel',
      '/platform/organizations/{}/hipaa/agreements/{}/resend',
      '/platform/organizations/{}/hipaa/disable',
      '/platform/organizations/{}/hipaa/projects',
      '/platform/organizations/{}/billing/credits/burndown',
      '/platform/organizations/{}/provisioning-limits/requests',
      '/platform/support/csat',
      '/v2/organizations/{}/billing/invoices',
      '/v2/organizations/{}/billing/subscription',
      '/v2/organizations/{}/maintenance/windows',
      '/v2/organizations/{}/usage/meters/{}',
      '/v2/organizations/{}/usage/meters/{}/top-projects',
      '/v2/public/usage-meter-catalog',
    ],
  },
  {
    reason:
      'New upstream surface with no Studio call site yet: storage JWKS and bucket ' +
      'lifecycle, read-replica promotion, Vercel JIT access, and v2 environments, ' +
      'notebooks, functions, branches, backup downloads, database clone and the ' +
      'single-member read. Re-triage when studio-demand-diff shows a caller — the ' +
      'storage ones are the likeliest to matter self-hosted.',
    paths: [
      '/platform/storage/{}/buckets/{}/lifecycle',
      '/platform/storage/{}/jwks',
      '/platform/storage/{}/jwks/url-signing/standby',
      '/platform/storage/{}/jwks/url-signing/standby/{}/swap',
      '/platform/storage/{}/jwks/{}',
      '/platform/projects/{}/read-replicas/promote',
      '/platform/integrations/vercel/connections/{}/enable-jit-access',
      '/v2/organizations/{}/members/{}',
      '/v2/projects/{}/backups/download',
      '/v2/projects/{}/backups/downloadable-backups',
      '/v2/projects/{}/branches',
      '/v2/projects/{}/database/clone/cloneable-backups',
      '/v2/projects/{}/database/clone/status',
      '/v2/projects/{}/environments/{}/deploy',
      '/v2/projects/{}/environments/{}/secrets',
      '/v2/projects/{}/environments/{}/secrets/{}',
      '/v2/projects/{}/environments/{}/variables',
      '/v2/projects/{}/environments/{}/variables/{}',
      '/v2/projects/{}/functions',
      '/v2/projects/{}/notebooks',
      '/v2/projects/{}/notebooks/{}',
    ],
  },
  {
    reason:
      'New /v1 operations no client we ship against calls (supabase CLI 3.0.0 has ' +
      'none of them): the Prometheus scrape that replaces endpoints/metrics (also ' +
      '501 here), review of a pending network-restriction change (our GET never ' +
      'returns pending_config), and the Vercel OIDC token exchange. They answer 501.',
    paths: [
      '/v1/projects/{}/analytics/metrics',
      '/v1/projects/{}/network-restrictions/review',
      '/v1/projects/{}/oauth/token',
    ],
  },
];

const triageByShape = new Map();
for (const group of UNSERVED_TRIAGE)
  for (const path of group.paths)
    triageByShape.set(path, { reason: group.reason, gate: group.gate ?? null });

// Three independent contracts, and missing any one hides real breakage:
//   platform — what the Studio bundle calls; our api is the only thing serving it
//   v1       — the Management API compatibility surface. Per AGENTS.md upstream is
//              canonical here and we must never invent or drift it. It is also what
//              the unmodified supabase CLI and MCP clients talk to.
//   v2       — a NEW envelope (JSON:API `{data,links}`), not a reissue of v1: only
//              members and projects have a v1 counterpart and v1 keeps both. Studio
//              reaches it on the same client as the other two (fetchers.ts sets one
//              baseUrl), so a v2 call it starts making lands on OUR api. We serve
//              none of it, so everything here reports as new-since-base.
//
// `types` is a candidate list, newest name first — see resolveTypesFile.
//
// The v2 surface deliberately scans the /platform route root with an empty mount
// rather than routes/management with mount '/v2'. Management route literals are
// RELATIVE, so a '/v2' mount would prepend it to every /v1 route we serve and
// report the whole Management API as an implemented v2 surface.
const SURFACES = [
  {
    name: 'platform',
    types: ['packages/api-types/types/platform.d.ts'],
    match: /^\/platform\//,
    routeDir: 'apps/api/src/routes',
    mount: '',
    consumer: 'a rebuilt Studio may 404',
  },
  {
    name: 'v1 (Management API)',
    types: ['packages/api-types/types/api-v1.d.ts', 'packages/api-types/types/api.d.ts'],
    match: /^\/v1\//,
    routeDir: 'apps/api/src/routes/management',
    // server.ts registers a block of /v1 stubs inline, ahead of the management
    // plugin. Left out, a reshape of any of them is reported by no surface.
    extraFiles: ['apps/api/src/server.ts'],
    mount: '/v1',
    consumer: 'the supabase CLI / MCP clients hit the 501 catch-all',
  },
  {
    name: 'v2',
    types: ['packages/api-types/types/api-v2.d.ts'],
    // Not /^\/v2\//: the v2 spec file also declares `/v1/webhooks/events`, which
    // api-v1.d.ts does not carry. Matching only /v2 leaves that path declared by
    // upstream and reported by no surface. Scope is "whatever this file declares".
    match: /^\/v[0-9]+\//,
    // The route side must stay narrow. The /platform bridge re-injects config
    // through '/v1/...' literals (auth-config-case.ts and friends), so reusing
    // `match` here counts 21 of those as implemented v2 endpoints. We serve no
    // /v2 path at all. Consequence: if we ever do serve /v1/webhooks/events it
    // keeps reporting as new — add it to the v1 surface's route scan then.
    routeMatch: /^\/v2\//,
    routeDir: 'apps/api/src/routes',
    mount: '',
    consumer: 'a Studio screen calling v2 gets our 404 — cross-check studio-demand-diff',
  },
];

const apiRoot = resolvePath(opts['api-dir'] ?? 'apps/api/src/routes');

const leafKey = (segs) => segs.join('.').replaceAll('.[]', '[]');

// What moved inside one leaf. For a plain union only the members that came or
// went matter: a 100-member enum that gained one value should say which one.
function delta(was, now) {
  if (/[{[]/.test(was + now)) return `${was}  →  ${now}`;
  const a = new Set(was.split(' | '));
  const b = new Set(now.split(' | '));
  const gained = [...b].filter((x) => !a.has(x));
  const lost = [...a].filter((x) => !b.has(x));
  return [
    gained.length && `gained ${gained.join(' | ')}`,
    lost.length && `lost ${lost.join(' | ')}`,
  ]
    .filter(Boolean)
    .join('; ');
}

// Print order within a path: what can break a caller first. A changed or
// removed leaf, then a response field upstream now REQUIRES (Studio will read
// it), then everything that is merely new.
function risk(line) {
  if (line[0] !== '+') return line[0] === '~' ? 0 : 1;
  const key = line.slice(2, line.indexOf(': '));
  return key.includes('.responses.') && !key.endsWith('?') ? 2 : 3;
}

function analyse(surface) {
  const baseTypes = resolveTypesFile(base, surface.types);
  const headTypes = resolveTypesFile(head, surface.types);
  if (headTypes === null) {
    console.error(
      `FATAL: none of ${surface.types.join(', ')} exist at ${head} — upstream moved the generated types`,
    );
    process.exit(2);
  }
  const basePaths = extractPaths(base, baseTypes, surface.match);
  const headPaths = extractPaths(head, headTypes, surface.match);

  const dir = surface.mount === '' ? apiRoot : resolvePath(surface.routeDir);
  let routes;
  try {
    routes = collectRoutes([dir, ...(surface.extraFiles ?? []).map((f) => resolvePath(f))], {
      match: surface.routeMatch ?? surface.match,
      mount: surface.mount,
    });
  } catch (err) {
    console.error(`FATAL: cannot read supastack routes at ${dir}: ${err.message}`);
    process.exit(2);
  }

  const baseByShape = new Map([...basePaths].map(([p, body]) => [shape(p), { path: p, body }]));
  const headByShape = new Map([...headPaths].map(([p, body]) => [shape(p), { path: p, body }]));

  const removed = []; // we implement it; upstream deleted it
  const changed = []; // we implement it; upstream reshaped it
  const added = []; // upstream added it; we do not implement it

  const probeTargets = []; // we implement it and head defines a JSON 200 for GET
  for (const [s, impl] of routes) {
    const inBase = baseByShape.get(s);
    const inHead = headByShape.get(s);
    const leaves = inHead?.body.filter((l) => JSON_200.every((seg, i) => l.segs[i] === seg));
    if (leaves?.length) probeTargets.push({ path: inHead.path, file: impl.file, leaves });
    if (inBase && !inHead)
      removed.push({ path: impl.path, file: impl.file, upstream: inBase.path });
    else if (inBase && inHead) {
      const was = new Map(inBase.body.map((l) => [leafKey(l.segs), l.text]));
      const now = new Map(inHead.body.map((l) => [leafKey(l.segs), l.text]));
      const diff = [];
      for (const [k, v] of now) {
        if (!was.has(k)) diff.push(`+ ${k}: ${v}`);
        else if (was.get(k) !== v) diff.push(`~ ${k}: ${delta(was.get(k), v)}`);
      }
      for (const [k, v] of was) if (!now.has(k)) diff.push(`- ${k}: ${v}`);
      diff.sort((x, y) => risk(x) - risk(y));
      if (diff.length)
        changed.push({ path: impl.path, file: impl.file, upstream: inHead.path, diff });
    }
  }

  for (const [s, up] of headByShape) {
    if (!baseByShape.has(s) && !routes.has(s))
      added.push({ path: up.path, triage: triageByShape.get(s) ?? null });
  }

  return {
    surface: surface.name,
    consumer: surface.consumer,
    // Which generated file each end actually resolved to. When these differ the
    // range straddles an upstream rename, and saying so beats a silent compare.
    typesFile: { base: baseTypes, head: headTypes },
    counts: {
      upstreamBase: basePaths.size,
      upstreamHead: headPaths.size,
      implemented: routes.size,
    },
    removed,
    changed,
    added,
    headShapes: [...headByShape.keys()],
    probeTargets,
  };
}

// ------------------------------------------------------------------- probe
//
// The diff above only sees what upstream CHANGED between two refs. A handler that
// never matched upstream is invisible to it: /platform/projects/{ref}/config/supavisor
// returned an object where upstream has always returned a list, no diff ever
// flagged it, and a rebuilt Studio crashed on `data.find`. Only asking a running
// api shows that, so --probe does: presence of every field upstream requires, and
// list-versus-object at every level. It does not check leaf types.
const JSON_200 = ['GET', 'responses', '200', 'content', 'application/json'];
const kindOf = (v) =>
  Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `a ${typeof v}`;

function mismatches(body, leaves) {
  const found = new Set();
  const walk = (v, segs, at, type) => {
    // A null where upstream has an object is common and usually declared nullable.
    if (!segs.length || v === null || v === undefined) return;
    const [seg, ...rest] = segs;
    if (seg === '[]') {
      if (!Array.isArray(v)) return void found.add(`${at}: expected a list, got ${kindOf(v)}`);
      return v.slice(0, 3).forEach((el) => walk(el, rest, `${at}[]`, type));
    }
    if (seg.startsWith('[')) return; // index signature: any key satisfies it
    if (typeof v !== 'object' || Array.isArray(v))
      return void found.add(`${at}: expected an object, got ${kindOf(v)}`);
    const name = seg.replace(/\?$/, '');
    if (name in v) walk(v[name], rest, `${at}.${name}`, type);
    else if (name === seg) {
      // The leaf's own type when the missing field is the leaf; else its container.
      const want = !rest.length ? type : rest[0] === '[]' ? 'list' : 'object';
      found.add(`${at}.${name}: missing, upstream requires it (${want})`);
    }
  };
  for (const l of leaves) walk(body, l.segs.slice(JSON_200.length), 'body', l.text);
  return [...found];
}

async function probe(url, targets) {
  const token = process.env.SUPASTACK_PROBE_TOKEN;
  if (!token) {
    console.error('FATAL: --probe needs SUPASTACK_PROBE_TOKEN in the environment');
    process.exit(2);
  }
  const fill = { ref: opts.ref, slug: opts.org };
  const out = { matched: 0, skipped: 0, mismatched: [], notOk: [] };
  for (const t of targets) {
    const names = [...t.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    if (names.some((n) => !fill[n])) {
      out.skipped++;
      continue;
    }
    let status;
    let body;
    try {
      const res = await fetch(
        url.replace(/\/$/, '') + t.path.replace(/\{([^}]+)\}/g, (_, n) => fill[n]),
        {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        },
      );
      status = res.status;
      body = status === 200 ? await res.json() : undefined;
    } catch (err) {
      status = err.name === 'SyntaxError' ? 'not JSON' : 'no answer';
    }
    if (body === undefined) {
      out.notOk.push({ path: t.path, status });
      continue;
    }
    const problems = mismatches(body, t.leaves);
    if (problems.length) out.mismatched.push({ path: t.path, file: t.file, problems });
    else out.matched++;
  }
  return out;
}

const reports = SURFACES.map(analyse);
const probed = opts.probe
  ? await probe(
      opts.probe,
      reports.flatMap((r) => r.probeTargets),
    )
  : null;
// Leaves are the probe's working data, not a finding: keep them out of --json.
for (const r of reports) delete r.probeTargets;

// Closed-world check on the triage list itself: an entry no surface's head spec
// declares is a justification for something that no longer exists. Left unchecked
// the list rots into a description of an API that is gone.
//
// Checked against the UNION of all surfaces, not per surface: a path's shape does
// not determine which spec file declares it — api-v2.d.ts carries
// /v1/webhooks/events, which the v1 surface would otherwise report as stale.
const allHeadShapes = new Set(reports.flatMap((r) => r.headShapes));
const staleTriage = [...triageByShape.keys()].filter((p) => !allHeadShapes.has(p));
const actionable =
  reports.reduce((n, r) => n + r.removed.length + r.changed.length, 0) +
  staleTriage.length +
  (probed?.mismatched.length ?? 0);

if (opts.json) {
  console.log(JSON.stringify({ base, head, surfaces: reports, staleTriage, probed }, null, 2));
  process.exit(actionable ? 1 : 0);
}

const rel = (f) => f.replace(process.cwd() + '/', '');
// Enough to see which field moved; --json carries every line.
const DIFF_LINES = 6;

console.log(`\nAPI contract drift`);
console.log(`  base ${base.slice(0, 10)}  ->  head ${head}`);

let added = [];
for (const r of reports) {
  added = added.concat(r.added);
  console.log(`\n── ${r.surface} ─────────────────────────────────────────`);
  const bn = r.typesFile.base?.split('/').pop() ?? '(absent)';
  const hn = r.typesFile.head.split('/').pop();
  console.log(
    `  ${r.counts.upstreamBase} -> ${r.counts.upstreamHead} upstream paths | ${r.counts.implemented} implemented by supastack` +
      (bn === hn ? `  [${hn}]` : `  [${bn} -> ${hn}]`) +
      '\n',
  );

  if (r.removed.length) {
    console.log(`  BREAKING — we implement it, upstream deleted it (${r.removed.length})`);
    for (const x of r.removed) console.log(`    ${x.path}\n      ${rel(x.file)}`);
    console.log();
  }
  if (r.changed.length) {
    console.log(
      `  CHANGED — we implement it, upstream reshaped the operation (${r.changed.length})`,
    );
    for (const x of r.changed) {
      console.log(`    ${x.path}\n      ${rel(x.file)}`);
      for (const l of x.diff.slice(0, DIFF_LINES))
        console.log(`        ${l.length > 150 ? `${l.slice(0, 149)}…` : l}`);
      if (x.diff.length > DIFF_LINES)
        console.log(`        … ${x.diff.length - DIFF_LINES} more line(s) — see --json`);
    }
    console.log();
  }
  if (r.added.length) {
    const untriaged = r.added.filter((x) => !x.triage);
    const triaged = r.added.filter((x) => x.triage);
    if (untriaged.length) {
      console.log(`  NEW upstream, UNTRIAGED — ${r.consumer} (${untriaged.length})`);
      for (const x of untriaged) console.log(`    ${x.path}`);
      console.log();
    }
    if (triaged.length) {
      // Gated paths first: those are the ones a Studio change can turn live.
      const gated = triaged.filter((x) => x.triage.gate);
      console.log(
        `  NEW upstream, triaged as not-for-self-hosted (${triaged.length}` +
          (gated.length ? `, ${gated.length} gated — Studio calls these` : '') +
          ')',
      );
      for (const x of gated) console.log(`    ${x.path}\n      gate: ${x.triage.gate}`);
      if (gated.length && triaged.length > gated.length) console.log();
      const rest = triaged.filter((x) => !x.triage.gate).map((x) => x.path);
      if (rest.length) console.log(`    ${rest.length} with no Studio call site`);
      console.log();
    }
  }

  if (!r.removed.length && !r.changed.length && !r.added.length)
    console.log('  no drift on any endpoint supastack implements\n');
}

if (probed) {
  console.log(`── live responses from ${opts.probe} ─────────────────────────────────────────`);
  console.log(
    `\n  ${probed.matched} match upstream | ${probed.mismatched.length} do not | ` +
      `${probed.notOk.length} did not answer 200 | ${probed.skipped} skipped (a param we cannot fill)\n`,
  );
  if (probed.mismatched.length) {
    console.log(`  MISMATCH — our response is not the shape upstream declares`);
    for (const x of probed.mismatched) {
      console.log(`    ${x.path}\n      ${rel(x.file)}`);
      for (const l of x.problems) console.log(`        ${l}`);
    }
    console.log();
  }
  if (probed.notOk.length) {
    // Not counted as findings: a 400 for a missing query param or a 404 for an
    // absent resource is a correct answer. A 500 here is worth a look.
    console.log(`  not 200 (not counted)`);
    for (const status of new Set(probed.notOk.map((x) => x.status)))
      console.log(
        `    ${status}: ${probed.notOk
          .filter((x) => x.status === status)
          .map((x) => x.path)
          .join('  ')}`,
      );
    console.log();
  }
}

if (staleTriage.length) {
  console.log(`── triage list ─────────────────────────────────────────`);
  console.log(
    `\n  STALE — we justify not serving it, no upstream spec declares it (${staleTriage.length})`,
  );
  for (const x of staleTriage) console.log(`    ${x}`);
  console.log();
}

console.log(
  `  ${actionable} actionable finding(s)` +
    (added.length ? `, ${added.length} new upstream path(s) to triage` : '') +
    '\n',
);
process.exit(actionable ? 1 : 0);
