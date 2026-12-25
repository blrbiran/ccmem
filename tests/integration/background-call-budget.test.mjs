import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Spec 2026-12-25-background-call-budget-design.md §6. A sleeping machine cannot be produced in a test. SIGSTOP of the
// daemon's process and its child together stands in for it: neither runs, and the clock their timers use goes on.
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BUDGET = 2000;

// Runs one background call through the real runTask, as the daemon does, and prints what is left of it.
const DRIVER = `
const { callClaudeP } = await import(process.env.ROOT + '/scripts/daemon/claude-p.mjs');
const { runTask } = await import(process.env.ROOT + '/scripts/daemon/loop.mjs');
const { openDb } = await import(process.env.ROOT + '/scripts/lib/db.mjs');
const db = openDb();
db.prepare("INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('security_audit', '{}', 1, 1, 'queued')").run();
let answer = null;
await runTask(db, db.prepare('SELECT * FROM tasks').get(), async () => {
  answer = await callClaudeP('x', { timeoutMs: Number(process.env.BUDGET), command: process.execPath, args: [process.env.CHILD] });
});
console.log(JSON.stringify({ answer, error: db.prepare('SELECT error_excerpt AS e FROM tasks WHERE id = 1').get().e,
  retries: db.prepare("SELECT attempts, scheduled_for - enqueued_at AS wait FROM tasks WHERE status = 'queued'").all(),
  streaks: db.prepare("SELECT count(*) AS n FROM config_kv WHERE key LIKE 'llm_backend.%'").get().n,
  timers: process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length }));
`;

/** Runs `child` (its own ten steps of 100 ms, then `end`); `stops` are [ms after its start, or after the last stop; ms]. */
async function call(t, end, { stops = [], budget = BUDGET } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-call-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, 'started');
  const child = path.join(root, 'child.mjs');
  writeFileSync(child, `import { writeFileSync } from 'node:fs'; process.stdin.resume(); writeFileSync(${JSON.stringify(started)}, '');
    let n = 0; const timer = setInterval(() => { if (++n === 10) { clearInterval(timer); ${end} } }, 100);`);
  const env = { ...process.env, ROOT, CHILD: child, BUDGET: String(budget), CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1' };
  delete env.CCMEM_CONFIG_PATH;
  const driver = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', DRIVER], { detached: true, env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '', over = false, stopped = 0;
  driver.stdout.on('data', (chunk) => { out += chunk; });
  const closed = new Promise((resolve) => driver.on('close', () => { over = true; resolve(); }));
  const signal = (name) => { try { process.kill(-driver.pid, name); } catch {} };
  const limit = setTimeout(() => signal('SIGKILL'), 25_000);
  while (!existsSync(started) && !over) await sleep(10);
  for (const [after, ms] of stops) {
    await sleep(after);
    if (over) break;
    const from = performance.now();
    signal('SIGSTOP');
    await sleep(ms);
    signal('SIGCONT');
    stopped += performance.now() - from;
  }
  await closed;
  clearTimeout(limit);
  assert.notEqual(out, '', 'the call ended by itself');
  const cost = JSON.parse(readFileSync(path.join(root, 'daemon-cost.jsonl'), 'utf8').trim());
  return { ...JSON.parse(out), cost, ran: cost.monotonic_ms - stopped };
}

const ANSWER = "process.stdout.write('done');";
const NEVER = 'setTimeout(() => {}, 60000);';
const FAIL = "process.stderr.write('socket hang up'); process.exitCode = 1;";

test('1: a call the machine slept through still has the rest of its budget', async (t) => {
  // mutation: one setTimeout for the whole budget -> `claude -p timeout after 2000ms`, red
  const { answer, cost } = await call(t, ANSWER, { stops: [[300, 3000]] });
  assert.equal(answer, 'done');
  assert.equal(cost.timed_out, false);
  assert.ok(cost.monotonic_ms > 3000, `the sleep did fall into the call: ${cost.monotonic_ms}`);
});

test('2: a call that never answers ends after its budget of running time, slept through or not', async (t) => {
  const { answer, error, retries, cost, ran } = await call(t, NEVER, { stops: [[300, 5000]], budget: 4000 });
  assert.equal(answer, null);
  assert.equal(error, 'claude -p timeout after 4000ms');
  assert.equal(cost.timed_out, true);
  assert.equal(cost.timeout_ms, 4000);
  assert.deepEqual(retries, [{ attempts: 1, wait: 60_000 }]);
  // mutation: take the time that passed off, not the slice -> about 1300, red
  assert.ok(ran > 2500 && ran < 7000, `ran for ${ran} ms`);
});

test('4: a call interrupted in every slice is still ended', async (t) => {
  const { cost, ran } = await call(t, NEVER, { stops: Array.from({ length: 6 }, () => [500, 1200]) });
  assert.equal(cost.timed_out, true);
  // mutation: take nothing off for a slice that ran late -> more than 5000, red
  assert.ok(ran < 4500, `ran for ${ran} ms`);
});

test('5: without an interruption the budget is the budget', async (t) => {
  const { cost } = await call(t, NEVER, { budget: 1500 });
  assert.equal(cost.timed_out, true);
  // mutation: always give the extra slice -> 2500, red
  assert.ok(cost.monotonic_ms >= 1500 && cost.monotonic_ms < 2400, `ended after ${cost.monotonic_ms} ms`);
});

test('6: an interrupted call that then fails is retried and says nothing about the backend', async (t) => {
  // mutation: treat it as an ordinary exit -> no retry and a streak, red
  const slept = await call(t, FAIL, { stops: [[300, 3000]] });
  assert.match(slept.error, /exit 1: socket hang up/);
  assert.deepEqual(slept.retries, [{ attempts: 1, wait: 60_000 }]);
  assert.equal(slept.streaks, 0);
  // mutation: give the minute to a used-up quota too -> it no longer waits for the reset, red
  const quota = await call(t, "process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|' + Math.floor(Date.now() / 1000 + 3600) })); process.exitCode = 1;", { stops: [[300, 3000]] });
  assert.ok(quota.retries[0].wait > 3_000_000, `waits ${quota.retries[0].wait} ms`);
  // mutation: treat every failure as an interrupted one -> red
  const awake = await call(t, FAIL);
  assert.deepEqual([awake.retries, awake.streaks], [[], 1]);
});

test('7: a call that is over leaves no timer behind', async (t) => {
  // mutation: do not clear the pending slice -> one timer, which would keep a one-off process alive for the rest of the budget, red
  const { answer, timers } = await call(t, ANSWER, { budget: 10_000 });
  assert.deepEqual([answer, timers], ['done', 0]);
});

// The daemon alone is held, and its child goes on and answers meanwhile.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-call-budget-held-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));
const { callClaudeP } = await import('../../scripts/daemon/claude-p.mjs');

for (const [label, until] of [
  ['longer than its whole budget', 3000],
  // mutation: give the extra slice only after a whole slice's delay -> timeout, red
  ['for less than a slice at its end', 1500]
]) {
  test(`3: an answer that arrived while the daemon was held ${label} is used`, async () => {
    const from = performance.now();
    const pending = callClaudeP('x', { timeoutMs: 1000, command: '/bin/sh', args: ['-c', 'cat >/dev/null; sleep 0.4; printf done'] });
    await sleep(200);
    while (performance.now() - from < until) { /* deliberate: the event loop is held */ }
    // mutation: drop the extra slice -> timeout, red
    assert.equal(await pending, 'done');
  });
}
