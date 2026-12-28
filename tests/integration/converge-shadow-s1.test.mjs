import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Write-time convergence, slice S1 (spec 2026-12-18-write-time-convergence-design.md §3.1, §3.4, §9 S1; plan
// 2026-12-18-converge-s1-shadow.md). The store only grows because a restatement of a memory the session already wrote
// is either inserted again (paraphrase below the 0.85 dedup bar) or dropped blind. S1 shows the model the session's own
// rows, asks for `same_as` / `replaces` per item, writes one `converge_shadow` audit per item, and turns a validated
// `same_as` into a keyed `memory_restated` audit instead of a new row. Everything else is written as today, and
// `converge.mode = "off"` is exactly today. These tests drive the real summarize task against a fake `claude` (records
// the prompt and schema, may run one SQL statement against the store mid-call) and a fake ollama (fixed vectors), so the
// cosine band the spec is about — 0.75..0.85, where dedup does not drop and paraphrase lives — can be built on purpose.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-converge-s1-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

// --- fake ollama: a fixed vector per known text; anything else (the dimension probe) gets a neutral one.
const T_TEXT = 'Keep every verification log as a file and read it whole before reporting.';
const R_TEXT = 'Verification output goes to disk, then gets read completely prior to any claim.';
const N_TEXT = 'The staging host is named kestrel and lives behind the VPN.';
const F_TEXT = 'Database migrations are rehearsed on a scratch copy before production.';
const U_TEXT = 'Always run pnpm, never npm, in the web workspace.';
const VECTORS = new Map([
  [T_TEXT, [1, 0, 0, 0]],
  [R_TEXT, [0.8, 0.6, 0, 0]], // cosine 0.80 to T: under dedup's 0.85, over the 0.75 op floor
  [N_TEXT, [0, 0, 1, 0]],
  [F_TEXT, [0, 0, 1, 0]],
  [U_TEXT, [0, 0, 0, 1]]
]);
const vectorOf = (text) => VECTORS.get(text) ?? [0.5, 0.5, 0.5, 0.5];
const ollama = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'fake:latest' }] }));
      return;
    }
    const input = JSON.parse(body || '{}').input;
    res.end(JSON.stringify({ embeddings: (Array.isArray(input) ? input : [input]).map(vectorOf) }));
  });
});
await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
test.after(() => ollama.close());
const OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

function writeConfig(converge) {
  converge ??= { mode: 'shadow' }; // what most of this file is about; the default, `apply`, has its own tests at the end
  writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
    embedding: { enabled: true, provider: 'ollama', ollama_base_url: OLLAMA_URL, ollama_model: 'fake', ollama_dim: 4 },
    summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } },
    llm: { backend: 'claude', backend_order: ['claude'], failover_on_unhealthy: false, commands: { codex: '/usr/bin/false', omp: '/usr/bin/false' } },
    converge
  }));
}
writeConfig(null);

// --- fake claude: records stdin + schema, optionally runs CCMEM_FAKE_SQL on the store (a concurrent CLI write), answers.
const FAKE = path.join(dataRoot, 'fake-claude.cjs');
const RECORD = path.join(dataRoot, 'fake-record.json');
writeFileSync(FAKE, `
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const i = args.indexOf('--json-schema');
fs.writeFileSync(process.env.CCMEM_FAKE_RECORD, JSON.stringify({ stdin, schema: i === -1 ? null : JSON.parse(args[i + 1]) }));
if (process.env.CCMEM_FAKE_SQL) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.CCMEM_FAKE_DB);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(process.env.CCMEM_FAKE_SQL);
  db.close();
}
process.stdout.write(process.env.CCMEM_FAKE_OUTPUT);
`);
process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([FAKE]);
process.env.CCMEM_FAKE_RECORD = RECORD;

