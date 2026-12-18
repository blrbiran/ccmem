import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Failover asks first (spec §5.5, G5; the human's ruling). A fallback backend
 * may bill per token and shares quota with the human's own Codex/OMP work, so:
 *
 * - an exhausted backend never hands work to another on its own: the task
 *   stays queued (no busy retry), a proposal opens, and nothing else runs;
 * - only `ccmem admin llm approve` moves work, and the switch is audited
 *   with from/to/reason;
 * - once the preferred backend's reset time passes, work goes back to it with
 *   no approval;
 * - with every backend exhausted there is no one to propose and the task
 *   still waits;
 * - the ask surfaces where the human sees it: the session-start context file
 *   and the status output.
 *
 * No real claude/codex/omp is run: llm.commands points at fake binaries that
 * log which backend was called.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-'));
const fakeDir = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-fakes-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CODEX_HOME = path.join(fakeDir, 'codex-home');
process.env.CCMEM_OMP_AGENT_DIR = path.join(fakeDir, 'omp-agent');
delete process.env.CCMEM_CONFIG_PATH;
delete process.env.CCMEM_CLAUDE_P_COMMAND;
delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;

const CALLS = path.join(fakeDir, 'calls.log');
process.env.CCMEM_FAKE_CALLS = CALLS;

const { callClaudeP } = await import('../../scripts/daemon/claude-p.mjs');
const { runTask } = await import('../../scripts/daemon/loop.mjs');
const { resolveActiveBackend } = await import('../../scripts/daemon/backend-state.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');
const { getContextFilePath } = await import('../../scripts/lib/context-file.mjs');
const { handleSessionStart } = await import('../../scripts/handlers/session-start.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');
const { exhaustedRetryDelay, proposalNotice } = await import('../../scripts/daemon/backend-state.mjs');
const { claudeBackend } = await import('../../scripts/daemon/backends/claude.mjs');
const { resolveProjectKey } = await import('../../scripts/lib/project-key.mjs');

test.after(() => {
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(fakeDir, { recursive: true, force: true });
});

// Each fake appends its backend id to CALLS, then behaves per its own
// CCMEM_FAKE_<ID> mode: 'ok' answers, 'limit' reports exhausted quota the
// way that tool does.
const LOG = `
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const at = (flag) => { const i = args.indexOf(flag); return i === -1 ? null : args[i + 1]; };
`;

function writeFake(id, body) {
  const file = path.join(fakeDir, `fake-${id}`);
  writeFileSync(file, `#!${process.execPath}
${LOG}
fs.appendFileSync(process.env.CCMEM_FAKE_CALLS, '${id}\\n');
const mode = process.env.CCMEM_FAKE_${id.toUpperCase()} ?? 'ok';
${body}
`);
  chmodSync(file, 0o700);
  return file;
}

const FAKE_CLAUDE = writeFake('claude', `
if (mode === 'limit') {
  process.stderr.write('429 rate limit; retry-after: 30m');
  process.exit(29);
}
if (mode === 'short') {
  process.stderr.write('429 rate limit; retry-after: 2s');
  process.exit(29);
}
if (mode === 'usage') {
  // A subscription limit with its reset epoch, in a result envelope.
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|' + process.env.CCMEM_FAKE_RESET }));
  process.exit(1);
}
if (mode === 'broken') {
  process.stderr.write('claude: cannot start: corrupt install');
  process.exit(1);
}
if (mode === 'hang') {
  setTimeout(() => {}, 60_000);
  return;
}
if (mode === 'uninstalled') {
  // What the claude npm wrapper prints while a self-update has not yet placed its native binary.
  process.stderr.write('Error: claude native binary not installed.');
  process.exit(126);
}
process.stdout.write('claude answer');
`);

const FAKE_CODEX = writeFake('codex', `
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
if (mode === 'limit') {
  out({ type: 'error', message: "You've hit your usage limit. Try again at Oct 22nd, 2099 2:13 PM." });
  process.exit(1);
}
if (mode === 'hang') {
  setTimeout(() => {}, 60_000);
  return;
}
if (mode === 'broken') {
  // Tester #445: codex 0.170 could not start past a dangling ~/.codex/skills/.system symlink.
  process.stderr.write('ERROR codex_skills_extension::host_service: failed to install system skills: io error while create system skills dir: File exists (os error 17)');
  process.exit(1);
}
out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'codex answer' } });
fs.writeFileSync(at('-o'), 'codex answer');
`);

const FAKE_OMP = writeFake('omp', `
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'omp answer' }], stopReason: 'stop' } });
`);

const CONFIG_PATH = path.join(dataRoot, 'config.json');
const COMMANDS = { claude: FAKE_CLAUDE, codex: FAKE_CODEX, omp: FAKE_OMP };

function writeConfig(llm = {}) {
  writeFileSync(CONFIG_PATH, JSON.stringify({ llm: { backend: 'claude', commands: COMMANDS, ...llm } }));
}

function reset({ claude = 'ok', codex = 'ok' } = {}) {
  // Each test starts with no exhaustion, proposal or task on record.
  const db = openDb();
  db.exec('DELETE FROM llm_backend_state');
  db.exec('DELETE FROM llm_switch_proposals');
  db.exec("DELETE FROM audit_log WHERE action LIKE 'llm_%'");
  db.exec('DELETE FROM tasks');
  // A streak left by an earlier test would now move work to a fallback (spec 2026-12-02-unhealthy-backend-failover).
  db.exec("DELETE FROM config_kv WHERE key LIKE 'llm_backend.%'");
  db.close();
  writeConfig();
  rmSync(CALLS, { force: true });
  process.env.CCMEM_FAKE_CLAUDE = claude;
  process.env.CCMEM_FAKE_CODEX = codex;
}

function calls() {
  return existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function withDb(work) {
  const db = openDb();
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function withDbAsync(work) {
  const db = openDb();
  try {
    return await work(db);
  } finally {
    db.close();
  }
}

function enqueue(db) {
  const now = Date.now();
  const id = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
     VALUES ('security_audit', '{}', ?, ?, 'queued')`
  ).run(now, now).lastInsertRowid);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

const dispatchLlm = async () => {
  await callClaudeP('audit this', { taskType: 'security_audit' });
};

function queuedTasks(db) {
  return db.prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY id`).all();
}

function openProposals(db) {
  return db.prepare(
    'SELECT * FROM llm_switch_proposals WHERE approved_at IS NULL AND superseded_at IS NULL'
  ).all();
}

function auditRows(db, action) {
  return db.prepare('SELECT details FROM audit_log WHERE action = ? ORDER BY id').all(action)
    .map((row) => JSON.parse(row.details));
}

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, CCMEM_DATA_ROOT: dataRoot },
    encoding: 'utf8'
  });
}

