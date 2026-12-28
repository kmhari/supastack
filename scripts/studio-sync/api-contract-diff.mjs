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
//   --manifest <p>   route manifest from dump-routes.sh (default: ./route-manifest.json)
//   --coverage       list every upstream operation at head that we do not answer
//                    (the counts always print; this adds the paths)
//   --json           emit machine-readable findings instead of the report
//   --probe <url>    also GET every implemented route on a running api and check
//                    its JSON against head. Read-only. Needs SUPASTACK_PROBE_TOKEN
//                    in the environment, plus --ref <project> and --org <slug> to
//                    fill `{ref}` and `{slug}`; routes with other params are skipped.
//
// Exit: 0 no actionable drift | 1 endpoints we implement moved, a probed
//       response does not match upstream, or the triage list is out of date
//       | 2 usage error

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import ts from 'typescript';
import { loadManifest, loadTriage, printJsonAndExit, routeTable, shape } from './routes.mjs';

const UPSTREAM_REPO = 'supabase/supabase';
const FORK_REPO = 'kmhari/supabase';
const PATCH_BRANCH = 'supastack-studio';
const MAIN_BRANCH = 'master';

const argv = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--json' || argv[i] === '--coverage') opts[argv[i].slice(2)] = true;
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

const routes = routeTable(loadManifest(resolvePath(opts.manifest ?? 'route-manifest.json')));
const triageByShape = loadTriage();

// Three independent contracts, and missing any one hides real breakage:
//   platform — what the Studio bundle calls; our api is the only thing serving it
//   v1       — the Management API compatibility surface. Per AGENTS.md upstream is
//              canonical here and we must never invent or drift it. It is also what
//              the unmodified supabase CLI and MCP clients talk to.
//   v2       — a NEW envelope (JSON:API `{data,links}`), not a reissue of v1: only
//              members and projects have a v1 counterpart and v1 keeps both. Studio
//              reaches it on the same client as the other two (fetchers.ts sets one
//              baseUrl), so a v2 call it starts making lands on OUR api.
//
// `types` is a candidate list, newest name first — see resolveTypesFile.
// `match` scopes the UPSTREAM side only. Our side is the route manifest, asked
// one method and path at a time, so no surface needs to know where we mount it.
const SURFACES = [
  {
    name: 'platform',
    types: ['packages/api-types/types/platform.d.ts'],
    match: /^\/platform\//,
    consumer: 'a rebuilt Studio may 404',
  },
  {
    name: 'v1 (Management API)',
    types: ['packages/api-types/types/api-v1.d.ts', 'packages/api-types/types/api.d.ts'],
    match: /^\/v1\//,
    consumer: 'the supabase CLI / MCP clients hit the 501 catch-all',
  },
  {
    name: 'v2',
    types: ['packages/api-types/types/api-v2.d.ts'],
    // Not /^\/v2\//: the v2 spec file also declares `/v1/webhooks/events`, which
    // api-v1.d.ts does not carry. Matching only /v2 leaves that path declared by
    // upstream and reported by no surface. Scope is "whatever this file declares".
    match: /^\/v[0-9]+\//,
    consumer: 'a Studio screen calling v2 gets our 404 — cross-check studio-demand-diff',
  },
];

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

  const baseByShape = new Map([...basePaths].map(([p, body]) => [shape(p), { path: p, body }]));
  const headByShape = new Map([...headPaths].map(([p, body]) => [shape(p), { path: p, body }]));
  const methodsOf = (body) => [...new Set(body.map((l) => l.segs[0]))];
  // The methods of an upstream path that a handler of OURS answers. A proxied
  // path is not ours to keep in shape: we forward whatever upstream defines.
  const ours = (s, body) => methodsOf(body).filter((m) => routes.answer(m, s).kind === 'own');

  const removed = []; // we implement it; upstream deleted it
  const changed = []; // we implement it; upstream reshaped it
  const added = []; // upstream added it; we do not answer it
  const probeTargets = []; // we implement GET and head defines a JSON 200 for it

  for (const [s, inBase] of baseByShape) {
    if (headByShape.has(s)) continue;
    const methods = ours(s, inBase.body);
    if (methods.length) removed.push({ path: inBase.path, methods });
  }

  // Every operation upstream declares at head, and what answers it here. This is
  // the part that does not depend on base: a path that was always missing shows
  // up in no diff, only in this table.
  const coverage = [];
  const servedTriage = [];
  for (const [s, inHead] of headByShape) {
    const triage = triageByShape.get(s) ?? null;
    const methods = {};
    for (const m of methodsOf(inHead.body)) {
      const { kind } = routes.answer(m, s);
      methods[m] = kind === 'own' || kind === 'proxy' ? kind : triage ? 'triaged' : kind;
    }
    coverage.push({ path: inHead.path, methods });
    const mine = ours(s, inHead.body);
    if (triage && mine.length) servedTriage.push(s);

    if (mine.includes('GET')) {
      const leaves = inHead.body.filter((l) => JSON_200.every((seg, i) => l.segs[i] === seg));
      if (leaves.length) probeTargets.push({ path: inHead.path, leaves });
    }

    const inBase = baseByShape.get(s);
    if (!inBase) {
      if (!Object.values(methods).some((k) => k === 'own' || k === 'proxy'))
        added.push({ path: inHead.path, triage });
      continue;
    }
    // Only the methods we answer: a reshaped POST is not our breakage when we
    // serve GET alone. The POST itself is in the coverage table.
    const leavesOf = (body) =>
      new Map(body.filter((l) => mine.includes(l.segs[0])).map((l) => [leafKey(l.segs), l.text]));
    const was = leavesOf(inBase.body);
    const now = leavesOf(inHead.body);
    const diff = [];
    for (const [k, v] of now) {
      if (!was.has(k)) diff.push(`+ ${k}: ${v}`);
      else if (was.get(k) !== v) diff.push(`~ ${k}: ${delta(was.get(k), v)}`);
    }
    for (const [k, v] of was) if (!now.has(k)) diff.push(`- ${k}: ${v}`);
    diff.sort((x, y) => risk(x) - risk(y));
    if (diff.length) changed.push({ path: inHead.path, methods: mine, diff });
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
      implemented: coverage.filter((c) => Object.values(c.methods).includes('own')).length,
    },
    removed,
    changed,
    added,
    coverage,
    servedTriage,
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
    if (problems.length) out.mismatched.push({ path: t.path, problems });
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
// The other direction: an entry for a path one of our handlers now answers. It
// still reads "we do not serve this, because…", which is false, and the gate it
// names no longer protects anything.
const servedTriage = [...new Set(reports.flatMap((r) => r.servedTriage))];
const actionable =
  reports.reduce((n, r) => n + r.removed.length + r.changed.length, 0) +
  staleTriage.length +
  servedTriage.length +
  (probed?.mismatched.length ?? 0);