const { openDb, getDbPath } = await import('../../scripts/lib/db.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { runSummarizePending, buildSummarizePrompt, SUMMARIZE_PENDING_JSON_SCHEMA } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const db = openDb();
test.after(() => db.close());
process.env.CCMEM_FAKE_DB = getDbPath();

const USER_TEXT = 'Please make the release script verify the tag before it publishes anything to the registry.';
const ASSISTANT_TEXT = 'Done. The release script now checks the tag first and refuses to publish when it is missing.';
const EXCERPT = `user: ${USER_TEXT}\nassistant: ${ASSISTANT_TEXT}`;
const SIG = 'ollama:fake:4';

// Each test's session has its own project, so one test's rows are never another test's dedup neighbours.
function mem(content, { sessionId = null, projectKey = `p-${sessionId}`, scope = 'project', type = 'rule', pinned = 0, source = 'auto_inferred', tags = '[]', createdAt = Date.now() - 60000, expiresAt = null } = {}) {
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags, session_id, embedding, embedding_sig, expires_at)
     VALUES (?, ?, ?, ?, ?, 0.5, 'active', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(scope, scope === 'global' ? null : projectKey, type, content, source, pinned, createdAt, createdAt, createdAt, tags, sessionId,
    vecToBlob(new Float32Array(vectorOf(content))), SIG, expiresAt).lastInsertRowid);
}

let promptIdx = 0;
function inject(sessionId, ids, createdAt = Date.now() - 30000) {
  promptIdx += 1;
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
     VALUES (?, ?, 'user_prompt_submit', ?, ?, 'claude-code')`
  ).run(sessionId, promptIdx, JSON.stringify(ids), createdAt);
}

function session(sessionId) {
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: USER_TEXT }] } })}\n` +
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] } })}\n`
  );
  db.prepare(
    `INSERT OR REPLACE INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at)
     VALUES (?, ?, 0, 3, 0, 2, ?)`
  ).run(sessionId, `p-${sessionId}`, Date.now());
}

const item = (content, extra = {}) => ({ content, type: 'rule', scope: 'project', tags: [], learned: 'x', ...extra });

let seq = 0;
async function extract(sessionId, { items, snapshotAt = Date.now(), sql = null, taskId = null, seams = {} }) {
  seq += 1;
  rmSync(RECORD, { force: true });
  process.env.CCMEM_FAKE_OUTPUT = JSON.stringify({ type: 'result', structured_output: { synthesized: items } });
  if (sql) process.env.CCMEM_FAKE_SQL = sql; else delete process.env.CCMEM_FAKE_SQL;
  // Transcript cursor: each extraction reads the whole transcript again from a fresh cursor; the snapshot time is the
  // last hook's (the fixture lines carry no timestamp, I5's fallback).
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  db.prepare(
    `UPDATE session_context SET transcript_path = ?, transcript_agent = 'claude-code', agent = 'claude-code', target_byte = ?,
       observed_byte = 0, observed_fp = NULL, observed_tail = NULL, observed_failures = 0, updated_at = ?
     WHERE session_id = ?`
  ).run(transcriptPath, statSync(transcriptPath).size, snapshotAt, sessionId);
  const id = taskId ?? Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'running')`
  ).run(JSON.stringify({ session_id: sessionId }), Date.now(), Date.now()).lastInsertRowid);
  await runSummarizePending(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(id), seams);
  db.prepare("UPDATE tasks SET status = 'success' WHERE id = ?").run(id);
  delete process.env.CCMEM_FAKE_SQL;
  return { id, seen: JSON.parse(readFileSync(RECORD, 'utf8')) };
}

const audits = (action, taskId) => db.prepare(
  `SELECT id, affected_ids, details FROM audit_log WHERE action = ? AND json_extract(details, '$.task_id') = ? ORDER BY id`
).all(action, taskId).map((row) => ({ ...row, details: JSON.parse(row.details) }));
const sessionRows = (sessionId) => db.prepare('SELECT id, content FROM memories WHERE session_id = ? ORDER BY id').all(sessionId);
const applied = (taskId) => audits('summarize_pending_applied', taskId)[0].details;