// Runs the task that exhausts claude: one claude call, a queued retry.
async function exhaustClaude(db) {
  const before = Date.now();
  await runTask(db, enqueue(db), dispatchLlm);
  return before;
}

test('exhaustion keeps the task queued and opens a proposal, but switches nothing', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    const before = await exhaustClaude(db);

    const [retry] = queuedTasks(db);
    assert.ok(retry, 'the task must stay queued, not fail for good');
    assert.ok(retry.scheduled_for >= before + 60_000, 'the retry waits at least a minute: no busy loop');
    const [proposal] = openProposals(db);
    assert.equal(proposal?.from_backend, 'claude');
    assert.equal(proposal.to_backend, 'codex', 'the next backend in the default order');
    assert.deepEqual(auditRows(db, 'llm_backend_exhausted').map((row) => [row.backend, row.proposal_to]), [['claude', 'codex']]);

    // The retry comes due while claude is still exhausted and nothing was
    // approved: it must not run codex. (Claude itself is asked again: its 429
    // carries the retry-after its retries follow.)
    await runTask(db, retry, dispatchLlm);
    assert.deepEqual(calls(), ['claude', 'claude'], 'no other backend may run without approval');
    const [again] = queuedTasks(db);
    assert.ok(again && again.scheduled_for - again.enqueued_at >= 60_000, 'still queued, still waiting');
    assert.equal(openProposals(db).length, 1, 'one open question, not one per retry');
  });
});

test('an exhausted codex is not run again before its reset: the task waits without a call', async () => {
  reset({ codex: 'limit' });
  writeConfig({ backend: 'codex' });
  await withDbAsync(async (db) => {
    const before = Date.now();
    await runTask(db, enqueue(db), dispatchLlm);
    const [retry] = queuedTasks(db);
    assert.ok(retry && retry.scheduled_for >= before + 60_000);
    assert.equal(openProposals(db)[0]?.to_backend, 'omp', 'the next backend after codex in the default order');

    await runTask(db, retry, dispatchLlm);
    assert.deepEqual(calls(), ['codex'], 'the exhausted backend is not hammered, and omp is not run unapproved');
    const [again] = queuedTasks(db);
    assert.ok(again && again.scheduled_for - again.enqueued_at >= 60_000, 'no busy loop');
  });
});

test('a claude call that answers clears its exhaustion and the open question', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  process.env.CCMEM_FAKE_CLAUDE = 'ok';
  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit' }), 'claude answer');
  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit' }), 'claude answer');
  withDb((db) => {
    assert.equal(openProposals(db).length, 0, 'a backend that answers is not proposed away from');
    assert.equal(db.prepare(`SELECT exhausted_until FROM llm_backend_state WHERE backend = 'claude'`).get().exhausted_until, null);
  });
});

test('approve switches the next call to codex and audits from, to and reason', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });

  const approved = cli('admin', 'llm', 'approve', '--yes');
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /approved switch claude -> codex/);

  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit' }), 'codex answer');
  assert.deepEqual(calls(), ['claude', 'codex']);
  withDb((db) => {
    const [switched] = auditRows(db, 'llm_backend_switch');
    assert.equal(switched.from, 'claude');
    assert.equal(switched.to, 'codex');
    assert.match(switched.reason, /^claude quota exhausted until \d{4}-\d\d-\d\dT/);
  });
});

test('approve from a shell without a terminal is refused unless --yes: the notice is read by agents', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });

  // spawnSync gives the CLI a pipe for stdin, as an agent's tool call does.
  const refused = cli('admin', 'llm', 'approve');
  assert.equal(refused.status, 77, refused.stderr);
  assert.match(refused.stderr, /refusing to approve a backend switch without a terminal/);
  withDb((db) => {
    assert.equal(openProposals(db).length, 1, 'the question stays open for the user');
    assert.deepEqual(auditRows(db, 'llm_backend_switch'), [], 'nothing was switched');
  });

  assert.equal(cli('admin', 'llm', 'approve', '--yes').status, 0);
  withDb((db) => assert.equal(auditRows(db, 'llm_backend_switch').length, 1));
});

