#!/usr/bin/env node
/**
 * Concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.6, criteria A6/A7 (and P1 with --service-clamp
 * none): does the hook service answer inside the client's 100 ms window while its compute thread is busy, measured
 * against controls under the same machine load at the same instants?
 *
 *   node docs/research/2026-12-10-acceptor-probe.mjs --store <.backup copy of global.db> --cases <cases.jsonl> \
 *        --out <empty dir> [--code <checkout>] [--config <config.json>] [--service-clamp utility|none] \
 *        [--seconds 300] [--min-load 40]
 *
 * Setup: a copy of --store in <out>/root, --config's keys (read only; written 0600, removed at the end) with a fake
 * embedding provider (transformers-local under CCMEM_TEST_MODE=1: deterministic stub vectors, no model, no network),
 * HOME pointed at <out>/home. The service host from --code (default: this checkout) runs under `taskpolicy -c utility`,
 * the PRI 20 clamp the launchd daemon has (--service-clamp none: the shell's priority, the (p) candidate). Next to it:
 *   - a null thread inside the service process (a worker that only answers pings);
 *   - a clamped control: an outside process at `taskpolicy -c utility` that refuses at once;
 *   - an unclamped control: the same at the shell's priority.
 * Load: one generator replays the cases' prompts through the service, pausing as long as each took, so the compute
 * thread is busy about half the time. Rule 17: every replayed request runs in a fresh temporary cwd under <out>, never
 * the case's own cwd (the handlers write .ccmem/context-*.md and .git/info/exclude under cwd).
 * Measurement: every 100 ms, time to the first answer line from each target: the service's verdict (`ready` or a
 * refusal: what the client's window waits for), the null thread's pong, each control's refusal.
 *
 * Exit: 2 when load1 < --min-load at start (not a pass: wait for real load, never synthesise it); 0 when the acceptor's
 * p99 <= max(20 ms, 2 x clamped-control p99) and count(> 100 ms) <= clamped-control count + 1; 1 otherwise.
 * Prints the service process's RSS after warm-up and at the end (A7), and `uptime` at start and end.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { loadavg } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) => (word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]]] : pairs), []));
for (const need of ['store', 'cases', 'out']) if (!args[need]) throw new Error(`--${need} is required`);
const CODE = path.resolve(args.code ?? HERE);
const SECONDS = Number(args.seconds ?? 300);
const MIN_LOAD = Number(args['min-load'] ?? 40);
const CLAMP = args['service-clamp'] ?? 'utility';
const out = path.resolve(args.out);
const uptime = () => spawnSync('uptime', { encoding: 'utf8' }).stdout.trim();

const uptimeStart = uptime();
const load1 = loadavg()[0];
if (load1 < MIN_LOAD) {
  console.log(JSON.stringify({ verdict: 'invalid: load too low', load1, minLoad: MIN_LOAD, uptime: uptimeStart }));
  process.exit(2);
}

mkdirSync(out, { recursive: true, mode: 0o700 });
const root = path.join(out, 'root');
const home = path.join(out, 'home');
const scratch = path.join(out, 'cwds');
for (const dir of [root, home, scratch]) mkdirSync(dir, { recursive: true, mode: 0o700 });
copyFileSync(args.store, path.join(root, 'global.db'));
const baseConfig = args.config ? JSON.parse(readFileSync(args.config, 'utf8')) : {};
const configPath = path.join(root, 'config.json');
writeFileSync(configPath, JSON.stringify({
  ...baseConfig,
  embedding: { ...(baseConfig.embedding ?? {}), enabled: true, provider: 'transformers-local' },
  hook_service: { ...(baseConfig.hook_service ?? {}), enabled: true }
}), { mode: 0o600 });

const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', HOME: home };
for (const key of ['CCMEM_CONFIG_PATH', 'CCMEM_INTERNAL', 'CCMEM_TEST_HOOK_MODULE']) delete env[key];
const clamp = (argv, on) => (on ? ['taskpolicy', ['-c', 'utility', ...argv]] : [argv[0], argv.slice(1)]);

const sockets = { service: path.join(root, 'hook.sock'), nullThread: path.join(out, 'null.sock'), clamped: path.join(out, 'ctl-clamped.sock'), unclamped: path.join(out, 'ctl-free.sock') };
const hostScript = `
  const { Worker } = await import('node:worker_threads');
  const { startHookService } = await import(${JSON.stringify(pathToFileURL(path.join(CODE, 'scripts', 'daemon', 'hook-service-host.mjs')).href)});
  const host = startHookService({ root: process.env.CCMEM_DATA_ROOT, dbPath: process.env.CCMEM_DATA_ROOT + '/global.db' });
  const nullThread = new Worker(\`
    const { createServer } = process.getBuiltinModule('node:net');
    try { process.getBuiltinModule('node:fs').unlinkSync(${JSON.stringify(sockets.nullThread)}); } catch {}
    createServer((s) => { s.on('error', () => {}); s.on('data', () => s.end('pong\\\\n')); }).listen(${JSON.stringify(sockets.nullThread)});
  \`, { eval: true });
  const keep = setInterval(() => {}, 1000);
  process.on('SIGTERM', async () => { await host?.stop(); await nullThread.terminate(); clearInterval(keep); process.exit(0); });
`;
const controlScript = (socketPath) => `
  const { createServer } = process.getBuiltinModule('node:net');
  try { process.getBuiltinModule('node:fs').unlinkSync(${JSON.stringify(socketPath)}); } catch {}
  createServer((s) => { s.on('error', () => {}); s.on('data', () => s.end('{"refused":"control"}\\n')); }).listen(${JSON.stringify(socketPath)});
`;
const children = [];
const start = (argv, on) => {
  const [cmd, rest] = clamp(argv, on);
  const child = spawn(cmd, rest, { env, stdio: ['ignore', 'ignore', 'inherit'] });
  children.push(child);
  return child;
};
const host = start([process.execPath, '--no-warnings', '--input-type=module', '-e', hostScript], CLAMP === 'utility');
start([process.execPath, '-e', controlScript(sockets.clamped)], true);
start([process.execPath, '-e', controlScript(sockets.unclamped)], false);
const cleanup = () => {
  for (const child of children) child.kill('SIGTERM');
  rmSync(configPath, { force: true });
};
process.on('exit', cleanup);
const ready = Date.now() + 120_000;
while (!Object.values(sockets).every((s) => existsSync(s))) {
  if (Date.now() > ready) throw new Error(`not listening: ${Object.entries(sockets).filter(([, s]) => !existsSync(s)).map(([k]) => k)}`);
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const { PROTOCOL_VERSION, callHookService } = await import(pathToFileURL(path.join(CODE, 'scripts', 'lib', 'hook-service.mjs')).href);
const rssKb = () => Number(spawnSync('ps', ['-o', 'rss=', '-p', String(host.pid)], { encoding: 'utf8' }).stdout.trim());
const pri = () => spawnSync('ps', ['-o', 'pri=,nice=', '-p', String(host.pid)], { encoding: 'utf8' }).stdout.trim();

/** Time from connect to the first answer line. */
function firstLine(socketPath, line) {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => finish('timeout'), 5000);
    function finish(answer) {
      clearTimeout(timer);
      socket.destroy();
      resolve({ ms: performance.now() - started, answer });
    }
    socket.on('error', (error) => finish(`error:${error.code}`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at !== -1) finish(buffer.slice(0, at));
    });
    socket.on('connect', () => socket.write(`${line}\n`));
  });
}