test('S1 shadow: a restated session-own memory is shown in full, comes back same_as, and is not inserted again', async () => {
  session('s-same');
  const target = mem(T_TEXT, { sessionId: 's-same' });
  const { id, seen } = await extract('s-same', { items: [item(R_TEXT, { same_as: target })] });

  // The session lane is in the prompt, full text, and the schema carries the op fields.
  assert.match(seen.stdin, new RegExp(`^m${target}: ${T_TEXT.replace(/[.]/g, '\\.')}$`, 'm'));
  assert.match(seen.stdin, /same_as/);
  assert.deepEqual(seen.schema.properties.synthesized.items.properties.same_as, { type: 'integer' });
  assert.deepEqual(seen.schema.properties.synthesized.items.properties.kind, { enum: ['refine', 'contradict'] });

  // mutation: omit the session lane from the shown set -> the same_as is not_shown and R_TEXT is inserted
  assert.deepEqual(sessionRows('s-same').map((r) => r.id), [target], 'no row inserted for the restatement');
  const shadow = audits('converge_shadow', id);
  assert.equal(shadow.length, 1);
  assert.equal(shadow[0].details.op, 'same');
  assert.equal(shadow[0].details.target_id, target);
  assert.equal(shadow[0].details.outcome, 'restated');
  assert.equal(shadow[0].affected_ids, null, 'a shadow audit names no memory (it must not block trust repair)');
  assert.ok(Math.abs(shadow[0].details.target_cosine - 0.8) < 1e-6);

  const restated = db.prepare(
    "SELECT affected_ids, details FROM audit_log WHERE action = 'memory_restated' AND json_extract(details, '$.task_id') = ?"
  ).all(id);
  assert.equal(restated.length, 1);
  assert.equal(restated[0].affected_ids, JSON.stringify([target]));
  const details = JSON.parse(restated[0].details);
  // C1: the full item text and its provenance survive (today's duplicate skip keeps an 80-char excerpt)
  assert.equal(details.content, R_TEXT);
  assert.equal(details.session_id, 's-same');
  assert.equal(details.transcript_path, path.join(dataRoot, 's-same.jsonl'));
  assert.equal(typeof details.snapshot_observed_at, 'number');
  assert.equal(applied(id).inserted_count, 0);
  assert.equal(applied(id).restated_count, 1);
  // Shadow touches no memory row for a restatement (no updated_at write): writes stay today's.
  const t = db.prepare('SELECT updated_at, status FROM memories WHERE id = ?').get(target);
  assert.equal(t.status, 'active');
});

test('S1 off: the same fixture is exactly today — today\'s prompt and schema, the paraphrase is inserted, no converge audit', async (t) => {
  writeConfig({ mode: 'off' });
  t.after(() => writeConfig(null)); // a red assertion here must not leave later tests in off
  session('s-off');
  const target = mem(T_TEXT, { sessionId: 's-off' });
  const { id, seen } = await extract('s-off', { items: [item(R_TEXT, { same_as: target })] });
  // mutation: ignore the mode (always shadow) -> the prompt carries the session list and the row is not inserted
  assert.equal(seen.stdin, buildSummarizePrompt(EXCERPT));
  assert.deepEqual(seen.schema, SUMMARIZE_PENDING_JSON_SCHEMA);
  assert.equal(sessionRows('s-off').length, 2, 'today inserts the 0.80 paraphrase');
  assert.equal(audits('converge_shadow', id).length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'memory_restated' AND json_extract(details, '$.task_id') = ?").get(id).n, 0);
  assert.equal(Object.hasOwn(applied(id), 'restated_count'), false, 'the applied audit keeps today\'s fields in off');
});

test('S1 shadow with nothing shown is today\'s call byte for byte', async () => {
  session('s-empty');
  const { seen } = await extract('s-empty', { items: [] });
  // mutation: always emit the converge section -> red
  assert.equal(seen.stdin, buildSummarizePrompt(EXCERPT));
  assert.deepEqual(seen.schema, SUMMARIZE_PENDING_JSON_SCHEMA);
});

test('S1 validation: a same_as outside the shown set, on a dissimilar target, or on a target changed mid-call takes today\'s path', async () => {
  session('s-val');
  const foreign = mem(T_TEXT, { sessionId: 's-elsewhere', projectKey: 'p-s-val' });
  const shownFar = mem(F_TEXT, { sessionId: 's-val' });
  const shownNear = mem(T_TEXT, { sessionId: 's-val' });

  // not shown: another session's row (mutation: accept any existing id -> restated, no insert)
  let run = await extract('s-val', { items: [item(R_TEXT, { same_as: foreign })] });
  let [shadow] = audits('converge_shadow', run.id);
  assert.equal(shadow.details.reason, 'not_shown');
  assert.equal(shadow.details.outcome, 'inserted');

  // dissimilar: shown, but cosine 0 and no trigram overlap to speak of (mutation: drop C4a -> restated, no insert)
  const before = sessionRows('s-val').length;
  run = await extract('s-val', { items: [item(U_TEXT, { same_as: shownFar })] });
  [shadow] = audits('converge_shadow', run.id);
  assert.equal(shadow.details.reason, 'dissimilar_target');
  assert.equal(shadow.details.outcome, 'inserted');
  assert.equal(sessionRows('s-val').length, before + 1);

  // changed: a concurrent write edits the target while the model runs (mutation: drop the digest compare -> restated)
  run = await extract('s-val', {
    items: [item(R_TEXT, { same_as: shownNear })],
    sql: `UPDATE memories SET content = content || ' (edited)' WHERE id = ${shownNear}`
  });
  [shadow] = audits('converge_shadow', run.id);
  assert.equal(shadow.details.reason, 'target_changed');
  assert.notEqual(shadow.details.outcome, 'restated');
});

test('S1 replaces is recorded with its would-be gate, never written', async () => {
  session('s-rep');
  const pinned = mem(T_TEXT, { sessionId: 's-rep', pinned: 1 });
  const { id } = await extract('s-rep', { items: [item(R_TEXT, { replaces: pinned, kind: 'refine' })] });
  const [shadow] = audits('converge_shadow', id);
  assert.equal(shadow.details.op, 'replace');
  assert.equal(shadow.details.kind, 'refine');
  // mutation: drop the pinned check in the would-be gate -> gate 'pass'
  assert.equal(shadow.details.gate, 'pinned');
  assert.equal(shadow.details.outcome, 'inserted');
  assert.equal(db.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(pinned).status, 'active');

  session('s-rep2');
  const fact = mem(T_TEXT, { sessionId: 's-rep2', type: 'fact', createdAt: Date.now() - 60000 });
  const late = await extract('s-rep2', { items: [item(R_TEXT, { replaces: fact, kind: 'contradict' })], snapshotAt: Date.now() });
  const [ok] = audits('converge_shadow', late.id);
  assert.equal(ok.details.gate, 'pass');
  assert.equal(ok.details.cross_type, true, 'rule replacing a fact is recorded as cross-type (Q2)');
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(fact).status, 'active', 'shadow never supersedes');

  // Another session's row is never this session's to retire, even shown in full by injection.
  session('s-rep3');
  const foreign = mem(T_TEXT, { projectKey: 'p-s-rep3', createdAt: Date.now() - 60000 });
  inject('s-rep3', [foreign], Date.now() - 30000);
  mem(U_TEXT, { sessionId: 's-rep3' });
  const other = await extract('s-rep3', { items: [item(R_TEXT, { replaces: foreign })] });
  assert.equal(audits('converge_shadow', other.id)[0].details.gate, 'other_session');
});