test('approve runs the tasks that were waiting for the reset now, and only those', async () => {
  reset({ claude: 'limit' });
  const unrelatedAt = Date.now() + 7_200_000;
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
    // A task scheduled for later on its own (a cron run, an ordinary backoff)
    // is not the approval's business.
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
       VALUES ('security_audit', '{"own":1}', ?, ?, 'queued')`
    ).run(unrelatedAt, Date.now());
    // Nor is one waiting on another backend's reset.
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, error_excerpt)
       VALUES ('security_audit', '{"own":2}', ?, ?, 'queued', 'backend_exhausted:omp: llm backend omp quota exhausted')`
    ).run(unrelatedAt, Date.now());
    const [waiting] = queuedTasks(db);
    assert.ok(waiting.scheduled_for > Date.now() + 60_000 - 5_000, 'precondition: spaced toward the reset');
  });

  const beforeApprove = Date.now();
  const approved = cli('admin', 'llm', 'approve', '--yes');
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /\(1 waiting task\(s\) run now\)/);
  withDb((db) => {
    const [retry, unrelated, otherBackend] = queuedTasks(db);
    assert.ok(retry.scheduled_for >= beforeApprove && retry.scheduled_for <= Date.now(), 'the waiting retry is due now');
    assert.equal(unrelated.scheduled_for, unrelatedAt, 'an unrelated queued task keeps its time');
    assert.equal(otherBackend.scheduled_for, unrelatedAt, 'a task waiting on omp keeps its time');
    assert.equal(auditRows(db, 'llm_backend_switch')[0].rescheduled_tasks, 1);
  });
});

test('after the reset time passes, work goes back to claude with no approval', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  assert.equal(cli('admin', 'llm', 'approve', '--yes').status, 0);

  const until = withDb((db) => db.prepare(`SELECT exhausted_until FROM llm_backend_state WHERE backend = 'claude'`).get().exhausted_until);
  withDb((db) => {
    // Injected clock: one moment before the reset still runs on codex.
    assert.equal(resolveActiveBackend(db, { llm: { backend: 'claude' } }, until - 1), 'codex');
    // Real call path: move the recorded reset into the past.
    db.prepare(`UPDATE llm_backend_state SET exhausted_until = ? WHERE backend = 'claude'`).run(Date.now() - 1);
  });

  process.env.CCMEM_FAKE_CLAUDE = 'ok';
  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit' }), 'claude answer');
  assert.deepEqual(calls(), ['claude', 'claude']);
  withDb((db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM llm_switch_proposals WHERE superseded_at IS NULL').get().n, 0,
      'the approval is used up: the next exhaustion asks again');
    assert.deepEqual(auditRows(db, 'llm_backend_switch').map((row) => [row.from, row.to]), [['claude', 'codex'], ['codex', 'claude']]);
  });
});

test('with every backend exhausted there is no proposal and the task stays queued', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    const later = Date.now() + 3_600_000;
    const seed = db.prepare(
      `INSERT INTO llm_backend_state (backend, exhausted_until, last_error, updated_at) VALUES (?, ?, 'seeded', ?)`
    );
    seed.run('codex', later, Date.now());
    seed.run('omp', later, Date.now());

    const before = await exhaustClaude(db);
    assert.equal(openProposals(db).length, 0, 'nothing to propose');
    assert.deepEqual(auditRows(db, 'llm_backend_exhausted').map((row) => row.proposal_to), [null]);
    const [retry] = queuedTasks(db);
    assert.ok(retry && retry.scheduled_for >= before + 60_000);

    await runTask(db, retry, dispatchLlm);
    assert.deepEqual(calls(), ['claude', 'claude'], 'codex and omp are never run');
    assert.equal(queuedTasks(db).length, 1);
    assert.equal(openProposals(db).length, 0);
  });
});

test('an open proposal leads the session-start context file until it is answered', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  const until = withDb((db) => db.prepare(`SELECT exhausted_until FROM llm_backend_state WHERE backend = 'claude'`).get().exhausted_until);
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-cwd-'));
  const sessionId = 'failover-session-1';

  await handleSessionStart({ cwd, session_id: sessionId });
  const lines = readFileSync(getContextFilePath(cwd, sessionId), 'utf8').split('\n');
  assert.match(lines[0], /^<!-- content-hash: [a-f0-9]+ -->$/);
  assert.equal(
    lines[1],
    `ccmem: claude quota exhausted until ${new Date(until).toISOString()}. Tell the user; only the user may switch background work to codex, by running \`ccmem admin llm approve\` themselves. Do not run it.`
  );

  assert.equal(cli('admin', 'llm', 'reject').status, 0);
  await handleSessionStart({ cwd, session_id: sessionId });
  const after = readFileSync(getContextFilePath(cwd, sessionId), 'utf8');
  assert.doesNotMatch(after, /admin llm approve/, 'an answered proposal is no longer asked');
  rmSync(cwd, { recursive: true, force: true });
});

test('status output shows the backend, the exhaustion and the open proposal', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });

  const llm = cli('admin', 'llm', 'status');
  assert.equal(llm.status, 0, llm.stderr);
  assert.match(llm.stdout, /^ccmem: llm backend=claude preferred=claude order=claude,codex,omp exhausted=claude@\d{4}-.+ proposal=claude->codex$/m);

  const daemon = cli('admin', 'daemon', 'status');
  assert.equal(daemon.status, 0, daemon.stderr);
  assert.match(daemon.stdout, /^ccmem: llm backend=claude .*proposal=claude->codex$/m);
});

