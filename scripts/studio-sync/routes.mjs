// routes.mjs — what our api answers, read from the route manifest.
//
// Shared by api-contract-diff.mjs and studio-demand-diff.mjs so both judge
// "do we serve this" the same way, by method and path. The manifest comes from
// dump-routes.sh (Fastify's own onRoute hook). Do NOT substitute a grep for
// path literals: routes built from a template (`${base}/endpoints`) or mounted
// under a prefix never appear in one, and quoted strings that are not routes do.
// Also holds compareShape, the --probe check, so its self-check runs here.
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

// --probe: does a live JSON body have the shape upstream declares? `leaves` are
// api-contract-diff's flattened 200 response, `{ segs, text }`, with segs taken
// from below `content.application/json` (`['data', '[]', 'name?']`).
//
// problems: a field upstream requires is absent, a list where it has an object
//   (or the reverse), or a primitive of the wrong JSON type.
// extra: keys we send that upstream does not declare. Information only: an
//   extra field breaks nothing, and the owner's rule is that they stay.
// A null is accepted anywhere: upstream declares most of them nullable and the
// generated types do not always say so.
const jsonKind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v);
const kindOf = (v) =>
  Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : `a ${typeof v}`;

// The JSON kinds a leaf type allows, or null when it is not a union of plain
// primitives (an inline object, `unknown`, `nullable`) and is not type-checked.
function primitiveKinds(text) {
  const kinds = new Set();
  for (const t of text.split(' | ')) {
    if (t === 'string' || t.startsWith('"')) kinds.add('string');
    else if (t === 'number' || /^-?\d/.test(t)) kinds.add('number');
    else if (t === 'boolean' || t === 'true' || t === 'false') kinds.add('boolean');
    else if (t === 'null' || t === 'undefined') kinds.add('null');
    else return null;
  }
  return kinds;
}

export function compareShape(body, leaves) {
  const problems = new Set();
  const extra = new Set();
  // Container path -> the field names upstream declares there; null = an index
  // signature, so any key is declared.
  const declared = new Map();
  for (const { segs } of leaves) {
    let at = 'body';
    for (const seg of segs) {
      if (seg === '[]') at += '[]';
      else if (seg.startsWith('[')) {
        declared.set(at, null);
        break;
      } else {
        const name = seg.replace(/\?$/, '');
        if (declared.get(at) !== null) declared.set(at, (declared.get(at) ?? new Set()).add(name));
        at += `.${name}`;
      }
    }
  }
  const walk = (v, segs, at, type) => {
    if (v === null || v === undefined) return;
    if (!segs.length) {
      reached.add(leaf);
      const kinds = primitiveKinds(type);
      if (kinds && !kinds.has(jsonKind(v)))
        problems.add(`${at}: expected ${type}, got ${kindOf(v)}`);
      return;
    }
    const [seg, ...rest] = segs;
    if (seg === '[]') {
      if (!Array.isArray(v)) return void problems.add(`${at}: expected a list, got ${kindOf(v)}`);
      return v.slice(0, 3).forEach((el) => walk(el, rest, `${at}[]`, type));
    }
    if (seg.startsWith('[')) return; // index signature: any key satisfies it
    if (typeof v !== 'object' || Array.isArray(v))
      return void problems.add(`${at}: expected an object, got ${kindOf(v)}`);
    const name = seg.replace(/\?$/, '');
    if (name in v) walk(v[name], rest, `${at}.${name}`, type);
    else if (name === seg) {
      // The leaf's own type when the missing field is the leaf; else its container.
      const want = !rest.length ? type : rest[0] === '[]' ? 'list' : 'object';
      problems.add(`${at}.${name}: missing, upstream requires it (${want})`);
    }
  };
  const extras = (v, at) => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.slice(0, 3).forEach((el) => extras(el, `${at}[]`));
    const names = declared.get(at);
    if (!names) return; // undeclared container or index signature
    for (const [k, x] of Object.entries(v))
      if (names.has(k)) extras(x, `${at}.${k}`);
      else extra.add(`${at}.${k}: ${jsonKind(x)}`);
  };
  // checked: leaves that met a real value. An empty list or a null passes the
  // walk without testing anything below it; this says how much was compared.
  const reached = new Set();
  let leaf;
  for (leaf of leaves) walk(body, leaf.segs, 'body', leaf.text);
  extras(body, 'body');
  return { problems: [...problems], extra: [...extra], checked: reached.size };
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

  const leaves = [
    { segs: ['data', '[]', 'id'], text: 'string' },
    { segs: ['data', '[]', 'size?'], text: 'number | null' },
    { segs: ['data', '[]', 'public'], text: 'boolean' },
    { segs: ['data', '[]', 'kind'], text: '"STANDARD" | "ANALYTICS"' },
    { segs: ['meta', '[string]'], text: 'unknown' },
  ];
  const item = { id: 'a', size: 1, public: true, kind: 'STANDARD' };
  assert.deepEqual(compareShape({ data: [item], meta: { any: 1 } }, leaves), {
    problems: [],
    extra: [],
    checked: 4, // meta's index signature has no leaf value to meet
  });
  // an empty list matches, but nothing inside it was compared
  assert.deepEqual(compareShape({ data: [], meta: {} }, leaves), {
    problems: [],
    extra: [],
    checked: 0,
  });
  // null for a required leaf and an absent optional one are both fine
  assert.deepEqual(
    compareShape({ data: [{ ...item, size: undefined, id: null }], meta: {} }, leaves).problems,
    [],
  );
  assert.deepEqual(compareShape({ data: [{ ...item, owner: 'x' }], meta: {}, more: [] }, leaves), {
    problems: [],
    extra: ['body.data[].owner: string', 'body.more: list'], // meta's keys: index signature
    checked: 4,
  });
  assert.deepEqual(compareShape({ data: { id: 'a' }, meta: {} }, leaves).problems, [
    'body.data: expected a list, got an object',
  ]);
  assert.deepEqual(
    compareShape({ data: [{ id: 7, size: '1', kind: 2 }], meta: {} }, leaves).problems.sort(),
    [
      'body.data[].id: expected string, got a number',
      'body.data[].kind: expected "STANDARD" | "ANALYTICS", got a number',
      'body.data[].public: missing, upstream requires it (boolean)',
      'body.data[].size: expected number | null, got a string',
    ],
  );
  assert.deepEqual(compareShape([], leaves).problems, ['body: expected an object, got a list']);
  // a top-level list of primitives, and a leaf type this does not check
  assert.deepEqual(compareShape(['a', 1], [{ segs: ['[]'], text: 'string' }]).problems, [
    'body[]: expected string, got a number',
  ]);
  assert.deepEqual(compareShape({ x: 1 }, [{ segs: ['x'], text: '{a: string}' }]).problems, []);
  console.log('routes.mjs self-check passed');
}
