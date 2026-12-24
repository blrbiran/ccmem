import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #570 (spec 2026-12-02-extraction-judged-usage-design.md, Revision 1): the only "was this memory used" signal (a
// verbatim quote or m<id> in the reply) fired twice in 14 days, so recall-report could not tell a memory that shaped the
// work from one that was ignored. The extraction call that already reads the transcript now also names which injected
// memories the agent applied. These tests drive the real summarize task against a fake `claude` that records the prompt
// and schema it was given, so they pin what the model is asked, what code keeps of its answer, and what is recorded.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-judged-usage-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
  embedding: { enabled: false },
  summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } },
  // Only the fake claude may answer; a failover must never reach a real codex/omp.
  llm: { backend: 'claude', backend_order: ['claude'], failover_on_unhealthy: false, commands: { codex: '/usr/bin/false', omp: '/usr/bin/false' } }
}));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const FAKE = path.join(dataRoot, 'fake-claude.cjs');
const RECORD = path.join(dataRoot, 'fake-record.json');
writeFileSync(FAKE, `
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const i = args.indexOf('--json-schema');
fs.writeFileSync(process.env.CCMEM_FAKE_RECORD, JSON.stringify({ stdin, schema: i === -1 ? null : JSON.parse(args[i + 1]) }));
process.stdout.write(process.env.CCMEM_FAKE_OUTPUT);
`);
process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([FAKE]);
process.env.CCMEM_FAKE_RECORD = RECORD;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending, buildSummarizePrompt, SUMMARIZE_PENDING_JSON_SCHEMA } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const { cmdRecallReport, formatRecallReport } = await import('../../scripts/lib/admin/recall-report.mjs');
const { inferFromTranscript } = await import('../../scripts/lib/feedback.mjs');

const db = openDb();
test.after(() => db.close());

const USER_TEXT = 'Please make the release script verify the tag before it publishes anything to the registry.';
const ASSISTANT_TEXT = 'Done. The release script now checks the tag first and refuses to publish when it is missing.';
const EXCERPT = `user: ${USER_TEXT}\nassistant: ${ASSISTANT_TEXT}`;

function mem(content) {
  const now = Date.now();
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags)
     VALUES ('global', NULL, 'rule', ?, 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]')`
  ).run(content, now, now, now).lastInsertRowid);
}

let promptIdx = 0;
function inject(session, ids, createdAt) {
  promptIdx += 1;
  return Number(db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
     VALUES (?, ?, 'user_prompt_submit', ?, ?, 'codex')`
  ).run(session, promptIdx, JSON.stringify(ids), createdAt).lastInsertRowid);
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
     VALUES (?, 'demo/repo', 0, 3, 0, 2, ?)`
  ).run(sessionId, Date.now());
  return transcriptPath;
}