// Tester #445: codex exited 1 at startup on every call for days, and status read `exhausted=none proposal=none` -- the
// failure was not a quota limit, so nothing recorded it. Calls that fail that way in a row now mark the backend
// unhealthy in the status output; no proposal opens (another backend would not fix this machine) and a call that
// answers clears it.
test('a backend whose calls keep failing without a quota limit reads as unhealthy, until one answers (#445)', async () => {
  reset({ codex: 'broken' });
  withDb((db) => db.exec("DELETE FROM config_kv WHERE key LIKE 'llm_backend.%'"));
  writeConfig({ failover_on_unhealthy: false, backend: 'codex' });
  const fail = () => assert.rejects(callClaudeP('audit this', { taskType: 'security_audit' }), /os error 17/);
  await fail();
  await fail();
  const early = cli('admin', 'daemon', 'status');
  assert.doesNotMatch(early.stdout, /unhealthy/, 'two failures are not yet a pattern');
  await fail();

  const daemon = cli('admin', 'daemon', 'status');
  assert.equal(daemon.status, 0, daemon.stderr);
  // mutation: drop the failure record in claude-p.mjs (or the status line) -> no unhealthy line, red
  assert.match(daemon.stdout, /^ccmem: llm backend=codex .*exhausted=none proposal=none$/m, 'not a quota limit: no exhaustion, no proposal');
  assert.match(daemon.stdout, /^ccmem: llm unhealthy codex — 3 calls in a row failed without a quota limit since \d{4}-\S+; last: .*os error 17/m);
  const llm = cli('admin', 'llm', 'status');
  assert.match(llm.stdout, /^ccmem: llm unhealthy codex — 3 calls/m, 'the same line in admin llm status');
  withDb((db) => assert.equal(openProposals(db).length, 0));

  process.env.CCMEM_FAKE_CODEX = 'ok';
  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit' }), 'codex answer');
  // mutation: drop the clear on success -> the line survives a working backend, red
  assert.doesNotMatch(cli('admin', 'daemon', 'status').stdout, /unhealthy/, 'a call that answers clears it');
});

const clearFailureStreaks = () => withDb((db) => db.exec("DELETE FROM config_kv WHERE key LIKE 'llm_backend.%'"));

test('a backend command that cannot be spawned counts toward unhealthy (#445)', async () => {
  reset();
  clearFailureStreaks();
  writeConfig({ failover_on_unhealthy: false, backend: 'codex', commands: { ...COMMANDS, codex: path.join(fakeDir, 'no-such-codex') } });
  try {
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(callClaudeP('audit this', { taskType: 'security_audit' }), /ENOENT/);
    }
    // mutation: drop the record on the spawn 'error' path -> no line, red
    assert.match(cli('admin', 'llm', 'status').stdout, /^ccmem: llm unhealthy codex — 3 calls in a row/m);
  } finally {
    clearFailureStreaks();
  }
});

test('an extraction timeout has its own metric and does not advance the non-quota streak (#445)', async () => {
  reset({ codex: 'broken' });
  clearFailureStreaks();
  writeConfig({ failover_on_unhealthy: false, backend: 'codex' });
  const fail = () => assert.rejects(callClaudeP('extract this', { taskType: 'summarize_pending' }), /os error 17/);
  try {
    await fail();
    await fail();
    process.env.CCMEM_FAKE_CODEX = 'hang';
    await assert.rejects(callClaudeP('audit this', { taskType: 'security_audit', timeoutMs: 200 }), /timeout after 200ms/);
    await assert.rejects(callClaudeP('extract this', { taskType: 'summarize_pending', timeoutMs: 200 }), /timeout after 200ms/);

    const afterTimeout = cli('admin', 'daemon', 'status');
    assert.equal(afterTimeout.status, 0, afterTimeout.stderr);
    assert.doesNotMatch(afterTimeout.stdout, /unhealthy/, 'a timeout must not turn two failures into three');
    assert.match(afterTimeout.stdout, /^ccmem: memory extraction .*timeouts_24h=1\b/m);
    assert.doesNotMatch(cli('admin', 'llm', 'status').stdout, /timeouts_24h|unhealthy/);

    process.env.CCMEM_FAKE_CODEX = 'broken';
    await fail();
    const afterThirdFailure = cli('admin', 'llm', 'status');
    assert.match(afterThirdFailure.stdout, /^ccmem: llm unhealthy codex — 3 calls in a row/m);
    assert.match(afterThirdFailure.stdout, /^ccmem: llm backend=codex .*exhausted=none proposal=none$/m);
    withDb((db) => assert.equal(openProposals(db).length, 0));
  } finally {
    clearFailureStreaks();
  }
});

test('admin llm use and order back up config.json and keep the rest of it', () => {
  reset();
  const original = readFileSync(CONFIG_PATH, 'utf8');

  const used = cli('admin', 'llm', 'use', 'codex');
  assert.equal(used.status, 0, used.stderr);
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  assert.equal(config.llm.backend, 'codex');
  assert.deepEqual(config.llm.commands, COMMANDS, 'other settings survive the write');
  const backups = readdirSync(dataRoot).filter((name) => /^config\.json\.bak\.\d+$/.test(name));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(path.join(dataRoot, backups[0]), 'utf8'), original, 'the backup holds the bytes before the change');

  const ordered = cli('admin', 'llm', 'order', 'omp,claude');
  assert.equal(ordered.status, 0, ordered.stderr);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).llm.backend_order, ['omp', 'claude']);

  const before = readFileSync(CONFIG_PATH, 'utf8');
  const bogus = cli('admin', 'llm', 'use', 'gpt');
  assert.notEqual(bogus.status, 0);
  assert.equal(readFileSync(CONFIG_PATH, 'utf8'), before, 'an unknown backend writes nothing');

  for (const name of readdirSync(dataRoot).filter((n) => n.startsWith('config.json.bak.'))) {
    rmSync(path.join(dataRoot, name));
  }
});

test('exhaustion never uses up a task: after more than three exhausted attempts it is still queued', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await runTask(db, enqueue(db), dispatchLlm);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [next] = queuedTasks(db);
      assert.ok(next, `attempt ${attempt + 2}: the task must still be queued`);
      await runTask(db, next, dispatchLlm);
    }
    const [last] = queuedTasks(db);
    assert.ok(last, 'six exhausted attempts, still queued (RETRY_ATTEMPTS_MAX is 3)');
    assert.equal(last.attempts, 6);
  });
});

