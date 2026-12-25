import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Spec 2026-12-25-weekly-synthesis-quota-retry-design.md §6: a week whose quota runs out stops at once and is finished
// by a queued retry that asks only for what is left. Real runTask, dispatchTask, backend choice and child processes; the
// backends are one fake that answers call n with the n-th word of PLAN and logs what it was shown.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-weekly-resume-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CODEX_HOME = path.join(dataRoot, 'codex-home');
process.env.CCMEM_OMP_AGENT_DIR = path.join(dataRoot, 'omp-agent');
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const CALLS = path.join(dataRoot, 'calls');
const FAKE = path.join(dataRoot, 'fake.mjs');
process.env.CCMEM_FAKE_CALLS = CALLS;
writeFileSync(FAKE, `
import fs from 'node:fs';
const [backend, ...args] = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const seen = {};
for (const [, tag] of prompt.matchAll(/tag-(\\w+) note/g)) seen[tag] = (seen[tag] ?? 0) + 1;
const done = fs.existsSync(process.env.CCMEM_FAKE_CALLS) ? fs.readFileSync(process.env.CCMEM_FAKE_CALLS, 'utf8').trim().split('\\n').length : 0;
const kind = prompt.includes('KNOWLEDGE SYNTHESIZER') ? 'cluster' : 'stale';
const shown = Object.keys(seen).sort().map((tag) => tag + seen[tag]).join('+');
fs.appendFileSync(process.env.CCMEM_FAKE_CALLS, (backend === 'claude' ? '' : backend + ' ') + kind + ' ' + shown + '\\n');
const plan = process.env.CCMEM_FAKE_PLAN.split(' ');
const what = plan[done] ?? (plan.at(-1) === '...' ? plan.at(-2) : 'unexpected');
const say = (text) => process.stdout.write(text);
const stop = (code, text) => { process.stderr.write(text); process.exit(code); };
const ids = [...prompt.matchAll(/"id":\\s*(\\d+)/g)].map((m) => Number(m[1]));
const answer = JSON.stringify(what === 'bad' ? { nope: 1 }
  : kind === 'cluster' ? { merged_duplicates: [], synthesized: [] }
  : { stale_candidates: what === 'flag' ? ids.map((id) => ({ id, reason: 'old' })) : [] });
if (what === 'hang') setTimeout(() => {}, 60_000);
else if (what === 'unstartable') stop(126, 'native binary not installed');
else if (what === 'short') stop(1, '429 rate limit; retry-after: 2s');
else if (what === 'unexpected') stop(1, 'unexpected call');
else if (backend === 'claude') {
  if (what === 'quota') { say(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|' + Math.floor((Date.now() + 3600e3) / 1000) })); process.exitCode = 1; }
  else say(JSON.stringify({ type: 'result', result: answer }));
} else if (backend === 'codex') {
  if (what === 'quota') { say(JSON.stringify({ type: 'error', message: "You've hit your usage limit. Try again at Oct 22nd, 2099 2:13 PM." })); process.exitCode = 1; }
  else fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
} else say(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop' } }));
`);
const command = (id) => {
  const file = path.join(dataRoot, `fake-${id}`);
  writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' ${id} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
};
process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([FAKE, 'claude']);
const COMMANDS = { codex: command('codex'), omp: command('omp') };

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runTask, reclaimOrphanedTasks, scheduleCronTasks } = await import('../../scripts/daemon/loop.mjs');
const { dispatchTask } = await import('../../scripts/daemon/dispatch.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

const LEASE = '2026-W52';
const HOUR = 3_600_000;
const FOUR = { global: [['g', 5]], a: [['a', 5]], b: [['b', 5]], c: [['c', 5]] };

function config({ llm = {}, ...rest } = {}) {
  writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
    embedding: { enabled: false }, ...rest, llm: { backend: 'claude', commands: COMMANDS, ...llm }
  }));
}