// Warm-up: the service is listening only after its compute thread warmed; one request through it.
const cases = readFileSync(args.cases, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const request = (hookData, deadlineMs) => ({ v: PROTOCOL_VERSION, mode: 'prompt-submit', argv: [], hookData, env, root, deadlineMs });
async function serve(prompt) {
  const cwd = mkdtempSync(path.join(scratch, 'c-'));
  const started = performance.now();
  const answer = await callHookService({ socketPath: sockets.service, request: request({ session_id: `probe-${path.basename(cwd)}`, cwd, prompt }, 4500), deadlineMs: 4500 });
  const ms = performance.now() - started;
  rmSync(cwd, { recursive: true, force: true });
  return { ms, status: answer.status === 'refused' ? `refused:${answer.reason}` : answer.status };
}
const warm = await serve(cases[0].prompt);
const rssAfterWarmKb = rssKb();
const priority = pri();

const endAt = Date.now() + SECONDS * 1000;
let busy = false;
const served = {};
const generator = (async () => {
  for (let i = 0; Date.now() < endAt; i += 1) {
    busy = true;
    const { ms, status } = await serve(cases[i % cases.length].prompt);
    busy = false;
    served[status] = (served[status] ?? 0) + 1;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
})();

const probeLine = JSON.stringify({ v: PROTOCOL_VERSION, mode: 'stop', argv: [], hookData: {}, env: {}, root, deadlineMs: 1 });
const samples = [];
await new Promise((resolve) => {
  const tick = setInterval(async () => {
    if (Date.now() >= endAt) {
      clearInterval(tick);
      resolve();
      return;
    }
    const wasBusy = busy;
    const [service, nullThread, clamped, unclamped] = await Promise.all([
      firstLine(sockets.service, probeLine), firstLine(sockets.nullThread, 'ping'), firstLine(sockets.clamped, '{"v":0}'), firstLine(sockets.unclamped, '{"v":0}')
    ]);
    samples.push({ busy: wasBusy, service, nullThread, clamped, unclamped });
  }, 100);
});
await generator;
const rssEndKb = rssKb();
const uptimeEnd = uptime();

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] * 10) / 10;
  return { n: sorted.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: q(1), over100: sorted.filter((x) => x > 100).length };
};
const table = (subset) => Object.fromEntries(['service', 'nullThread', 'clamped', 'unclamped'].map((k) => [k, stats(subset.map((s) => s[k].ms))]));
const all = table(samples);
const whileBusy = table(samples.filter((s) => s.busy));
const bound = (target) => all[target].p99 <= Math.max(20, 2 * all.clamped.p99) && all[target].over100 <= all.clamped.over100 + 1;
const verdicts = {};
for (const s of samples) verdicts[s.service.answer] = (verdicts[s.service.answer] ?? 0) + 1;
const pass = bound('service');
console.log(JSON.stringify({
  code: CODE,
  serviceClamp: CLAMP,
  servicePriNice: priority,
  uptime: { start: uptimeStart, end: uptimeEnd },
  seconds: SECONDS,
  warmUp: warm,
  rssKb: { afterWarm: rssAfterWarmKb, end: rssEndKb },
  load: served,
  serviceVerdicts: verdicts,
  all,
  whileBusy,
  bounds: {
    p99Bound: Math.max(20, 2 * all.clamped.p99),
    over100Bound: all.clamped.over100 + 1,
    service: pass,
    nullThread: bound('nullThread'),
    // §4.6 readout for (p): the same bounds against the unclamped control.
    serviceVsUnclamped: all.service.p99 <= Math.max(20, 2 * all.unclamped.p99) && all.service.over100 <= all.unclamped.over100 + 1
  },
  verdict: pass ? 'pass' : 'fail'
}, null, 2));
cleanup();
process.exit(pass ? 0 : 1);