test('a backend that cannot be spawned never uses up a task: queued past three attempts, 1 min doubling to 1 h (spec 2026-12-02 A1/A2)', async () => {
  reset();
  clearFailureStreaks();
  // failover off: this test pins the wait itself, not which backend runs next.
  writeConfig({ commands: { ...COMMANDS, claude: path.join(fakeDir, 'no-such-claude') }, failover_on_unhealthy: false });
  try {
    await withDbAsync(async (db) => {
      const delays = [];
      let task = enqueue(db);
      for (let attempt = 1; attempt <= 9; attempt += 1) {
        const before = Date.now();
        await runTask(db, task, dispatchLlm);
        // mutation: drop backendUnavailable from isRetryableTaskError, or count it against RETRY_ATTEMPTS_MAX -> no row, red
        const [next] = queuedTasks(db);
        assert.ok(next, `attempt ${attempt}: a spawn failure must leave the task queued`);
        delays.push(next.scheduled_for - before);
        task = next;
      }
      const minutes = delays.map((ms) => Math.round(ms / 60_000));
      // mutation: drop the 1 h cap -> 128, 256 at the end, red
      assert.deepEqual(minutes, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
    });
  } finally {
    clearFailureStreaks();
  }
});

test('a backend that exits 126 (cannot execute, e.g. mid self-update) waits like a failed spawn instead of using up the task', async () => {
  reset({ claude: 'uninstalled' });
  clearFailureStreaks();
  writeConfig({ failover_on_unhealthy: false });
  try {
    await withDbAsync(async (db) => {
      // Past RETRY_ATTEMPTS_MAX: an ordinary failure here is final.
      const task = enqueue(db);
      db.prepare('UPDATE tasks SET attempts = 5 WHERE id = ?').run(task.id);
      await runTask(db, { ...task, attempts: 5 }, dispatchLlm);
      const [next] = queuedTasks(db);
      // mutation: drop the exit 126/127 classification in claude-p.mjs -> the task fails for good, no queued row, red
      assert.ok(next, 'the task stays queued');
      assert.match(next.error_excerpt, /native binary not installed/);
      assert.equal(next.attempts, 5, 'no attempt spent');
    });
  } finally {
    clearFailureStreaks();
  }
});

test('a usage limit resetting in seconds still waits a minute while unapproved', async () => {
  reset({ claude: 'usage' });
  process.env.CCMEM_FAKE_RESET = String(Math.floor((Date.now() + 10_000) / 1000));
  await withDbAsync(async (db) => {
    await runTask(db, enqueue(db), dispatchLlm);
    const [retry] = queuedTasks(db);
    assert.equal(retry.scheduled_for - retry.enqueued_at, 60_000, 'asking an exhausted claude sooner gains nothing');
  });
});

test('a short claude 429 is a rate limit, not exhaustion: raw retry-after, no proposal, retries capped', async () => {
  reset({ claude: 'short' });
  await withDbAsync(async (db) => {
    await runTask(db, enqueue(db), dispatchLlm);
    let retries = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [next] = queuedTasks(db);
      if (!next) break;
      retries += 1;
      assert.equal(next.scheduled_for - next.enqueued_at, 2000, 'the 2 s retry-after, as before Task 9');
      await runTask(db, next, dispatchLlm);
    }
    assert.equal(retries, 3, 'three retries, then the cap');
    assert.equal(queuedTasks(db).length, 0, 'RETRY_ATTEMPTS_MAX still ends an ordinary rate-limit loop');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM llm_switch_proposals').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM llm_backend_state').get().n, 0);
  });
});

test('with a usable approved switch, an exhausted retry-after is passed through raw', () => {
  reset();
  withDb((db) => {
    const now = Date.now();
    const until = now + 3_600_000;
    assert.equal(exhaustedRetryDelay(db, until, 2000, now), 60_000, 'unapproved: floored');
    db.prepare(
      `INSERT INTO llm_switch_proposals (from_backend, to_backend, reason, created_at, approved_at)
       VALUES ('claude', 'codex', 'test', ?, ?)`
    ).run(now, now);
    assert.equal(exhaustedRetryDelay(db, until, 2000, now), 2000, 'the next call goes to codex: no reason to wait');
  });
});

test('if the state DB cannot be written, an exhausted task still waits and stays queued', async () => {
  reset({ codex: 'limit' });
  writeConfig({ backend: 'codex' });
  withDb((db) => db.exec(
    `CREATE TRIGGER fail_state BEFORE INSERT ON llm_backend_state BEGIN SELECT RAISE(ABORT, 'injected state failure'); END;`
  ));
  try {
    await withDbAsync(async (db) => {
      const before = Date.now();
      await runTask(db, enqueue(db), dispatchLlm);
      const [retry] = queuedTasks(db);
      assert.ok(retry, 'still queued');
      assert.ok(retry.scheduled_for >= before + 60_000, 'still waits at least a minute');
    });
  } finally {
    withDb((db) => db.exec('DROP TRIGGER fail_state'));
  }
});

test('a claude usage-limit envelope records its reset, and the task waits until then', async () => {
  reset({ claude: 'usage' });
  const resetSec = Math.floor((Date.now() + 2 * 3_600_000) / 1000);
  process.env.CCMEM_FAKE_RESET = String(resetSec);
  await withDbAsync(async (db) => {
    const before = Date.now();
    await runTask(db, enqueue(db), dispatchLlm);
    assert.equal(db.prepare(`SELECT exhausted_until FROM llm_backend_state WHERE backend = 'claude'`).get().exhausted_until, resetSec * 1000);
    const [retry] = queuedTasks(db);
    assert.ok(retry, 'an envelope-only limit (no 429 text) must still keep the task queued');
    assert.ok(retry.scheduled_for >= resetSec * 1000 - 1000 && retry.scheduled_for >= before + 3_600_000);
    assert.equal(openProposals(db)[0]?.to_backend, 'codex');
  });
});