function insertRows(db, scope, [tag, count], vector = null) {
  const insert = db.prepare(`INSERT INTO memories (scope, project_key, type, content, source, embedding, created_at, updated_at, last_touched_at)
    VALUES (?, ?, 'fact', ?, 'tool_output', ?, 1, 1, 1)`);
  for (let i = 0; i < count; i += 1) {
    insert.run(scope === 'global' ? 'global' : 'project', scope === 'global' ? null : scope, `tag-${tag} note ${i}`, vector && vecToBlob(vector));
  }
}

/** A store of `scopes` ({ scope: [[tag, rows], ...] }, one cluster per tag) with its week claimed and queued. */
function week(t, scopes, { payload = { lease_key: LEASE }, attempts = 0, ...cfg } = {}) {
  config(cfg);
  rmSync(CALLS, { force: true });
  const db = openDb();
  t.after(() => db.close());
  for (const table of ['memories', 'tasks', 'task_runs', 'audit_log', 'llm_backend_state', 'llm_switch_proposals']) db.exec(`DELETE FROM ${table}`);
  db.exec("DELETE FROM config_kv WHERE key LIKE 'llm_backend.%'");
  for (const [scope, clusters] of Object.entries(scopes)) {
    clusters.forEach((cluster, i) => insertRows(db, scope, cluster, clusters.length > 1 ? Float32Array.from([0, 1, 2], (n) => Number(n === i)) : null));
  }
  db.prepare(`INSERT INTO task_runs (type, date_key, started_at, status, ran_by) VALUES ('weekly_synthesis', ?, ?, 'running', 'daemon')`).run(LEASE, Date.now());
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts) VALUES ('weekly_synthesis', ?, 1, 1, 'queued', ?)`)
    .run(JSON.stringify(payload), attempts);
  return db;
}

const queued = (db) => db.prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY id`).all();
const lease = (db, key = LEASE) => db.prepare('SELECT status FROM task_runs WHERE date_key = ?').get(key)?.status;
const audits = (db, action) => db.prepare('SELECT details FROM audit_log WHERE action = ? ORDER BY id').all(action).map((row) => JSON.parse(row.details));

/** Runs the one queued task against `plan` ('...' at the end repeats the last word); returns the calls it made and its row. */
async function run(db, plan) {
  const [task, ...more] = queued(db);
  assert.ok(task, 'a task is queued');
  assert.equal(more.length, 0, 'one task at a time');
  rmSync(CALLS, { force: true });
  process.env.CCMEM_FAKE_PLAN = plan;
  await runTask(db, task, dispatchTask);
  const calls = existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n') : [];
  return { calls, task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id) };
}

test('1: a used-up quota ends the run at once, and the retry makes only the calls that are left', async (t) => {
  const db = week(t, FOUR);
  const first = await run(db, 'ok ok quota');
  // mutation: go on after an exhaustion -> more refused calls, red
  assert.deepEqual(first.calls, ['cluster g5', 'stale g5', 'cluster a5']);
  assert.equal(first.task.outcome, 'backend_retry');
  assert.equal(lease(db), 'running', 'the week is not over');
  const [retry] = queued(db);
  assert.match(retry.error_excerpt, /^backend_exhausted:claude: /);
  assert.ok(retry.scheduled_for > Date.now() + HOUR - 60_000, 'due at the reset');
  assert.deepEqual(audits(db, 'weekly_synthesis_run').map((row) => [row.left_over, row.resumed]), [[3, undefined]]);

  const second = await run(db, 'ok ...');
  // mutation: keep the old payload in insertRetryTask -> all eight again, red
  assert.deepEqual(second.calls, ['cluster a5', 'stale a5', 'cluster b5', 'stale b5', 'cluster c5', 'stale c5']);
  assert.equal(second.task.status, 'success');
  assert.equal(lease(db), 'completed');
  assert.deepEqual(audits(db, 'weekly_synthesis_run').map((row) => [row.left_over, row.resumed]), [[3, undefined], [undefined, true]]);
});

