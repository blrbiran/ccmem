#!/usr/bin/env node
/**
 * Spec 2026-12-09-warm-hook-service-design.md §6 step 2 and §7 bench: the warm service against the inline hook on a COPY
 * of a real store, with real prompts, real embeddings. Never touches the person's store or their projects:
 *
 *   node docs/research/2026-12-09-warm-hook-bench.mjs --store <copy of global.db> --config <config.json> \
 *        --cases <cases.jsonl with {prompt, sessionId, projectKey}> --out <empty dir> [--limit N] [--baseline <checkout>]
 *
 * --mode session-start|stop (round seven, §11 A4): the same rotation for another hook; the case's own transcript
 * (~/.claude/projects/<project>/<sessionId>.jsonl, read only) is passed when it exists.
 *
 * --baseline (round seven, §11): two more roots run another checkout's hook, inline and through its own service, in the
 * same rotation -- a before/after under the same machine load, and every case's output compared with the old code's.
 *
 * Two roots get a byte copy of --store; A runs inline, B runs through a service started from this checkout. Each case
 * runs on both (alternating which goes first), in its own scratch git repo whose origin gives the case's projectKey.
 * Prints per-path wall-clock p50/p90/max of the hook process and every case whose stdout or context file differs.
 * The config copies hold whatever --config holds (credentials included): written 0600 under --out, removed at the end.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, loadavg } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) => (word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]]] : pairs), []));
for (const need of ['store', 'config', 'cases', 'out']) if (!args[need]) throw new Error(`--${need} is required`);
const limit = Number(args.limit ?? Infinity);
const MODE = args.mode ?? 'prompt-submit';
const out = path.resolve(args.out);
mkdirSync(out, { recursive: true, mode: 0o700 });

const cases = readFileSync(args.cases, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).slice(0, limit);
const baseConfig = JSON.parse(readFileSync(args.config, 'utf8'));

function root(name, serviceOn) {
  const dir = path.join(out, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(args.store, path.join(dir, 'global.db'));
  const config = path.join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ ...baseConfig, hook_service: { enabled: serviceOn } }), { mode: 0o600 });
  chmodSync(config, 0o600);
  return dir;
}

function env(dataRoot) {
  const e = { ...process.env, CCMEM_DATA_ROOT: dataRoot };
  delete e.CCMEM_CONFIG_PATH;
  delete e.CCMEM_INTERNAL;
  return e;
}

const projects = new Map();
function projectFor(projectKey) {
  if (!projects.has(projectKey)) {
    const dir = path.join(out, 'projects', String(projects.size));
    mkdirSync(dir, { recursive: true });
    spawnSync('git', ['init', '-q', dir]);
    if (projectKey && !projectKey.startsWith('path:')) spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', `https://${projectKey}.git`]);
    projects.set(projectKey, dir);
  }
  return projects.get(projectKey);
}

const loadStart = loadavg();
const BASELINE = args.baseline ? path.resolve(args.baseline) : null;
// name -> { dir, code, service }
const roots = { inline: { dir: root('inline', false), code: REPO }, service: { dir: root('service', true), code: REPO, service: true } };
if (BASELINE) {
  roots['base-inline'] = { dir: root('base-inline', false), code: BASELINE };
  roots['base-service'] = { dir: root('base-service', true), code: BASELINE, service: true };
}
const hosts = [];
for (const r of Object.values(roots).filter((entry) => entry.service)) {
  hosts.push(spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    const { startHookService } = await import(${JSON.stringify(path.join(r.code, 'scripts', 'daemon', 'hook-service-host.mjs'))});
    const h = startHookService({ root: process.env.CCMEM_DATA_ROOT, dbPath: process.env.CCMEM_DATA_ROOT + '/global.db' });
    const keep = setInterval(() => {}, 1000);
    process.on('SIGTERM', async () => { await h?.stop(); clearInterval(keep); process.exit(0); });
  `], { env: env(r.dir), stdio: ['ignore', 'ignore', 'inherit'] }));
}
const until = Date.now() + 60_000;
for (const r of Object.values(roots).filter((entry) => entry.service)) {
  while (!existsSync(path.join(r.dir, 'hook.sock'))) {
    if (Date.now() > until) throw new Error('service did not listen');
    spawnSync('sleep', ['0.05']);
  }
}

function run(name, mode, input) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', path.join(roots[name].code, 'scripts', 'hook.mjs'), mode], {
    encoding: 'utf8', env: env(roots[name].dir), input: JSON.stringify(input), timeout: 30_000
  });
  return { ...result, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

const names = Object.keys(roots);
const times = Object.fromEntries(names.map((name) => [name, []]));
const differences = [];
let equal = 0;
// The first request after the service listens, timed apart: before §11 A1 it built the resident index.
const firstRequestMs = {};
for (const name of names) {
  firstRequestMs[name] = Math.round(run(name, 'prompt-submit', { session_id: 'bench-warmup', cwd: projectFor('github.com/bench/warmup'), prompt: 'warm up' }).ms);
}

for (const [i, c] of cases.entries()) {
  const cwd = projectFor(c.projectKey);
  const transcript = c.project ? path.join(homedir(), '.claude', 'projects', c.project, `${c.sessionId}.jsonl`) : null;
  const input = MODE === 'prompt-submit'
    ? { session_id: c.sessionId, cwd, prompt: c.prompt }
    : { session_id: c.sessionId, cwd, ...(transcript && existsSync(transcript) ? { transcript_path: transcript } : {}) };
  const contextFile = path.join(cwd, '.ccmem', `context-${c.sessionId}.md`);
  const order = names.map((_, k) => names[(i + k) % names.length]);
  const seen = {};
  for (const which of order) {
    const r = run(which, MODE, input);
    if (r.status !== 0) throw new Error(`${which} hook failed on case ${c.id}: ${r.stderr}`);
    times[which].push(r.ms);
    seen[which] = { stdout: r.stdout, context: existsSync(contextFile) ? readFileSync(contextFile, 'utf8') : null };
    rmSync(contextFile, { force: true });
  }
  const unequal = names.filter((name) => seen[name].stdout !== seen.inline.stdout || seen[name].context !== seen.inline.context);
  if (unequal.length === 0) equal += 1;
  else differences.push({ id: c.id, unequal });
}

for (const host of hosts) host.kill('SIGTERM');
for (const name of names) rmSync(path.join(out, name, 'config.json'), { force: true });

const q = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
};
const linesOf = (name) => readFileSync(path.join(roots[name].dir, 'metrics.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line)).filter((line) => line.session_id !== 'bench-warmup');
const businessMs = Object.fromEntries(names.map((name) => {
  const v = linesOf(name).map((line) => line.ms_business).filter((x) => typeof x === 'number');
  return [name, { p50: q(v, 0.5), p90: q(v, 0.9) }];
}));
console.log(JSON.stringify({
  cases: cases.length,
  equal,
  differences,
  servedByService: Object.fromEntries(names.filter((name) => roots[name].service).map((name) => [name, linesOf(name).filter((line) => line.hook_path === 'service').length])),
  loadavg: { start: loadStart.map((x) => Math.round(x)), end: loadavg().map((x) => Math.round(x)) },
  firstRequestMs,
  wallMs: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, { p50: q(v, 0.5), p90: q(v, 0.9), max: q(v, 1) }])),
  businessMs
}, null, 2));
