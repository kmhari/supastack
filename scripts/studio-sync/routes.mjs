// routes.mjs — what our api answers, read from the route manifest.
//
// Shared by api-contract-diff.mjs and studio-demand-diff.mjs so both judge
// "do we serve this" the same way, by method and path. The manifest comes from
// dump-routes.sh (Fastify's own onRoute hook). Do NOT substitute a grep for
// path literals: routes built from a template (`${base}/endpoints`) or mounted
// under a prefix never appear in one, and quoted strings that are not routes do.
//
// Self-check: node scripts/studio-sync/routes.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Fastify writes `:ref`, OpenAPI writes `{ref}`, a Studio template literal
// writes `${ref}`, and the sides pick different parameter NAMES for the same
// slot constantly. Compare on shape. `${…}` first: stripping `{…}` first would
// leave a stray `$` that never matches anything.
export const shape = (p) =>
  p
    .replace(/\$\{[^}]*\}/g, '{}')
    .replace(/\{[^}]*\}/g, '{}')
    .replace(/:[A-Za-z0-9_]+/g, '{}');

// routes/management/not-implemented.ts answers every unknown /v1 call with a
// structured 501. It is a route, so it is in the manifest — and counting it as
// "served" hides every /v1 operation we never wrote.
const CATCH_ALL = '/v1/*';

export function loadManifest(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`FATAL: cannot read route manifest at ${path}: ${err.message}`);
    console.error('       generate it first: scripts/studio-sync/dump-routes.sh');
    process.exit(2);
  }
}

// answer(method, path).kind is one of:
//   own    a handler of ours is registered for exactly this method and path
//   proxy  a wildcard forwards it (`via` names the route); what answers is
//          whatever sits behind the proxy, which may not know the path either
//   501    only the /v1 catch-all matches
//   none   nothing matches: Fastify answers 404
export function routeTable(manifest) {
  const exact = new Set();
  const wild = [];
  for (const { method, url } of manifest) {
    if (!url.includes('*')) {
      exact.add(`${method} ${shape(url)}`);
      continue;
    }
    const body = shape(url.replace(/\*/g, '\0'))
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\\{\\\}/g, '[^/]+')
      .replace(/\0/g, '.*');
    wild.push({ url, re: new RegExp(`^${method} ${body}$`) });
  }
  const answer = (method, path) => {
    const call = `${method} ${shape(path)}`;
    if (exact.has(call)) return { kind: 'own' };
    const hits = wild.filter((w) => w.re.test(call));
    const proxy = hits.find((w) => w.url !== CATCH_ALL);
    if (proxy) return { kind: 'proxy', via: proxy.url };
    return { kind: hits.length ? '501' : 'none' };
  };
  return { answer, exact };
}

// Upstream paths we deliberately do NOT serve, with the reason, keyed by shape.
//
// Why the list exists: "new since base" goes quiet on its own once a sync moves
// base forward. That is right for Cloud-only surface nobody calls, and wrong
// for the handful Studio DOES call — those would disappear from the report
// having never been decided. `gate` is the thing that currently keeps a
// demanded path dark; when a gate moves, the path goes live and we 404, so each
// one names a file:line to re-check on the next sync.
//
// api-contract-diff fails on an entry upstream no longer declares and on an
// entry we now serve, so the list cannot rot in either direction.
export function loadTriage() {
  const groups = JSON.parse(readFileSync(new URL('./unserved-triage.json', import.meta.url)));
  const byShape = new Map();
  for (const g of groups)
    for (const path of g.paths) byShape.set(path, { reason: g.reason, gate: g.gate ?? null });
  return byShape;
}

// Which module an operation belongs to, from its path alone, so the grouping is
// the same on every run and needs no judgement call at report time.
//
// The rule: drop the surface (`/platform`, `/v1`, `/v2`), drop the owner
// (`projects/{ref}`, `organizations/{slug}`) when something follows it, then
// take the first fixed segment. `config` and `v2` say nothing on their own, so
// the segment after them is used. That alone leaves ~100 groups, most of them
// one-operation project actions (`pause`, `wake`, `resize`), so MODULE_ALIASES
// folds the small ones into the module a person would look under. A segment
// with no alias keeps its own name: a new upstream area shows up as a new
// module instead of vanishing into "other".
const OWNERS = new Set(['projects', 'organizations']);
const SAYS_NOTHING = new Set(['config', 'v2']);
const MODULE_ALIASES = Object.fromEntries(
  Object.entries({
    projects:
      'pause restore restart restart-services wake upgrade resize status transfer transfers readonly ' +
      'available-versions service-versions settings resources daily-stats infra-monitoring ' +
      'load-balancers health projects-resource-warnings claim-token project-claim',
    database:
      'databases databases-statuses db-password jit-access read-replicas backups pgsodium types',
    billing: 'payments customer tax-ids plans usage entitlements stripe cloud-marketplace public',
    networking:
      'network-bans network-restrictions ssl-enforcement custom-hostname vanity-subdomain ' +
      'privatelink private-link',
    pooler: 'pgbouncer supavisor',
    'data-api': 'postgrest api',
    advisors: 'run-lints',
    organizations: 'sso audit provisioning-limits documents maintenance',
    members: 'roles',
    profile: 'signup reset-password update-email cli mcp-tools-permissions',
    feedback: 'support',
    integrations: 'vercel config',
    branches: 'actions workflow-runs',
    content: 'snippets',
  }).flatMap(([module, segments]) => segments.split(' ').map((s) => [s, module])),
);

