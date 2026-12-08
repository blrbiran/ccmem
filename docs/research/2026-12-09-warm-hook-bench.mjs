#!/usr/bin/env node
/**
 * Spec 2026-12-09-warm-hook-service-design.md §6 step 2 and §7 bench: the warm service against the inline hook on a COPY
 * of a real store, with real prompts, real embeddings. Never touches the person's store or their projects:
 *
 *   node docs/research/2026-12-09-warm-hook-bench.mjs --store <copy of global.db> --config <config.json> \
 *        --cases <cases.jsonl with {prompt, sessionId, projectKey}> --out <empty dir> [--limit N]
 *
 * Two roots get a byte copy of --store; A runs inline, B runs through a service started from this checkout. Each case
 * runs on both (alternating which goes first), in its own scratch git repo whose origin gives the case's projectKey.
 * Prints per-path wall-clock p50/p90/max of the hook process and every case whose stdout or context file differs.
 * The config copies hold whatever --config holds (credentials included): written 0600 under --out, removed at the end.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) => (word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]]] : pairs), []));
for (const need of ['store', 'config', 'cases', 'out']) if (!args[need]) throw new Error(`--${need} is required`);
const limit = Number(args.limit ?? Infinity);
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

const inlineRoot = root('inline', false);
const serviceRoot = root('service', true);
const host = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
  const { startHookService } = await import(${JSON.stringify(path.join(REPO, 'scripts', 'daemon', 'hook-service-host.mjs'))});
  const h = startHookService({ root: process.env.CCMEM_DATA_ROOT, dbPath: process.env.CCMEM_DATA_ROOT + '/global.db' });
  const keep = setInterval(() => {}, 1000);
  process.on('SIGTERM', async () => { await h?.stop(); clearInterval(keep); process.exit(0); });
`], { env: env(serviceRoot), stdio: ['ignore', 'ignore', 'inherit'] });
const until = Date.now() + 30_000;
while (!existsSync(path.join(serviceRoot, 'hook.sock'))) {
  if (Date.now() > until) throw new Error('service did not listen');
  spawnSync('sleep', ['0.05']);
}

function run(dataRoot, mode, input) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', path.join(REPO, 'scripts', 'hook.mjs'), mode], {
    encoding: 'utf8', env: env(dataRoot), input: JSON.stringify(input), timeout: 30_000
  });
  return { ...result, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

const times = { inline: [], service: [] };
const differences = [];
let equal = 0;
// Warm-up outside the measurement: the first service request builds the resident index.
run(serviceRoot, 'prompt-submit', { session_id: 'bench-warmup', cwd: projectFor('github.com/bench/warmup'), prompt: 'warm up' });
run(inlineRoot, 'prompt-submit', { session_id: 'bench-warmup', cwd: projectFor('github.com/bench/warmup'), prompt: 'warm up' });

for (const [i, c] of cases.entries()) {
  const cwd = projectFor(c.projectKey);
  const input = { session_id: c.sessionId, cwd, prompt: c.prompt };
  const contextFile = path.join(cwd, '.ccmem', `context-${c.sessionId}.md`);
  const order = i % 2 === 0 ? ['inline', 'service'] : ['service', 'inline'];
  const seen = {};
  for (const which of order) {
    const r = run(which === 'inline' ? inlineRoot : serviceRoot, 'prompt-submit', input);
    if (r.status !== 0) throw new Error(`${which} hook failed on case ${c.id}: ${r.stderr}`);
    times[which].push(r.ms);
    seen[which] = { stdout: r.stdout, context: existsSync(contextFile) ? readFileSync(contextFile, 'utf8') : null };
    rmSync(contextFile, { force: true });
  }
  if (seen.inline.stdout === seen.service.stdout && seen.inline.context === seen.service.context) equal += 1;
  else differences.push({ id: c.id, stdout: seen.inline.stdout === seen.service.stdout, context: seen.inline.context === seen.service.context });
}

host.kill('SIGTERM');
for (const name of ['inline', 'service']) rmSync(path.join(out, name, 'config.json'), { force: true });

const q = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
};
const metricPaths = readFileSync(path.join(serviceRoot, 'metrics.jsonl'), 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line)).filter((line) => line.session_id !== 'bench-warmup').map((line) => line.hook_path);
console.log(JSON.stringify({
  cases: cases.length,
  equal,
  differences,
  servedByService: metricPaths.filter((p) => p === 'service').length,
  wallMs: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, { p50: q(v, 0.5), p90: q(v, 0.9), max: q(v, 1) }]))
}, null, 2));