test('2: an unusable verdict does not hide the quota behind it, and is asked again last', async (t) => {
  const db = week(t, { global: [['g', 5]], a: [['a', 5], ['b', 5]], c: [['c', 5]] });
  // global: a bad verdict and an answered stale check, so nothing but a failure is left there; a: a bad verdict, then the refusal.
  // mutation: throw failures[0] -> no retry, red
  assert.deepEqual((await run(db, 'bad ok bad quota')).calls, ['cluster g5', 'stale g5', 'cluster b5', 'cluster a5']);
  // mutation: put failed clusters first within the scope, or a failed scope first in the list -> red
  assert.deepEqual((await run(db, 'ok ...')).calls, ['cluster a5', 'cluster b5', 'stale a5+b5', 'cluster c5', 'stale c5', 'cluster g5']);
  assert.equal(lease(db), 'completed');
});

test('3: a refused stale check is asked for by the retry, and nothing else is', async (t) => {
  const db = week(t, FOUR);
  assert.equal((await run(db, 'ok ok ok ok ok ok ok quota')).calls.length, 8);
  assert.equal(lease(db), 'running');
  // mutation: make test mode's extra empty call in a resumed run too -> a second call, red
  assert.deepEqual((await run(db, 'ok')).calls, ['stale c5']);
  assert.equal(lease(db), 'completed');
});

test('4: with one more answer at each reset the week ends, and nothing is asked twice', async (t) => {
  const db = week(t, FOUR);
  const answered = [];
  for (let n = 0; n < 7; n += 1) answered.push((await run(db, 'ok quota')).calls[0]);
  const last = await run(db, 'ok');
  answered.push(...last.calls);
  assert.deepEqual(answered, ['cluster g5', 'stale g5', 'cluster a5', 'stale a5', 'cluster b5', 'stale b5', 'cluster c5', 'stale c5']);
  assert.equal(lease(db), 'completed');
});

test('5: waiting for quota spends no attempt, so a timeout after six refusals is the first of three', async (t) => {
  const db = week(t, { global: [['g', 2]] }, { llm: { claude_p_timeout_per_task: { weekly_synthesis: 3000 } } });
  for (let n = 0; n < 6; n += 1) await run(db, 'quota');
  // mutation: insert an exhausted retry with currentAttempt -> 6 here and no retry after the timeout, red
  assert.equal(queued(db)[0].attempts, 0);
  assert.equal((await run(db, 'hang')).task.outcome, 'backend_retry');
  assert.equal(queued(db)[0]?.attempts, 1);
});

test('5b: a quota that runs out on the last ordinary attempt still waits, and leaves that attempt', async (t) => {
  const db = week(t, FOUR, { attempts: 3 });
  await run(db, 'quota');
  // mutation: hold a used-up quota to the limit on attempts -> nothing queued, red
  assert.deepEqual(queued(db).map((task) => task.attempts), [3]);
});

test('6: a timeout does not stop the run, and the retry asks for the timed-out cluster only', async (t) => {
  const db = week(t, FOUR, { llm: { claude_p_timeout_per_task: { weekly_synthesis: 3000 } } });
  assert.equal((await run(db, 'hang ok ...')).calls.length, 8);
  assert.deepEqual((await run(db, 'ok')).calls, ['cluster g5']);
  assert.equal(lease(db), 'completed');
});

test('6b: an unusable verdict before a rate limit does not cost the week its retry', async (t) => {
  const db = week(t, FOUR);
  await run(db, 'bad ok short ok ...');
  // mutation: let the first failure speak for the run -> the week fails with nothing queued, red
  assert.equal(queued(db).length, 1);
  assert.deepEqual((await run(db, 'ok ...')).calls, ['cluster g5', 'cluster a5']);
  assert.equal(lease(db), 'completed');
});