test('S1 every item has exactly one outcome and one shadow audit; shadow inserts no more than off; neighbours are recorded', async () => {
  const fixture = async (sessionId) => {
    session(sessionId);
    const target = mem(T_TEXT, { sessionId });
    mem(U_TEXT, { projectKey: `p-${sessionId}` }); // an older row of the scope that item 3 duplicates exactly
    return extract(sessionId, { items: [item(R_TEXT, { same_as: target }), item(N_TEXT), item(U_TEXT)] });
  };
  writeConfig({ mode: 'off' });
  let off;
  try {
    off = await fixture('s-mix-off');
  } finally {
    writeConfig(null);
  }
  const shadowRun = await fixture('s-mix-shadow');

  assert.ok(applied(shadowRun.id).inserted_count <= applied(off.id).inserted_count);
  const shadow = audits('converge_shadow', shadowRun.id);
  assert.equal(shadow.length, 3);
  assert.deepEqual(shadow.map((a) => a.details.outcome), ['restated', 'inserted', 'skipped_duplicate']);
  const a = applied(shadowRun.id);
  assert.equal(a.inserted_count + a.skipped_count + a.restated_count, 3);
  // Q5's histogram: every item not restated carries its best same-scope neighbour (from dedup's own scan)
  for (const audit of shadow.slice(1)) {
    assert.ok(audit.details.nearest && typeof audit.details.nearest.cosine === 'number', JSON.stringify(audit.details));
    assert.equal(typeof audit.details.nearest.shown, 'boolean');
  }
  assert.equal(shadow[2].details.nearest.jaccard, 1);
});