// One extraction over the session's transcript; the fake answers `output` (an object is sent as claude's structured
// output envelope, a string verbatim). Returns what the fake was given.
let seq = 0;
async function extract(sessionId, { output, snapshotAt, originAgent = 'codex' }) {
  seq += 1;
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  rmSync(RECORD, { force: true });
  process.env.CCMEM_FAKE_OUTPUT = typeof output === 'string' ? output : JSON.stringify({ type: 'result', structured_output: output });
  // Transcript cursor: each extraction reads the whole transcript again from a fresh cursor; the snapshot time is the
  // last hook's (the fixture lines carry no timestamp, I5's fallback) and the origin is the session's attribution.
  db.prepare(
    `UPDATE session_context SET transcript_path = ?, transcript_agent = 'claude-code', agent = ?, target_byte = ?,
       observed_byte = 0, observed_fp = NULL, observed_tail = NULL, observed_failures = 0, updated_at = ?
     WHERE session_id = ?`
  ).run(transcriptPath, originAgent, statSync(transcriptPath).size, snapshotAt ?? Date.now(), sessionId);
  const taskId = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'running')`
  ).run(JSON.stringify({ session_id: sessionId }), Date.now(), Date.now()).lastInsertRowid);
  await runSummarizePending(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  db.prepare("UPDATE tasks SET status = 'success' WHERE id = ?").run(taskId);
  return JSON.parse(readFileSync(RECORD, 'utf8'));
}

// The candidate lines of the prompt, in order: [id, text].
function candidates(prompt) {
  return [...prompt.matchAll(/^m(\d+): (.*)$/gm)].map((m) => [Number(m[1]), m[2]]);
}

function rows(sessionId) {
  return db.prepare(
    `SELECT id, injection_source, outcome, outcome_locked, evidence, agent, recorded_at, injected_ids
     FROM memory_feedback WHERE session_id = ? ORDER BY id`
  ).all(sessionId).map((row) => ({ ...row, injected_ids: JSON.parse(row.injected_ids) }));
}
const row = (sessionId, outcome) => rows(sessionId).filter((r) => r.outcome === outcome);

const T0 = Date.now() - 3600000;

test('#570 the prompt lists this session\'s injected memories, newest injection first, 200 chars each, and asks for the object form', async () => {
  const long = (tag) => `${tag} ${'keep verification runs unfiltered so exit codes survive. '.repeat(6)}`;
  const [a, b, c, other] = ['alpha', 'bravo', 'charlie', 'other'].map((tag) => mem(long(tag)));
  session('s-order');
  inject('s-order', [a, b], T0);
  inject('s-order', [c, a], T0 + 1000);
  // Same created_at: the higher row id is the newer injection (ties go created_at DESC, id DESC).
  inject('s-order', [b], T0 + 2000);
  const tie = mem(long('tie'));
  inject('s-order', [tie], T0 + 2000);
  inject('s-other', [other], T0 + 1500);

  const seen = await extract('s-order', { output: { synthesized: [] }, snapshotAt: T0 + 5000 });
  const listed = candidates(seen.stdin);
  // mutation: read every session's injections -> `other` is listed; ORDER BY created_at ASC -> a comes first;
  // drop the id tiebreak -> b before tie.
  assert.deepEqual(listed.map(([id]) => id), [tie, b, c, a]);
  for (const [id, text] of listed) {
    // mutation: drop the 200-char cut -> the 300+ char content is listed whole
    assert.equal(text, db.prepare('SELECT content FROM memories WHERE id = ?').get(id).content.slice(0, 200));
  }
  // R1.3: with candidates a bare array would lose the field, so the object form is required.
  assert.doesNotMatch(seen.stdin, /Return an array or an object/);
  assert.match(seen.stdin, /used_memory_ids/);
  // R1.2: the judged schema rides only on a call that has candidates.
  assert.deepEqual(seen.schema.properties.used_memory_ids, { type: 'array', items: { type: 'integer' } });
  assert.deepEqual(seen.schema.required, ['synthesized'], 'a backend that omits the field still answers validly');
});

test('#570 at most 50 candidates, and an id deleted from memories is not offered', async () => {
  const ids = Array.from({ length: 60 }, (_, n) => mem(`cap memory number ${n}`));
  session('s-cap');
  inject('s-cap', ids, T0);
  const gone = mem('this memory is deleted before extraction runs');
  inject('s-cap', [gone], T0 + 1000);
  db.prepare('DELETE FROM memories WHERE id = ?').run(gone);
  const seen = await extract('s-cap', { output: { synthesized: [] }, snapshotAt: T0 + 5000 });
  const listed = candidates(seen.stdin).map(([id]) => id);
  // mutation: drop the existence filter -> `gone` is listed (with no text); drop the cap -> 60 lines
  assert.equal(listed.includes(gone), false);
  assert.equal(listed.length, 50);
  assert.deepEqual(listed, ids.slice(0, 50));
});

test('#570 with nothing injected the call is exactly today\'s: same prompt bytes, same schema', async (t) => {
  session('s-none');
  const seen = await extract('s-none', { output: { synthesized: [] }, snapshotAt: T0 + 5000 });
  assert.equal(seen.stdin, buildSummarizePrompt(EXCERPT));
  // Pinned apart from the builder (comparing it with itself could not fail): today's wording, transcript right after
  // the last instruction. mutation: always emit the candidate section -> red
  assert.match(seen.stdin, /^Return an array or an object with a synthesized array\.$/m);
  assert.doesNotMatch(seen.stdin, /used_memory_ids|shown to the agent/);
  assert.ok(seen.stdin.endsWith(`they are not the memory text.\n\n${EXCERPT}`));
  // mutation: always pass the judged schema -> red
  assert.deepEqual(seen.schema, SUMMARIZE_PENDING_JSON_SCHEMA);
  assert.deepEqual(rows('s-none'), []);

  // The per-call cost the spec estimated (section 2, R1.8), measured on this fixture's prompt: 7 candidates of 200 chars
  // (the typical one-or-two-injection window) and the 50 cap.
  const cand = (n) => Array.from({ length: n }, (_, i) => ({ id: 10000 + i, content: 'x'.repeat(200) }));
  const base = buildSummarizePrompt(EXCERPT);
  for (const n of [1, 7, 50]) {
    const withCands = buildSummarizePrompt(EXCERPT, cand(n));
    t.diagnostic(`prompt growth with ${n} candidate(s) of 200 chars: +${withCands.length - base.length} chars, +${Buffer.byteLength(withCands) - Buffer.byteLength(base)} bytes (base ${base.length} chars)`);
  }
});

test('#570 a used id among the candidates is recorded once with the judged ids; an id the model invents is dropped', async () => {
  const [a, b] = [mem('use pnpm in this repository, never npm'), mem('the staging host is called kestrel')];
  const stranger = mem('a memory that was never injected into this session');
  session('s-used');
  inject('s-used', [a, b], T0);
  await extract('s-used', { output: { synthesized: [], used_memory_ids: [a, stranger, 999999, a, '7'] }, snapshotAt: T0 + 5000, originAgent: 'pi' });

  const used = row('s-used', 'used_by_extraction');
  const judged = row('s-used', 'judged_by_extraction');
  // mutation: skip the candidate filter -> stranger / 999999 recorded; skip dedupe -> [a, a]
  assert.equal(used.length, 1);
  assert.deepEqual(used[0].injected_ids, [a]);
  assert.equal(judged.length, 1);
  assert.deepEqual(judged[0].injected_ids.sort((x, y) => x - y), [a, b]);
  for (const r of [...used, ...judged]) {
    assert.equal(r.injection_source, 'summarize_pending');
    assert.equal(r.outcome_locked, 1);
    assert.equal(r.evidence, 'extraction');
    // R1.9: the attribution the hook queued, through storableAgent (pi is storable since migration 024)
    assert.equal(r.agent, 'pi');
    assert.equal(r.recorded_at, T0 + 5000, 'recorded_at is the snapshot the judgment covered');
  }
});

test('#570 a later snapshot is offered every row delivered up to it and merges into the same rows', async () => {
  const [a, b, c] = [mem('merge memory a'), mem('merge memory b'), mem('merge memory c')];
  session('s-merge');
  inject('s-merge', [a, b], T0);
  await extract('s-merge', { output: { synthesized: [], used_memory_ids: [a] }, snapshotAt: T0 + 5000 });
  inject('s-merge', [c, a], T0 + 6000);
  // An injection after this task's snapshot belongs to the next judgment, not this one.
  const late = mem('injected after the second snapshot');
  inject('s-merge', [late], T0 + 9000);
  const seen = await extract('s-merge', { output: { synthesized: [], used_memory_ids: [c] }, snapshotAt: T0 + 8000 });

  // b was delivered once, before the first judgment, and can be used in these turns: it is offered again.
  // mutation: bound by the last judgment -> b missing; ignore the snapshot bound -> late listed
  assert.deepEqual(candidates(seen.stdin).map(([id]) => id), [c, a, b]);
  const used = row('s-merge', 'used_by_extraction');
  const judged = row('s-merge', 'judged_by_extraction');
  // mutation: insert a new row each time -> two rows of each
  assert.equal(used.length, 1);
  assert.equal(judged.length, 1);
  assert.deepEqual(used[0].injected_ids.sort((x, y) => x - y), [a, c]);
  assert.deepEqual(judged[0].injected_ids.sort((x, y) => x - y), [a, b, c]);
  assert.equal(judged[0].recorded_at, T0 + 8000);
  assert.equal(used[0].recorded_at, T0 + 8000);
});

test('#570 an answer without the field (absent, null, or a bare array) records nothing: unjudged, not judged unused', async () => {
  const a = mem('absent-field memory');
  session('s-absent');
  inject('s-absent', [a], T0);
  // mutation: treat a missing field as [] -> a judged row appears
  await extract('s-absent', { output: { synthesized: [] }, snapshotAt: T0 + 5000 });
  assert.deepEqual(rows('s-absent'), []);
  // R1.2: codex's strict schema returns null for an omitted optional field.
  await extract('s-absent', { output: { synthesized: [], used_memory_ids: null }, snapshotAt: T0 + 5000 });
  assert.deepEqual(rows('s-absent'), []);
  // R1.3: a bare array (OMP has no structured output) carries no field.
  await extract('s-absent', { output: JSON.stringify([]), snapshotAt: T0 + 5000 });
  assert.deepEqual(rows('s-absent'), []);
  // The judgment window did not move, so the next snapshot still offers a.
  const seen = await extract('s-absent', { output: { synthesized: [], used_memory_ids: [] }, snapshotAt: T0 + 6000 });
  assert.deepEqual(candidates(seen.stdin).map(([id]) => id), [a]);
  // An explicit [] is a judgment: judged, nothing used.
  assert.equal(row('s-absent', 'judged_by_extraction').length, 1);
  assert.equal(row('s-absent', 'used_by_extraction').length, 0);
});

test('#570 a session with no candidates records nothing, whatever the output says', async () => {
  const stray = mem('never injected anywhere');
  session('s-nocand');
  await extract('s-nocand', { output: { synthesized: [], used_memory_ids: [stray] }, snapshotAt: T0 + 5000 });
  assert.deepEqual(rows('s-nocand'), []);
});

test('#570 the readers that look for outcome = unknown never pick an extraction row', async () => {
  const a = mem('reader-isolation memory');
  const transcriptPath = session('s-readers');
  inject('s-readers', [a], T0);
  db.prepare(
    `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, recorded_at)
     VALUES ('s-readers', 'user_prompt_submit', ?, 'unknown', ?)`
  ).run(JSON.stringify([a]), T0 + 10);
  // The extraction rows are newer than the unknown row, so a reader ordering by recorded_at would see them first.
  await extract('s-readers', { output: { synthesized: [], used_memory_ids: [a] }, snapshotAt: T0 + 5000 });
  const before = row('s-readers', 'used_by_extraction');
  assert.equal(before.length, 1);

  writeFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Actually, I was wrong about that.' }] } })}\n`);
  inferFromTranscript(db, 's-readers', transcriptPath);
  // mutation: record the extraction rows with outcome 'unknown' -> the self-correction lands on them
  assert.deepEqual(row('s-readers', 'used_by_extraction'), before);
  assert.equal(row('s-readers', 'judged_by_extraction').length, 1);
  assert.equal(row('s-readers', 'unhelpful').length, 1);
});