test('7: a retry shows the rows as they are now, and only rows of the week it finishes', async (t) => {
  const db = week(t, { global: [['g', 5], ['h', 2]], a: [['a', 5]] });
  await run(db, 'quota');
  db.exec(`UPDATE memories SET status = 'archived' WHERE content LIKE 'tag-g note 1' OR content LIKE 'tag-h note 1'`);
  insertRows(db, 'global', ['new', 3]);
  // mutation: select the batch again in a retry -> the new rows are shown, red; keep a cluster of one -> 'cluster h1', red
  assert.deepEqual((await run(db, 'ok quota')).calls, ['cluster g4', 'stale g4+h1']);
  db.exec(`UPDATE memories SET status = 'archived' WHERE content LIKE 'tag-g%'`);
  // mutation: apply the threshold of five to a retry's stale check -> not asked, red
  assert.deepEqual((await run(db, 'ok quota')).calls, ['stale h1', 'cluster a5']);
  config({ consolidation: { stale_check_enabled: false } });
  // mutation: ignore the setting in a retry -> 'stale a5', red
  assert.deepEqual((await run(db, 'ok ...')).calls, ['cluster a5']);
  assert.equal(lease(db), 'completed');
});

test('8: the retry runs on any weekday and survives a daemon restart while it waits', async (t) => {
  const db = week(t, FOUR);
  await run(db, 'ok ok quota');
  config({ cron: { weekly_at: `${['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getDay() + 3) % 7]} 00:00` } });
  reclaimOrphanedTasks(db);
  assert.equal(lease(db), 'running', 'a queued retry still owns its lease');
  db.prepare(`UPDATE tasks SET scheduled_for = ? WHERE status = 'queued'`).run(Date.now());
  scheduleCronTasks(db);
  db.exec(`DELETE FROM tasks WHERE status = 'queued' AND type != 'weekly_synthesis'`);
  assert.equal((await run(db, 'ok ...')).calls.length, 6);
  assert.equal(lease(db), 'completed');
});

test('9: an ordinary failure alone ends the week as before', async (t) => {
  const db = week(t, FOUR);
  const { calls, task } = await run(db, 'bad ok ...');
  assert.equal(calls.length, 8);
  assert.equal(task.status, 'failed');
  assert.equal(queued(db).length, 0);
  assert.equal(lease(db), 'failed');
  assert.deepEqual(audits(db, 'weekly_synthesis_run').map((row) => [row.failed_clusters, row.left_over]), [[1, undefined]]);
});

test('10: a settlement that fails leaves no retry behind, resumed or not', async (t) => {
  const db = week(t, FOUR);
  await run(db, 'ok quota');
  db.exec(`CREATE TRIGGER fail_settle BEFORE UPDATE ON tasks WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'settle refused'); END`);
  try {
    await assert.rejects(run(db, 'quota'), /settle refused/);
    assert.equal(queued(db).length, 0);
    assert.equal(db.prepare('SELECT status FROM tasks ORDER BY id DESC LIMIT 1').get().status, 'running');
  } finally {
    db.exec('DROP TRIGGER fail_settle');
  }
});

const claudeDown = (db) => db.prepare('INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)')
  .run('llm_backend.claude.failures', JSON.stringify({ failures: 3, since: Date.now(), last_error: 'boom' }), Date.now());

test('11: a fallback that runs out hands the rest to the next one within a minute', async (t) => {
  const db = week(t, { global: [['g', 5]], a: [['a', 5]] });
  claudeDown(db);
  assert.deepEqual((await run(db, 'ok quota')).calls, ['codex cluster g5', 'codex stale g5']);
  const [retry] = queued(db);
  // mutation: wait for codex's reset (2099) although omp is free -> red
  assert.equal(retry.scheduled_for - retry.enqueued_at, 60_000);
  assert.deepEqual((await run(db, 'ok ...')).calls, ['omp stale g5', 'omp cluster a5', 'omp stale a5']);
  assert.equal(lease(db), 'completed');
});