test('S1 replay restates again without a second memory_restated audit and without inserting', async () => {
  session('s-replay');
  const target = mem(T_TEXT, { sessionId: 's-replay' });
  const first = await extract('s-replay', { items: [item(R_TEXT, { same_as: target })] });
  db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(first.id);
  await extract('s-replay', { items: [item(R_TEXT, { same_as: target })], taskId: first.id });
  // mutation: drop the (target, session, digest) key check -> two memory_restated audits
  const restated = db.prepare(
    "SELECT count(*) AS n FROM audit_log WHERE action = 'memory_restated' AND json_extract(details, '$.session_id') = 's-replay'"
  ).get().n;
  assert.equal(restated, 1);
  assert.equal(sessionRows('s-replay').length, 1);
  assert.deepEqual(audits('converge_shadow', first.id).map((s) => s.details.outcome), ['restated', 'restated']);
});

test('S1 a failing shadow audit write fails neither the task nor its items (C7)', async () => {
  session('s-fail');
  mem(T_TEXT, { sessionId: 's-fail' });
  db.exec(`CREATE TEMP TRIGGER converge_shadow_fails BEFORE INSERT ON audit_log
           WHEN NEW.action = 'converge_shadow' BEGIN SELECT RAISE(ABORT, 'shadow audit refused'); END`);
  try {
    const { id } = await extract('s-fail', { items: [item(N_TEXT)] });
    // mutation: let the shadow audit error escape -> the task throws, nothing applied
    assert.equal(applied(id).inserted_count, 1);
  } finally {
    db.exec('DROP TRIGGER converge_shadow_fails');
  }
});

test('a mode that does not exist runs shadow and says so', async (t) => {
  writeConfig({ mode: 'aply' });
  t.after(() => writeConfig(null));
  session('s-typo');
  const target = mem(T_TEXT, { sessionId: 's-typo' });
  const { id } = await extract('s-typo', { items: [item(R_TEXT, { replaces: target })] });
  const [shadow] = audits('converge_shadow', id);
  assert.equal(shadow.details.mode, 'shadow');
  assert.equal(shadow.details.requested_mode, 'aply');
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(target).status, 'active');
});

// --- Review fixes (independent review of feat/converge-shadow-s1, 2026-12-18) ---

test('B1: a same_as target must cover the item -- scope, lifetime and type -- or the item is written as today', async () => {
  session('s-cover');
  // A global item restating a project row would vanish from every other project if it were suppressed.
  const projectRow = mem(T_TEXT, { sessionId: 's-cover' });
  let run = await extract('s-cover', { items: [item(R_TEXT, { same_as: projectRow, scope: 'global' })] });
  let [shadow] = audits('converge_shadow', run.id);
  // mutation: drop the scope cover check -> restated, and no global row exists
  assert.equal(shadow.details.reason, 'scope');
  assert.equal(shadow.details.outcome, 'inserted');
  assert.equal(db.prepare("SELECT count(*) AS n FROM memories WHERE scope = 'global' AND content = ?").get(R_TEXT).n, 1);

  // A permanent item restating a row that will expire would expire with it.
  session('s-life');
  const expiring = mem(T_TEXT, { sessionId: 's-life', expiresAt: Date.now() + 86400000 });
  run = await extract('s-life', { items: [item(R_TEXT, { same_as: expiring, temporal_type: 'permanent' })] });
  [shadow] = audits('converge_shadow', run.id);
  // mutation: drop the lifetime check -> restated
  assert.equal(shadow.details.reason, 'lifetime');
  assert.equal(shadow.details.outcome, 'inserted');

  // An episode or a consolidated row is not a claim an extracted rule can be evidence for.
  session('s-type');
  const episode = mem(T_TEXT, { sessionId: 's-type', type: 'episode' });
  run = await extract('s-type', { items: [item(R_TEXT, { same_as: episode })] });
  [shadow] = audits('converge_shadow', run.id);
  // mutation: drop the type check -> restated
  assert.equal(shadow.details.reason, 'type');
  assert.equal(shadow.details.outcome, 'inserted');

  // A time-bound item may restate an expiring row only if the row outlives it: the item's own date would be now + its
  // expires_in_days (or the 30-day default TTL), and a row that expires first would take the claim with it.
  session('s-life-short');
  const soon = mem(T_TEXT, { sessionId: 's-life-short', expiresAt: Date.now() + 86400000 });
  run = await extract('s-life-short', { items: [item(R_TEXT, { same_as: soon, temporal_type: 'time-bound', expires_in_days: 7 })] });
  [shadow] = audits('converge_shadow', run.id);
  // mutation: let any time-bound item restate any expiring row -> restated
  assert.equal(shadow.details.reason, 'lifetime');
  assert.equal(shadow.details.outcome, 'inserted');
  session('s-life-ttl');
  const tenDays = mem(T_TEXT, { sessionId: 's-life-ttl', expiresAt: Date.now() + 10 * 86400000 });
  run = await extract('s-life-ttl', { items: [item(R_TEXT, { same_as: tenDays, temporal_type: 'time-bound' })] });
  // mutation: ignore the default TTL (treat an undated time-bound item as covered) -> restated
  assert.equal(audits('converge_shadow', run.id)[0].details.reason, 'lifetime', 'the 30-day default outlives a 10-day row');

  // A global target covers a project item, and a time-bound item may restate a row that outlives it.
  session('s-cover-ok');
  const globalRow = mem(T_TEXT, { sessionId: 's-cover-ok', scope: 'global', expiresAt: Date.now() + 40 * 86400000 });
  run = await extract('s-cover-ok', { items: [item(R_TEXT, { same_as: globalRow, temporal_type: 'time-bound' })] });
  assert.equal(audits('converge_shadow', run.id)[0].details.outcome, 'restated');
  session('s-cover-model');
  const twoWeeks = mem(T_TEXT, { sessionId: 's-cover-model', expiresAt: Date.now() + 14 * 86400000 });
  run = await extract('s-cover-model', { items: [item(R_TEXT, { same_as: twoWeeks, temporal_type: 'time-bound', expires_in_days: 7 })] });
  assert.equal(audits('converge_shadow', run.id)[0].details.outcome, 'restated', 'a 14-day row outlives a 7-day item');
});

