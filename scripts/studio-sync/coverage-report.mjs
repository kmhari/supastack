#!/usr/bin/env node
// coverage-report.mjs — one HTML page for the whole comparison.
//
// api-contract-diff answers "what does upstream declare, and do we answer it";
// studio-demand-diff answers "what does Studio call, and do we answer it". Read
// apart, neither shows the row that matters most: an operation Studio calls
// AND nothing here answers. This joins both on method + path and writes one
// self-contained page (no network, no build step) you can open or hand on.
//
// Usage:
//   scripts/studio-sync/dump-routes.sh route-manifest.json
//   node scripts/studio-sync/coverage-report.mjs <studio-checkout> [options]
//
//   --manifest <path>  route manifest (default: ./route-manifest.json)
//   --base, --head     passed to api-contract-diff
//   --out <path>       page to write (default: ./studio-coverage.html)
//   --probe <url>, --ref, --org   passed to api-contract-diff; each probed
//                      operation's verdict leads its Note (needs SUPASTACK_PROBE_TOKEN)
//
// Exit: 0 page written | 2 usage error or a script it runs failed

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest, loadTriage, moduleOf, routeTable, shape } from './routes.mjs';

const argv = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
  else positional.push(argv[i]);
}

const studioRoot = positional[0] ?? process.env.SUPABASE_FORK_DIR;
if (!studioRoot) {
  console.error(
    `usage: ${process.argv[1]} <studio-checkout-dir> [--manifest <path>] [--out <path>]`,
  );
  process.exit(2);
}

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const manifestPath = resolve(opts.manifest ?? 'route-manifest.json');
const manifest = loadManifest(manifestPath);
const routes = routeTable(manifest);
const triage = loadTriage();

function run(script, extra = []) {
  const r = spawnSync(
    process.execPath,
    [here(script), studioRoot, '--manifest', manifestPath, '--json', ...extra],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  // Exit 1 means "there are findings"; the JSON is still on stdout.
  if (r.status !== 0 && r.status !== 1) {
    process.stderr.write(r.stderr || `${script} did not run\n`);
    process.exit(2);
  }
  return JSON.parse(r.stdout);
}

const refs = ['base', 'head', 'probe', 'ref', 'org'].flatMap((k) =>
  opts[k] ? [`--${k}`, opts[k]] : [],
);
const contract = run('./api-contract-diff.mjs', refs);
// --probe: one short verdict per probed operation, shown at the head of its note.
const probeNote = new Map(
  (contract.probed?.rows ?? []).map((r) => [
    `${r.method} ${shape(r.path)}`,
    {
      ok: r.checked?.startsWith('0/')
        ? 'Live probe: matches, but no field value came back to compare.'
        : 'Live probe: matches upstream.',
      differs: `Live probe: shape differs (${r.problems?.length}).`,
      error: `Live probe: answered ${r.status}.`,
      'not probed': `Live probe: not probed, ${r.reason}.`,
    }[r.result],
  ]),
);
const demand = run('./studio-demand-diff.mjs');

// One row per operation, keyed by method + path shape so `{ref}` upstream and
// `{projectRef}` in a Studio call site land on the same row.
const rows = new Map();
const note = (method, path, answer) => {
  const live = probeNote.get(`${method} ${shape(path)}`);
  return live ? `${live} ${baseNote(method, path, answer)}` : baseNote(method, path, answer);
};
const baseNote = (method, path, answer) => {
  if (answer === 'proxy') return `Forwarded by ${routes.answer(method, path).via}`;
  if (answer !== 'triaged') return '';
  const t = triage.get(shape(path));
  return t.gate ? `${t.reason} Gate: ${t.gate}` : t.reason;
};
for (const surface of contract.surfaces)
  for (const { path, methods } of surface.coverage)
    for (const [method, answer] of Object.entries(methods)) {
      const key = `${method} ${shape(path)}`;
      if (!rows.has(key))
        rows.set(key, {
          method,
          path,
          answer,
          upstream: true,
          studio: '',
          note: note(method, path, answer),
          module: moduleOf(path),
        });
    }
for (const call of demand.calls) {
  const [method, path] = call.call.split(' ');
  const key = `${method} ${shape(path)}`;
  const answer =
    call.kind === 'own' || call.kind === 'proxy' ? call.kind : call.triage ? 'triaged' : call.kind;
  if (rows.has(key)) rows.get(key).studio = call.file;
  else
    rows.set(key, {
      method,
      path,
      answer,
      upstream: false,
      studio: call.file,
      note: note(method, path, answer),
      module: moduleOf(path),
    });
}

const headSha = spawnSync('git', ['rev-parse', '--short=10', contract.head], {
  cwd: studioRoot,
  encoding: 'utf8',
}).stdout.trim();

const data = {
  // No local paths in here: the page is meant to be passed around.
  meta: {
    head: `${contract.head} @ ${headSha}`,
    base: contract.base.slice(0, 10),
    routes: manifest.length,
    generated: new Date().toISOString().slice(0, 10),
  },
  rows: [...rows.values()],
  opaque: demand.opaque,
  drift: contract.surfaces.flatMap((s) => [
    ...s.removed.map((x) => `Upstream removed ${x.methods.join(' ')} ${x.path}`),
    ...s.changed.map((x) => `Upstream reshaped ${x.methods.join(' ')} ${x.path}`),
    ...s.added.filter((x) => !x.triage).map((x) => `New upstream, not triaged: ${x.path}`),
  ]),
  triageProblems: [
    ...contract.staleTriage.map((p) => `Triaged, but upstream no longer declares it: ${p}`),
    ...contract.servedTriage.map((p) => `Triaged, but a handler of ours answers it: ${p}`),
  ],
};

const out = resolve(opts.out ?? 'studio-coverage.html');
const page = readFileSync(here('./coverage-report.template.html'), 'utf8');
// `<` escaped so no path or note can close the script element early.
writeFileSync(
  out,
  page.replace('__DATA__', () => JSON.stringify(data).replace(/</g, '\\u003c')),
);

const open = data.rows.filter((r) => r.studio && (r.answer === '501' || r.answer === 'none'));
console.log(`wrote ${out}`);
console.log(
  `  ${data.rows.length} operations | ${open.length} called by Studio with no answer and no triage note`,
);