if (opts.json)
  await printJsonAndExit(
    { base, head, surfaces: reports, staleTriage, servedTriage, probed },
    actionable ? 1 : 0,
  );

// What does not answer: the 501 catch-all on /v1, and a plain 404 elsewhere.
const UNANSWERED = { 501: '501', none: '404' };
let unanswered = 0;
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
    `  ${r.counts.upstreamBase} -> ${r.counts.upstreamHead} upstream paths | ${r.counts.implemented} with a handler of ours` +
      (bn === hn ? `  [${hn}]` : `  [${bn} -> ${hn}]`) +
      '\n',
  );

  if (r.removed.length) {
    console.log(`  BREAKING — we implement it, upstream deleted it (${r.removed.length})`);
    for (const x of r.removed) console.log(`    ${x.methods.join(' ')} ${x.path}`);
    console.log();
  }
  if (r.changed.length) {
    console.log(
      `  CHANGED — we implement it, upstream reshaped the operation (${r.changed.length})`,
    );
    for (const x of r.changed) {
      console.log(`    ${x.methods.join(' ')} ${x.path}`);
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

  const tally = { own: 0, proxy: 0, triaged: 0, 501: 0, none: 0 };
  for (const c of r.coverage) for (const kind of Object.values(c.methods)) tally[kind]++;
  unanswered += tally[501] + tally.none;
  console.log(
    `  at head: ${Object.values(tally).reduce((a, b) => a + b)} operations | ${tally.own} our handler | ` +
      `${tally.proxy} proxied | ${tally.triaged} triaged | ${tally[501]} 501 catch-all | ${tally.none} unanswered (404)\n`,
  );
  if (opts.coverage) {
    for (const c of r.coverage) {
      const open = Object.entries(c.methods).filter(([, kind]) => kind in UNANSWERED);
      if (open.length)
        console.log(
          `    ${c.path}  ${open.map(([m, kind]) => `${m} ${UNANSWERED[kind]}`).join(', ')}`,
        );
    }
    console.log();
  }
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
      console.log(`    ${x.path}`);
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

if (staleTriage.length || servedTriage.length) {
  console.log(`── triage list (unserved-triage.json) ─────────────────────────────────────────`);
  if (staleTriage.length) {
    console.log(
      `\n  STALE — we justify not serving it, no upstream spec declares it (${staleTriage.length})`,
    );
    for (const x of staleTriage) console.log(`    ${x}`);
  }
  if (servedTriage.length) {
    console.log(
      `\n  STALE — we justify not serving it, and a handler of ours answers it (${servedTriage.length})`,
    );
    for (const x of servedTriage) console.log(`    ${x}`);
  }
  console.log();
}

console.log(
  `  ${actionable} actionable finding(s)` +
    (added.length ? `, ${added.length} new upstream path(s) to triage` : '') +
    (unanswered && !opts.coverage
      ? `, ${unanswered} upstream operation(s) unanswered — list them with --coverage`
      : '') +
    '\n',
);
process.exit(actionable ? 1 : 0);