test('S1-review: a classification error is fail-open -- the item is written as today and the audit says why (C7)', async () => {
  session('s-classify');
  const target = mem(T_TEXT, { sessionId: 's-classify' });
  const classifyOp = () => { throw new Error('target read failed'); };
  // mutation: call classifyOp unguarded -> the task throws and nothing is applied
  const { id } = await extract('s-classify', { items: [item(R_TEXT, { same_as: target })], seams: { classifyOp } });
  const [shadow] = audits('converge_shadow', id);
  assert.equal(shadow.details.reason, 'classify_error');
  assert.equal(shadow.details.outcome, 'inserted');
  assert.equal(applied(id).inserted_count, 1);
});

test('S1-review: a shown-set read error is fail-open -- today\'s prompt and writes', async () => {
  session('s-shown-err');
  mem(T_TEXT, { sessionId: 's-shown-err' });
  const readShownSet = () => { throw new Error('shown set read failed'); };
  // mutation: call readShownSet unguarded -> the task throws before the model is called
  const { id, seen } = await extract('s-shown-err', { items: [item(N_TEXT)], seams: { readShownSet } });
  assert.equal(seen.stdin, buildSummarizePrompt(EXCERPT));
  assert.equal(applied(id).inserted_count, 1);
});

test('S2: with only injected memories shown, the prompt offers same_as, says a refinement is not same_as, and offers no replaces', async () => {
  session('s-inj-prompt');
  const shown = mem(T_TEXT, { projectKey: 'p-s-inj-prompt' });
  inject('s-inj-prompt', [shown]);
  const { seen } = await extract('s-inj-prompt', { items: [] });
  assert.match(seen.stdin, /"same_as"/);
  // mutation: drop the refinement instruction -> red
  assert.match(seen.stdin, /adds detail to, narrows or corrects a listed memory, do not set "same_as"/);
  assert.doesNotMatch(seen.stdin, /"replaces"/);
  // the judged + converge schema: both the judgment field and the op fields
  assert.deepEqual(seen.schema.properties.used_memory_ids, { type: 'array', items: { type: 'integer' } });
  assert.deepEqual(seen.schema.properties.synthesized.items.properties.same_as, { type: 'integer' });
});