export function moduleOf(path) {
  const segs = path.split('/').filter(Boolean).slice(1);
  const fixed = (s) => s !== undefined && !/^[{:$]/.test(s);
  const more = (i) => segs.slice(i + 1).some(fixed);
  let i = OWNERS.has(segs[0]) && more(1) ? 2 : 0;
  while ((!fixed(segs[i]) || SAYS_NOTHING.has(segs[i])) && more(i)) i++;
  const segment = fixed(segs[i]) ? segs[i] : segs[0];
  return MODULE_ALIASES[segment] ?? segment;
}

// process.exit() straight after console.log drops everything past the pipe
// buffer (64 KiB) when stdout is a pipe, so a caller reading --json gets half a
// document. Wait for the write, then exit.
export async function printJsonAndExit(value, code) {
  await new Promise((done) => process.stdout.write(JSON.stringify(value, null, 2) + '\n', done));
  process.exit(code);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { answer } = routeTable([
    { method: 'GET', url: '/platform/projects/:ref/settings' },
    { method: 'HEAD', url: '/platform/head-only' },
    { method: 'GET', url: '/platform/storage/:ref/*' },
    { method: 'GET', url: '/platform/auth/:ref/users*' },
    { method: 'GET', url: '/v1/projects/:ref/api-keys' },
    { method: 'GET', url: '/v1/*' },
    { method: 'POST', url: '/v1/*' },
  ]);
  const kind = (m, p) => answer(m, p).kind;
  assert.equal(kind('GET', '/platform/projects/{id}/settings'), 'own'); // param names differ
  assert.equal(kind('GET', '/platform/projects/${projectRef}/settings'), 'own');
  assert.equal(kind('PATCH', '/platform/projects/{ref}/settings'), 'none'); // method matters
  assert.equal(kind('GET', '/platform/head-only'), 'none'); // HEAD route, GET call
  assert.deepEqual(answer('GET', '/platform/storage/{ref}/buckets/{id}/objects'), {
    kind: 'proxy',
    via: '/platform/storage/:ref/*',
  });
  assert.equal(kind('GET', '/platform/auth/{ref}/users'), 'proxy'); // `users*` has no slash
  assert.equal(kind('POST', '/platform/storage/{ref}/buckets'), 'none');
  assert.equal(kind('GET', '/v1/projects/{ref}/api-keys'), 'own'); // not shadowed by /v1/*
  assert.equal(kind('POST', '/v1/branches/{id}/merge'), '501');
  assert.equal(kind('DELETE', '/v1/branches/{id}'), 'none'); // catch-all is per method too
  assert.equal(kind('GET', '/v2/projects/{ref}/compute'), 'none');
  for (const [path, t] of loadTriage()) {
    assert.equal(shape(path), path, `triage path is not a shape: ${path}`);
    assert.ok(t.reason, `triage entry without a reason: ${path}`);
  }
  for (const [path, module] of [
    ['/platform/projects/{ref}/analytics/endpoints/logs.all', 'analytics'], // owner dropped
    ['/platform/storage/{ref}/buckets/{id}', 'storage'],
    ['/platform/projects/{ref}', 'projects'], // nothing after the owner: it IS the module
    ['/v1/projects', 'projects'],
    ['/platform/organizations/{slug}', 'organizations'],
    ['/v1/projects/{ref}/config/auth/signing-keys/{id}', 'auth'], // `config` skipped
    ['/platform/replication/v2/{ref}/sources/{id}/tables', 'replication'],
    ['/platform/projects/{ref}/config/pgbouncer', 'pooler'], // alias
    ['/platform/projects/{ref}/wake', 'projects'], // alias: a project action
    ['/v2/projects/${ref}/webhooks/endpoints', 'webhooks'], // Studio template literal
    ['/platform/projects/:ref/brand-new-area/x', 'brand-new-area'], // unknown keeps its name
  ])
    assert.equal(moduleOf(path), module, path);
  console.log('routes.mjs self-check passed');
}