test('#570 recall-report counts used sessions per memory and the judged totals, apart from the feedback totals', async () => {
  const report = cmdRecallReport(db, { days: 30, top: 100, now: Date.now() });
  const judged = db.prepare("SELECT session_id, injected_ids FROM memory_feedback WHERE outcome = 'judged_by_extraction'").all();
  const used = db.prepare("SELECT session_id, injected_ids FROM memory_feedback WHERE outcome = 'used_by_extraction'").all();
  const distinct = (list) => new Set(list.flatMap((r) => JSON.parse(r.injected_ids))).size;
  assert.deepEqual(report.extraction, {
    judged_sessions: new Set(judged.map((r) => r.session_id)).size,
    judged_memories: distinct(judged),
    used_memories: distinct(used)
  });
  assert.ok(report.extraction.judged_sessions >= 4 && report.extraction.used_memories >= 3, 'the fixture above judged something');
  // R1.4: extraction rows are their own bucket, not feedback rows.
  const plain = db.prepare("SELECT count(*) AS n FROM memory_feedback WHERE injection_source <> 'summarize_pending'").get().n;
  // mutation: count every feedback row -> the extraction rows inflate rows
  assert.equal(report.feedback.rows, plain);
  const split = cmdRecallReport(db, { days: 30, top: 1, byAgent: true, now: Date.now() });
  // mutation: drop the exclusion from the by-agent split -> codex/pi rows appear
  assert.equal(split.by_agent.reduce((n, r) => n + r.feedback_rows, 0), plain);
  const usedIds = new Set(used.flatMap((r) => JSON.parse(r.injected_ids)));
  for (const m of report.memories) {
    const sessions = used.filter((r) => JSON.parse(r.injected_ids).includes(m.id)).length;
    assert.equal(m.used_count, sessions, `m${m.id}`);
    // `referenced` stays the verbatim signal: an extraction row is not a helpful row.
    assert.equal(m.referenced_count, 0, `m${m.id}`);
  }
  assert.ok([...usedIds].every((id) => report.memories.some((m) => m.id === id && m.used_count >= 1)));
  const text = formatRecallReport(report);
  assert.match(text, new RegExp(`judged by extraction: ${report.extraction.judged_sessions} sessions, ${report.extraction.used_memories} of ${report.extraction.judged_memories} judged memories used`));
  assert.match(text, /used is the extraction model's judgement, made for each part of the transcript/);
});