test('S2: an injected-lane same_as is suppressed only at dedup level; a paraphrase in the 0.75-0.85 band is written as today', async () => {
  session('s-inj');
  const shown = mem(T_TEXT, { projectKey: 'p-s-inj' });
  inject('s-inj', [shown]);
  let run = await extract('s-inj', { items: [item(R_TEXT, { same_as: shown })] });
  let [shadow] = audits('converge_shadow', run.id);
  // mutation: treat the injected lane like the session lane -> restated, the refinement is lost
  assert.equal(shadow.details.target_lane, 'injected');
  assert.equal(shadow.details.reason, 'injected_not_duplicate');
  assert.equal(shadow.details.outcome, 'inserted');

  session('s-inj-dup');
  const dup = mem(T_TEXT, { projectKey: 'p-s-inj-dup' });
  inject('s-inj-dup', [dup]);
  run = await extract('s-inj-dup', { items: [item(T_TEXT, { same_as: dup })] });
  [shadow] = audits('converge_shadow', run.id);
  // mutation: never suppress an injected same_as -> skipped_duplicate (today's blind drop) instead of restated
  assert.equal(shadow.details.outcome, 'restated');
});

test('N5: admin cron shows restated= for a shadow summarize run, and not for an off run', async (t) => {
  const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');
  const summary = async () => JSON.stringify(await cmdAdminCron(db, { verb: 'list', verbose: true }));
  session('s-cron');
  await extract('s-cron', { items: [item(N_TEXT)] });
  // mutation: drop restated= from the cron summary -> red
  assert.match(await summary(), /inserted=1 skipped=0 restated=0/);
  writeConfig({ mode: 'off' });
  t.after(() => writeConfig(null));
  session('s-cron-off');
  await extract('s-cron-off', { items: [item(N_TEXT)] });
  assert.match(await summary(), /inserted=1 skipped=0"/);
});

// --- apply (spec 2026-12-24-batched-extraction-design.md §4): in one session the later statement wins ---

const row = (id) => db.prepare('SELECT status, superseded_by, type, content, decay_status FROM memories WHERE id = ?').get(id);

test('apply: a correction retires the row it corrects despite dedup; revert restores the old row and archives the correction', async (t) => {
  const { cmdRevert } = await import('../../scripts/lib/cmd/revert.mjs');
  const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');
  assert.equal(DEFAULT_CONFIG.converge.mode, 'apply');
  writeConfig({ mode: 'apply' });
  t.after(() => writeConfig(null));
  session('a-one');
  const old = mem(T_TEXT, { sessionId: 'a-one' });
  // Near enough that dedup drops it: this is the case that lost the correction before.
  const corrected = T_TEXT.replace('reporting', 'reporting success');
  const { id } = await extract('a-one', { items: [item(corrected, { replaces: old, kind: 'contradict', type: 'fact' })] });

  const [audit] = audits('converge_shadow', id);
  assert.equal(audit.details.outcome, 'replaced');
  assert.equal(audit.details.mode, 'apply');
  const fresh = audit.details.inserted_id;
  // mutation: send a passed replace through dedup -> skipped_duplicate, the old row stays, red
  assert.deepEqual([row(old).status, row(old).superseded_by], ['superseded', fresh]);
  // mutation: keep the item's own type -> fact, red
  assert.deepEqual({ ...row(fresh) }, { status: 'active', superseded_by: null, type: 'rule', content: corrected, decay_status: 'active' });
  assert.deepEqual([applied(id).inserted_count, applied(id).skipped_count, applied(id).replaced_count], [1, 0, 1]);
  const replaced = db.prepare("SELECT details FROM audit_log WHERE action = 'memory_replaced' ORDER BY id DESC LIMIT 1").get();
  assert.equal(JSON.parse(replaced.details).by, 'converge');

  assert.equal(cmdRevert(db, { id: old }).status, 'replacement_undone');
  assert.equal(row(old).status, 'active');
  assert.equal(row(fresh).decay_status, 'archived');
});

test('apply: every refusal leaves the old row active and sends the item on today\'s path', async (t) => {
  writeConfig({ mode: 'apply' });
  t.after(() => writeConfig(null));
  const DAY = 86_400_000;
  const cases = [
    ['pinned', { pinned: 1 }, {}],
    ['user_explicit', { source: 'user_explicit' }, {}],
    ['source', { source: 'cron_consolidated' }, {}],
    ['orca_correction', { tags: '["orca-correction"]' }, {}],
    ['scope', { scope: 'global' }, {}],
    ['type', { type: 'episode' }, {}],
    ['type', {}, { type: 'episode' }],
    ['lifetime', {}, { temporal_type: 'time-bound', expires_in_days: 300 }],
    ['lifetime', {}, { temporal_type: 'temporary' }],
    ['lifetime', { expiresAt: Date.now() + 90 * DAY }, { temporal_type: 'time-bound', expires_in_days: 7 }],
    ['chronology', { createdAt: Date.now() + DAY }, {}]
  ];
  for (const [n, [gate, target, extra]] of cases.entries()) {
    const s = `a-refuse-${n}`;
    session(s);
    const old = mem(T_TEXT, { sessionId: s, ...target });
    const { id } = await extract(s, { items: [item(R_TEXT, { replaces: old, ...extra })] });
    const [audit] = audits('converge_shadow', id);
    // mutation: drop the check that names this gate -> 'pass' and the old row is superseded, red
    assert.equal(audit.details.gate, gate, `case ${n}`);
    assert.equal(audit.details.outcome, 'inserted', `case ${n}`);
    assert.equal(row(old).status, 'active', `case ${n}`);
  }
  // A dated row may give way to one that lasts longer.
  session('a-longer');
  const dated = mem(T_TEXT, { sessionId: 'a-longer', expiresAt: Date.now() + 7 * DAY });
  await extract('a-longer', { items: [item(R_TEXT, { replaces: dated })] });
  assert.equal(row(dated).status, 'superseded');
});

test('apply: a target edited while the model ran, and a write that fails half way, change nothing', async (t) => {
  writeConfig({ mode: 'apply' });
  t.after(() => writeConfig(null));
  session('a-edited');
  const edited = mem(T_TEXT, { sessionId: 'a-edited' });
  const run = await extract('a-edited', {
    items: [item(R_TEXT, { replaces: edited })], sql: `UPDATE memories SET content = content || ' (edited)' WHERE id = ${edited}`
  });
  assert.equal(audits('converge_shadow', run.id)[0].details.gate, 'target_changed');
  assert.equal(row(edited).status, 'active');

  session('a-fault');
  const old = mem(T_TEXT, { sessionId: 'a-fault' });
  db.exec(`CREATE TEMP TRIGGER replace_fails BEFORE INSERT ON audit_log
           WHEN NEW.action = 'memory_replaced' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  try {
    const { id } = await extract('a-fault', { items: [item(R_TEXT, { replaces: old })] });
    const [audit] = audits('converge_shadow', id);
    // mutation: write outside one transaction -> two rows beside the old one, or an old row retired for nothing, red
    assert.deepEqual([audit.details.gate, audit.details.outcome], ['replace_error', 'inserted']);
    assert.equal(row(old).status, 'active');
    assert.equal(sessionRows('a-fault').length, 2, 'the old row and today\'s insert');
  } finally {
    db.exec('DROP TRIGGER replace_fails');
  }
});

test('apply: of two items that name one row the first wins; the second is written as today', async (t) => {
  writeConfig({ mode: 'apply' });
  t.after(() => writeConfig(null));
  session('a-two');
  const old = mem(T_TEXT, { sessionId: 'a-two' });
  const { id } = await extract('a-two', { items: [item(R_TEXT, { replaces: old }), item(`${T_TEXT} Then name the file in the answer.`, { replaces: old })] });
  assert.deepEqual(audits('converge_shadow', id).map((a) => a.details.outcome), ['replaced', 'inserted']);
  assert.equal(audits('converge_shadow', id)[1].details.gate, 'target_changed');
});

test('apply: the write reads the target again, so an edit by another process after the gate is not overwritten', async () => {
  const { replaceTarget, contentDigest } = await import('../../scripts/lib/converge.mjs');
  const { prepareMemory } = await import('../../scripts/lib/cmd/save.mjs');
  session('a-race');
  const old = mem(T_TEXT, { sessionId: 'a-race' });
  const prepared = () => prepareMemory({
    cwd: process.cwd(), content: R_TEXT, scope: 'project', type: 'rule', source: 'auto_inferred', projectKey: 'p-a-race', embedSync: false
  });
  // mutation: drop the digest compare inside the transaction -> the edited row is retired, red
  assert.deepEqual(replaceTarget(db, prepared(), { targetId: old, digest: contentDigest('what the model was shown') }), { refused: 'target_changed' });
  assert.equal(row(old).status, 'active');
  assert.ok(replaceTarget(db, prepared(), { targetId: old, digest: contentDigest(T_TEXT) }).inserted.id);
  assert.equal(row(old).status, 'superseded');
});