test('11b: with nothing but a down backend left, the task waits for the reset', async (t) => {
  const db = week(t, { global: [['g', 5]] }, { llm: { backend_order: ['claude', 'codex'] } });
  claudeDown(db);
  assert.deepEqual((await run(db, 'quota')).calls, ['codex cluster g5']);
  // mutation: let a down backend shorten the wait -> a minute, then claude's ordinary exit ends the week, red
  assert.ok(queued(db)[0].scheduled_for > Date.now() + 24 * HOUR);
});

test('12: a backend that cannot start is retried whatever failed first, and a failing audit write changes nothing', async (t) => {
  const db = week(t, FOUR);
  db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log WHEN NEW.action LIKE 'weekly_synthesis%' BEGIN SELECT RAISE(ABORT, 'audit refused'); END`);
  try {
    // mutation: let an audit error escape, or prefer the first failure -> no retry, red
    assert.equal((await run(db, 'bad short unstartable ok ...')).calls.length, 8);
  } finally {
    db.exec('DROP TRIGGER fail_audit');
  }
  assert.match(queued(db)[0].error_excerpt, /^backend_unavailable:1: /);
  // Everything left is a failure: the order they failed in.
  assert.deepEqual((await run(db, 'ok ...')).calls, ['cluster g5', 'stale g5', 'cluster a5']);
  assert.equal(lease(db), 'completed');
});

test('12b: a short rate limit does not stop the run, and its retries spend attempts', async (t) => {
  const db = week(t, FOUR);
  assert.equal((await run(db, 'short ok ...')).calls.length, 8);
  const [retry] = queued(db);
  assert.deepEqual([retry.attempts, retry.scheduled_for - retry.enqueued_at], [1, 2000]);
});

test('a stale check that failed for a reason of its own is an audit row, and the week is over', async (t) => {
  const db = week(t, { global: [['g', 5]] });
  assert.equal((await run(db, 'ok unexpected')).task.status, 'success');
  assert.equal(audits(db, 'weekly_synthesis_stale_check_failed').length, 1);
  assert.equal(lease(db), 'completed');
});

test('the stale check does not flag rows of a cluster that failed in the same run, resumed or not', async (t) => {
  const db = week(t, { global: [['g', 5], ['h', 5]] });
  const flagged = () => db.prepare(`SELECT DISTINCT substr(content, 1, 5) AS tag FROM memories WHERE decay_status != 'active' ORDER BY tag`).all().map((row) => row.tag);
  await run(db, 'ok quota');
  // Resumed: g is unusable, then the stale check flags every row it is shown.
  // mutation: drop failedIds -> g is flagged too, red
  assert.deepEqual((await run(db, 'bad flag')).calls, ['cluster g5', 'stale g5+h5']);
  assert.deepEqual(flagged(), ['tag-h']);
});

test('a task that names no lease carries the one it resolved into the retry', async (t) => {
  const db = week(t, FOUR, { payload: { note: 'kept' } });
  await run(db, 'ok quota');
  const payload = JSON.parse(queued(db)[0].payload);
  // mutation: spread the payload only -> undefined, and a retry due next week would complete another lease, red
  assert.match(payload.lease_key, /^\d{4}-W\d{2}$/);
  assert.equal(payload.note, 'kept');
  assert.doesNotMatch(queued(db)[0].payload, /tag-/, 'ids and scope names only');
});

test('13: admin diagnose counts a resumed week once', async (t) => {
  const db = week(t, FOUR);
  await run(db, 'ok ok quota');
  await run(db, 'ok ...');
  const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
  const { stdout } = spawnSync(process.execPath, ['--no-warnings', cli, 'admin', 'diagnose', '--synthesis', '--json'], { encoding: 'utf8', env: process.env, cwd: dataRoot });
  const { weekly_runs, avg_llm_calls } = JSON.parse(stdout).synthesis;
  // mutation: count every audit row -> 2 and 4, red
  assert.deepEqual({ weekly_runs, avg_llm_calls }, { weekly_runs: 1, avg_llm_calls: 8 });
});