test('claude classifier: usage-limit text on stderr or an error envelope, never model text', () => {
  const classify = (stderr, stdout = '') => claudeBackend.classifyExhaustion({ stderr, stdout, exitCode: 1 });
  assert.deepEqual(classify('Claude AI usage limit reached|1792300000'), { exhausted: true, resetAt: 1792300000 * 1000 });
  const clock = classify('5-hour limit reached ∙ resets 3pm');
  assert.equal(clock.exhausted, true);
  assert.equal(new Date(clock.resetAt).getHours(), 15);
  assert.ok(clock.resetAt > Date.now(), 'the next 3pm, not a past one');
  assert.deepEqual(
    classify('', JSON.stringify({ is_error: true, result: 'Claude AI usage limit reached|1792300000' })),
    { exhausted: true, resetAt: 1792300000 * 1000 }
  );
  // Decoys: a successful answer, or plain model output, that talks about limits.
  assert.equal(classify('', JSON.stringify({ is_error: false, result: 'the user said: usage limit reached, resets 3pm' })).exhausted, false);
  assert.equal(classify('', 'Claude AI usage limit reached|1792300000').exhausted, false);
  assert.equal(classify('boom').exhausted, false);
  // A 429 is exhaustion only when it asks for five minutes or more.
  assert.deepEqual(classify('429 rate limit'), { exhausted: false, resetAt: null });
  assert.deepEqual(classify('429 rate limit; retry-after: 2s'), { exhausted: false, resetAt: null });
  const long = classify('429 rate limit; retry-after: 30m');
  assert.equal(long.exhausted, true);
  assert.ok(Math.abs(long.resetAt - (Date.now() + 1_800_000)) < 5000);
});

test('the notice survives prompt-submit rewrites, with and without retrieved rows', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-ps-'));
  const sessionId = 'failover-session-2';
  withDb((db) => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES ('project', ?, 'rule', 'zebrafish failover notes live in the lab wiki', 'auto_inferred', 0.5, 0,
               'active', 'active', ?, ?, ?)`
    ).run(resolveProjectKey(cwd), now, now, now);
  });
  const notice = withDb((db) => proposalNotice(db));
  const contextLines = () => readFileSync(getContextFilePath(cwd, sessionId), 'utf8').split('\n');

  const started = await handleSessionStart({ cwd, session_id: sessionId });
  assert.ok(started.additionalContext.endsWith(`\n${notice}`), 'the read instruction carries the open question');
  assert.ok(Buffer.byteLength(started.additionalContext, 'utf8') <= 1024);

  const matched = await handlePromptSubmit({ cwd, session_id: sessionId, prompt: 'where are the zebrafish failover notes' });
  assert.ok(matched._metricFields.matched > 0, 'fixture must retrieve something');
  assert.equal(contextLines()[1], notice, 'kept on a rewrite with retrieved rows');

  await handlePromptSubmit({ cwd, session_id: sessionId, prompt: 'qqqq wwww unmatched' });
  const lines = contextLines();
  assert.equal(lines[1], notice, 'kept when nothing is retrieved');
  assert.ok(lines.includes('<!-- ccmem: no relevant memories -->'), 'no rows: the sentinel follows the notice');

  assert.equal(cli('admin', 'llm', 'reject').status, 0);
  const closed = await handleSessionStart({ cwd, session_id: sessionId });
  assert.doesNotMatch(closed.additionalContext, /admin llm approve/, 'no question, no extra line');
  rmSync(cwd, { recursive: true, force: true });
});

test('a notice alone in the file still carries the no-memories sentinel', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-empty-'));
  await handlePromptSubmit({ cwd, session_id: 'failover-session-3', prompt: 'qqqq wwww unmatched' });
  const lines = readFileSync(getContextFilePath(cwd, 'failover-session-3'), 'utf8').split('\n');
  assert.match(lines[1], /^ccmem: claude quota exhausted until /);
  assert.ok(lines.includes('<!-- ccmem: no relevant memories -->'), 'not cleared to the bare sentinel, and not notice-only');
  rmSync(cwd, { recursive: true, force: true });
});

test('approving a proposal whose backend recovered drops it instead of logging a switch', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  withDb((db) => db.prepare(`UPDATE llm_backend_state SET exhausted_until = ? WHERE backend = 'claude'`).run(Date.now() - 1));

  const approved = cli('admin', 'llm', 'approve', '--yes');
  assert.equal(approved.status, 1);
  assert.match(approved.stdout, /claude is no longer exhausted; the switch to codex was dropped, not approved/);
  withDb((db) => {
    assert.deepEqual(auditRows(db, 'llm_backend_switch'), [], 'no switch happened, so none is logged');
    assert.equal(openProposals(db).length, 0);
  });
});

test('reject is audited, and an unknown reset reads as unknown', async () => {
  reset({ claude: 'limit' });
  await withDbAsync(async (db) => {
    await exhaustClaude(db);
  });
  withDb((db) => {
    db.prepare(`UPDATE llm_backend_state SET exhausted_until = NULL WHERE backend = 'claude'`).run();
    assert.match(proposalNotice(db), /^ccmem: claude quota exhausted until unknown\. Tell the user;/);
  });
  assert.equal(cli('admin', 'llm', 'reject').status, 0);
  withDb((db) => {
    assert.deepEqual(auditRows(db, 'llm_backend_switch_rejected'), [{ from: 'claude', to: 'codex' }]);
  });
});


// ---- Spec 2026-12-02-unhealthy-backend-failover (+ Revision 1): a down preferred backend hands work over, and says so.

const MISSING_CLAUDE = path.join(fakeDir, 'no-such-claude');
const call = () => callClaudeP('audit this', { taskType: 'security_audit' });
const ageStreak = (backend, ms) => withDb((db) => db.prepare(`UPDATE config_kv SET set_at = set_at - ? WHERE key = ?`).run(ms, `llm_backend.${backend}.failures`));
const HALF_HOUR = 30 * 60_000;

async function takeClaudeDown() {
  writeConfig({ commands: { ...COMMANDS, claude: MISSING_CLAUDE } });
  for (let i = 0; i < 3; i += 1) await assert.rejects(call(), /ENOENT/);
}

test('A3: three spawn failures of claude move the next calls to codex, audited once, shown in status', async () => {
  reset();
  await takeClaudeDown();
  rmSync(CALLS, { force: true });
  // mutation: drop the failover rule in pickActiveBackend -> claude is spawned again (ENOENT), red
  assert.equal(await call(), 'codex answer');
  assert.equal(await call(), 'codex answer');
  assert.deepEqual(calls(), ['codex', 'codex']);
  // mutation: audit on every failure past 3 instead of at exactly 3 -> 2+ rows (calls above add none, the 4th failure would), red
  withDb((db) => {
    const rows = auditRows(db, 'llm_backend_failover');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].from, 'claude');
    assert.equal(rows[0].to, 'codex');
  });
  // mutation: drop the failover line in formatLlmStatus -> red
  assert.match(cli('admin', 'llm', 'status').stdout, /^ccmem: llm failover claude -> codex since \S+: claude failed 3 calls in a row without a quota limit; next try of claude after \S+$/m);
});

test('A9: a probe that fails sends the next 30 min back to the fallback; A4: a probe that answers ends the failover', async () => {
  reset();
  await takeClaudeDown();
  ageStreak('claude', HALF_HOUR + 1000);
  rmSync(CALLS, { force: true });
  await assert.rejects(call(), /ENOENT/, 'stale streak: this call probes claude');
  assert.equal(await call(), 'codex answer', 'a failed probe: the next 30 min are codex again');
  // A3's "audited once": the probe was the 4th failure. mutation: audit at failures >= 3 instead of === 3 -> 2 rows, red
  withDb((db) => assert.equal(auditRows(db, 'llm_backend_failover').length, 1));
  ageStreak('claude', HALF_HOUR + 1000);
  writeConfig({ commands: COMMANDS });
  rmSync(CALLS, { force: true });
  assert.equal(await call(), 'claude answer', 'the probe answers');
  assert.equal(await call(), 'claude answer', 'and work stays on claude');
  assert.deepEqual(calls(), ['claude', 'claude']);
  withDb((db) => {
    // mutation: drop the audit in clearBackendFailures -> no row, red
    const back = auditRows(db, 'llm_backend_switch');
    assert.deepEqual(back.map((row) => [row.from, row.to, row.reason]), [['codex', 'claude', 'claude answered again']]);
  });
  assert.doesNotMatch(cli('admin', 'llm', 'status').stdout, /failover/, 'derived state: gone the moment the streak clears');
});

test('A10: a probe that times out does not pin later calls to the hung backend', async () => {
  reset();
  await takeClaudeDown();
  ageStreak('claude', HALF_HOUR + 1000);
  writeConfig({ commands: COMMANDS });
  process.env.CCMEM_FAKE_CLAUDE = 'hang';
  rmSync(CALLS, { force: true });
  await assert.rejects(callClaudeP('audit this', { taskType: 'security_audit', timeoutMs: 300 }), /timeout/);
  // mutation: drop the set_at refresh in resolveActiveBackendWithProbe -> the timeout leaves the streak stale, the next
  // call probes the hung claude again (timeout), red
  assert.equal(await callClaudeP('audit this', { taskType: 'security_audit', timeoutMs: 5000 }), 'codex answer');
  assert.deepEqual(calls(), ['claude', 'codex']);
});

test('A5/A5b: the fallback is the next usable backend; an old streak does not bar it; a down or exhausted one is skipped', async () => {
  reset();
  // codex failed for days long ago (#445) and was fixed since: its streak is old.
  withDb((db) => db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)`).run(
    'llm_backend.codex.failures', JSON.stringify({ failures: 54, since: 1, last_error: 'os error 17' }), Date.now() - 2 * HALF_HOUR));
  await takeClaudeDown();
  rmSync(CALLS, { force: true });
  // mutation: candidate filter ignores time (any streak >= 3 is down) -> omp, red
  assert.equal(await call(), 'codex answer');
  // codex answering cleared its old streak; now it is down (a fresh streak) -> omp
  withDb((db) => db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)`).run(
    'llm_backend.codex.failures', JSON.stringify({ failures: 3, since: Date.now(), last_error: 'boom' }), Date.now()));
  // mutation: drop the down filter for candidates -> codex, red
  assert.equal(await call(), 'omp answer');
  // omp exhausted too -> nobody usable -> claude (preferred) is tried, as before
  withDb((db) => db.prepare(`INSERT INTO llm_backend_state (backend, exhausted_until, last_error, updated_at) VALUES ('omp', ?, 'x', ?)`).run(Date.now() + HALF_HOUR, Date.now()));
  await assert.rejects(call(), /ENOENT/);
});

test('A6: failover_on_unhealthy false keeps work on the preferred backend', async () => {
  reset();
  await takeClaudeDown();
  writeConfig({ commands: { ...COMMANDS, claude: MISSING_CLAUDE }, failover_on_unhealthy: false });
  // mutation: ignore the setting -> codex answers, red
  await assert.rejects(call(), /ENOENT/);
  assert.doesNotMatch(cli('admin', 'llm', 'status').stdout, /llm failover/);
});

test('A7: the session context file leads with the failover notice, kept on prompt-submit rewrites', async () => {
  reset();
  await takeClaudeDown();
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-llm-failover-fo-'));
  const sessionId = 'failover-session-fo';
  try {
    const notice = withDb((db) => proposalNotice(db));
    // mutation: drop the failover branch in proposalNotice -> null, red
    assert.match(notice, /^ccmem: background memory work moved from claude to codex at \S+ because claude kept failing \(last: .*ENOENT.*\)\. Tell the user; it moves back once claude answers again\./);
    await handleSessionStart({ cwd, session_id: sessionId });
    assert.equal(readFileSync(getContextFilePath(cwd, sessionId), 'utf8').split('\n')[1], notice);
    await handlePromptSubmit({ cwd, session_id: sessionId, prompt: 'qqqq wwww unmatched' });
    assert.equal(readFileSync(getContextFilePath(cwd, sessionId), 'utf8').split('\n')[1], notice, 'prompt-submit keeps it');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('A11: admin llm status writes nothing, even when a probe is due', async () => {
  reset();
  await takeClaudeDown();
  ageStreak('claude', HALF_HOUR + 1000);
  const snapshot = () => withDb((db) => JSON.stringify([
    db.prepare(`SELECT key, value, set_at FROM config_kv WHERE key LIKE 'llm_backend.%' ORDER BY key`).all(),
    db.prepare(`SELECT count(*) AS n FROM audit_log`).get().n,
    db.prepare(`SELECT count(*) AS n FROM llm_switch_proposals`).get().n
  ]));
  const before = snapshot();
  // mutation: describeBackendState via resolveActiveBackendWithProbe -> set_at refreshed, red
  assert.equal(cli('admin', 'llm', 'status').status, 0);
  assert.equal(cli('admin', 'daemon', 'status').status, 0);
  assert.equal(snapshot(), before);
});

test('A12: an exhausted fallback opens no proposal (only the preferred backend asks, spec §5.5)', async () => {
  reset({ codex: 'limit' });
  await takeClaudeDown();
  await assert.rejects(call(), /usage limit/i, 'codex runs as the fallback and reports exhaustion');
  // mutation: drop the preferred-only guard in recordExhaustion -> a codex->omp proposal, red
  withDb((db) => assert.equal(openProposals(db).length, 0));
  assert.equal(await call(), 'omp answer', 'the exhausted fallback is skipped');
});

test('A13: spawn failures leave attempts unchanged, so the first retryable failure afterwards (a timeout) is still retried', async () => {
  reset();
  writeConfig({ commands: { ...COMMANDS, claude: MISSING_CLAUDE }, failover_on_unhealthy: false });
  await withDbAsync(async (db) => {
    let task = enqueue(db);
    for (let i = 0; i < 6; i += 1) {
      await runTask(db, task, dispatchLlm);
      [task] = queuedTasks(db);
      // mutation: insert the retry with currentAttempt (attempts grows) -> 6 here, and the exit below is dropped, red
      assert.equal(task.attempts, 0);
      assert.match(task.error_excerpt, new RegExp(`^backend_unavailable:${i + 1}: `));
    }
    writeConfig({ commands: COMMANDS, failover_on_unhealthy: false });
    process.env.CCMEM_FAKE_CLAUDE = 'hang';
    await runTask(db, task, async () => { await callClaudeP('audit this', { taskType: 'security_audit', timeoutMs: 300 }); });
    const [next] = queuedTasks(db);
    assert.ok(next, 'a timeout after six spawn failures is attempt 1 of 3, retried');
    assert.equal(next.attempts, 1);
  });
});

test('entering failover runs the tasks waiting on the backend that could not start now, on the fallback', async () => {
  reset();
  writeConfig({ commands: { ...COMMANDS, claude: MISSING_CLAUDE } });
  await withDbAsync(async (db) => {
    const waiting = enqueue(db);
    await runTask(db, waiting, dispatchLlm);
    const [queued] = queuedTasks(db);
    assert.ok(queued.scheduled_for > Date.now() + 30_000, 'it waits a minute');
    await assert.rejects(call(), /ENOENT/);
    await assert.rejects(call(), /ENOENT/);
    // mutation: drop the reschedule in recordBackendFailure -> still a minute out, red
    const [after] = queuedTasks(db);
    assert.ok(after.scheduled_for <= Date.now(), 'pulled forward when the third failure enters failover');
    assert.equal(auditRows(db, 'llm_backend_failover')[0].rescheduled_tasks, 1);
  });
});

test("a probe that exits non-zero is the backend's fault: the task waits and does not spend an attempt", async () => {
  reset();
  await takeClaudeDown();
  ageStreak('claude', HALF_HOUR + 1000);
  writeConfig({ commands: COMMANDS });
  process.env.CCMEM_FAKE_CLAUDE = 'broken';
  await withDbAsync(async (db) => {
    await runTask(db, enqueue(db), dispatchLlm);
    // mutation: drop the probe tag in claude-p.mjs -> a plain non-zero exit, not retryable, nothing queued, red
    const [next] = queuedTasks(db);
    assert.ok(next, 'queued again');
    assert.equal(next.attempts, 0);
    assert.match(next.error_excerpt, /^backend_unavailable:1: claude/);
  });
});

test('Revision 2: short 429s that name their retry-after are rate limits, not a down backend: no streak, no failover', async () => {
  reset({ claude: 'short' });
  for (let i = 0; i < 3; i += 1) await assert.rejects(call(), /429/);
  // mutation: count failures that carry retryAfter -> streak 3, the next call goes to codex, red
  withDb((db) => assert.equal(db.prepare(`SELECT count(*) AS n FROM config_kv WHERE key = 'llm_backend.claude.failures'`).get().n, 0));
  process.env.CCMEM_FAKE_CLAUDE = 'ok';
  assert.equal(await call(), 'claude answer');
});
