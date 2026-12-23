import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Transcript cursor spec 2026-12-18 (rev1 as amended by Rev2-Rev5), §6 criteria as amended. summarize_pending
// extracts each part of a session once, from a per-session byte cursor: the unread prefix in chunks of conversation
// text, never the tail; a Stop during a call discards nothing; a failing chunk cannot wedge a session; a rewritten
// file is noticed; a legacy session is seeded where the old tail window would have read. The model is the callModel
// seam (R5.9): each test sees exactly the prompts the daemon would send.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-summarize-cursor-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
delete process.env.CCMEM_CLAUDE_P_COMMAND;
delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
  embedding: { enabled: false },
  summarize: { transcript_excerpt_max: 16000, quality_gate: { enabled: false }, content_refiner: { enabled: false } }
}));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { handleStop } = await import('../../scripts/handlers/stop.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const { reclaimOrphanedTasks, runTask } = await import('../../scripts/daemon/loop.mjs');
const { sweepSummarizeBacklog } = await import('../../scripts/daemon/tasks/summarize-queue.mjs');
const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
const db = openDb();
test.after(() => db.close());

let counter = 0;
const line = (role, text, timestamp = '2026-12-19T00:00:00.000Z') =>
  `${JSON.stringify({ type: role, timestamp, message: { role, content: [{ type: 'text', text }] } })}\n`;
const tool = (text) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] }, toolUseResult: {} })}\n`;
const filler = (tag, chars) => `${tag} ${'conversation text that is long enough. '.repeat(Math.ceil(chars / 39))}`.slice(0, chars);

async function newSession(text, { sessionId = `cursor-${++counter}` } = {}) {
  const transcript = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(transcript, text);
  await stop(sessionId, transcript);
  return { sessionId, transcript };
}

function stop(sessionId, transcript) {
  return handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: dataRoot });
}

const queued = (sessionId) => db.prepare(
  `SELECT * FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.session_id') = ?`
).get(sessionId);
const rows = (sessionId) => db.prepare(
  `SELECT id, status, error_excerpt, scheduled_for FROM tasks WHERE type = 'summarize_pending' AND json_extract(payload, '$.session_id') = ? ORDER BY id`
).all(sessionId).map((row) => ({ ...row }));
const cursor = (sessionId) => ({ ...db.prepare(
  'SELECT target_byte, observed_byte, observed_fp, observed_tail, observed_failures FROM session_context WHERE session_id = ?'
).get(sessionId) });
const audits = (action, sessionId) => db.prepare(
  `SELECT details FROM audit_log WHERE action = ? AND json_extract(details, '$.session_id') = ? ORDER BY id`
).all(action, sessionId).map((row) => JSON.parse(row.details));

function recorder(answer = () => ({ synthesized: [] })) {
  const prompts = [];
  const callModel = async (prompt, opts) => {
    prompts.push(prompt);
    const value = await answer(prompt, prompts.length, opts);
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  return { prompts, callModel };
}

// One queued row through the real loop settle (runTask), as the daemon runs it.
async function runQueued(sessionId, deps = {}) {
  const task = queued(sessionId);
  assert.ok(task, `no queued row for ${sessionId}`);
  db.prepare('UPDATE tasks SET scheduled_for = ? WHERE id = ?').run(Date.now() - 1, task.id);
  await runTask(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id), (loopDb, row) => runSummarizePending(loopDb, row, deps));
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
}

async function drain(sessionId, deps, max = 10) {
  for (let i = 0; i < max && queued(sessionId); i += 1) await runQueued(sessionId, deps);
}

const memory = (content, type = 'rule') => ({ synthesized: [{ content, type, scope: 'project', tags: ['cursor'], learned: content }] });

test('criterion 1: a Stop during the model call discards nothing; the next row reads only what came after', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('FIRST-TURN', 400)) + line('assistant', 'Noted the first turn.'));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const model = recorder(async (prompt, n) => {
    if (n === 1) await gate;
    return memory(n === 1 ? 'Release builds always run the dry-run step first.' : 'Reviews keep follow-up answers in a separate thread.');
  });
  const first = runQueued(sessionId, { callModel: model.callModel });
  for (const started = Date.now(); model.prompts.length === 0;) {
    if (Date.now() - started > 3000) { release(); throw new Error('the model was never called'); }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  appendFileSync(transcript, line('user', filler('SECOND-TURN', 400)));
  await stop(sessionId, transcript);
  assert.deepEqual(rows(sessionId).map((row) => row.status), ['running', 'queued']);
  release();
  await first;
  await runQueued(sessionId, { callModel: model.callModel });
  // mutation: re-add a post-call "newer queued row exists -> superseded" check -> the first row is superseded, red
  assert.deepEqual(rows(sessionId).map((row) => row.status), ['success', 'success']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE session_id = ?`).get(sessionId).n, 2);
  assert.equal(audits('summarize_pending_superseded', sessionId).length, 0);
  assert.ok(model.prompts[0].includes('FIRST-TURN') && !model.prompts[0].includes('SECOND-TURN'));
  assert.ok(model.prompts[1].includes('SECOND-TURN'));
  assert.equal(model.prompts[1].split('FIRST-TURN').length - 1 <= 1, true, 'the first turn is at most context, never new text');
});

test('criterion 2: a 40,000-character backlog drains in three tasks whose ranges tile the file in order', async () => {
  const turns = Array.from({ length: 10 }, (_, i) => line(i % 2 ? 'assistant' : 'user', filler(`TURN-${i}`, 3990)));
  const text = turns.join('') + tool('x'.repeat(5000));
  const { sessionId, transcript } = await newSession(text);
  const model = recorder();
  await drain(sessionId, { callModel: model.callModel });
  const applied = audits('summarize_pending_applied', sessionId);
  assert.equal(applied.length, 3);
  assert.equal(applied[0].from_byte, 0);
  for (let i = 1; i < applied.length; i += 1) assert.equal(applied[i].from_byte, applied[i - 1].to_byte, 'no gap, no overlap');
  assert.equal(applied.at(-1).to_byte, statSync(transcript).size);
  // mutation: read the range and keep its last `limit` characters (the tail window) -> TURN-0 is never sent, red
  assert.ok(model.prompts[0].includes('TURN-0'));
  assert.ok(model.prompts[1].includes('TURN-4') && !model.prompts[1].includes('TURN-0 '));
  assert.ok(model.prompts[2].includes('TURN-9'));
  for (const details of applied) assert.ok(details.chars <= 16000);
  assert.equal(audits('observation_gap', sessionId).length, 0);
  assert.deepEqual(cursor(sessionId).observed_failures, 0);
});

test('criterion 3: once drained, Stops without new bytes queue nothing and call no model', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('ONCE', 400)));
  const model = recorder();
  await drain(sessionId, { callModel: model.callModel });
  assert.equal(model.prompts.length, 1);
  for (let i = 0; i < 3; i += 1) await stop(sessionId, transcript);
  assert.equal(queued(sessionId), undefined);
  assert.equal(model.prompts.length, 1);
});

test('criterion 4: a fault after the model call leaves the cursor; the retry covers the same range; a reclaim does too', async () => {
  const { sessionId } = await newSession(line('user', filler('REPLAY', 400)) + line('assistant', 'ok'));
  const before = cursor(sessionId).observed_byte;
  const broken = async () => { throw Object.assign(new Error('disk I/O error'), { ccmemInsertFailure: true, errcode: 10, code: 'ERR_SQLITE_ERROR' }); };
  const model = recorder(() => memory('Deploys always go blue before green in this repo.'));
  const failed = await runQueued(sessionId, { callModel: model.callModel, insert: broken });
  assert.equal(failed.status, 'skipped');
  assert.match(failed.error_excerpt, /^skipped: chunk_retry: /);
  assert.equal(failed.outcome, 'chunk_retry');
  assert.equal(cursor(sessionId).observed_byte, before);
  assert.equal(cursor(sessionId).observed_failures, 1);
  // A daemon that dies mid-run: the reclaim marks the row failed and the startup sweep queues the session again.
  const retry = queued(sessionId);
  db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(retry.id);
  reclaimOrphanedTasks(db);
  sweepSummarizeBacklog(db);
  await runQueued(sessionId, { callModel: model.callModel });
  const [applied] = audits('summarize_pending_applied', sessionId);
  assert.equal(applied.from_byte, before);
  assert.equal(applied.inserted_count, 1);
  assert.equal(cursor(sessionId).observed_failures, 0);
});

test('criterion 5: a chunk that keeps failing becomes one recorded gap after three calls; the next chunk is extracted', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('POISON', 15990)));
  appendFileSync(transcript, line('user', filler('HEALTHY', 400)));
  let failingCalls = 0;
  const failing = async (prompt) => {
    if (prompt.includes('POISON')) {
      failingCalls += 1;
      throw new Error('model answered nonsense');
    }
    return JSON.stringify(memory('Healthy chunks are still extracted after a gap.'));
  };
  // The second chunk is not visible to the first task: the target is the first Stop's.
  const t0 = Date.now();
  let task = await runQueued(sessionId, { callModel: failing, now: () => t0 });
  assert.match(task.error_excerpt, /^skipped: chunk_retry: model answered nonsense/);
  assert.equal(queued(sessionId).scheduled_for, t0 + 60_000);
  assert.match(queued(sessionId).error_excerpt, /^chunk_retry:1: /);
  task = await runQueued(sessionId, { callModel: failing, now: () => t0 });
  assert.equal(queued(sessionId).scheduled_for, t0 + 120_000);
  // A backend that is down is the backend's state: it does not count against the chunk.
  await runQueued(sessionId, { callModel: async () => { throw Object.assign(new Error('spawn claude ENOENT'), { backendUnavailable: { backend: 'claude' } }); } });
  assert.equal(cursor(sessionId).observed_failures, 2);
  await stop(sessionId, transcript);
  task = await runQueued(sessionId, { callModel: failing });
  assert.match(task.error_excerpt, /^skipped: chunk_failed: /);
  assert.equal(task.outcome, 'observation_gap');
  const [gap] = audits('observation_gap', sessionId);
  assert.equal(gap.reason, 'chunk_failed');
  assert.equal(gap.failures, 3);
  assert.equal(cursor(sessionId).observed_byte, gap.to_byte);
  assert.ok(queued(sessionId), 'the rest of the session is queued (an ended session still drains)');
  await drain(sessionId, { callModel: failing });
  // mutation: rethrow a counted failure to the loop -> the loop retries the same chunk and calls the model a 4th time, red
  assert.equal(failingCalls, 3);
  assert.equal(audits('summarize_pending_applied', sessionId).length, 1);
  const health = describeExtractionHealth(db);
  assert.ok(health.failed_24h >= 3, 'chunk failures are failures to the health read');
});

test('Rev8: calls that time out lose nothing while the backend answers nobody; once it answers others they count and the chunk ends', async () => {
  const { sessionId } = await newSession(line('user', filler('SLOW', 400)));
  const before = cursor(sessionId).observed_byte;
  let recovered = false;
  const slow = async () => {
    if (recovered) return JSON.stringify(memory('A slow backend never costs a memory in this repo.'));
    throw Object.assign(new Error('claude -p timeout after 180000ms'), { timedOut: true, callFailed: true });
  };
  // Earlier tests' successes are older than this session's queued row, so they are no evidence.
  db.prepare("UPDATE tasks SET finished_at = 1 WHERE status = 'success'").run();
  // mutation: count every timeout -> the third attempt records a gap and moves the cursor, red
  for (let i = 0; i < 5; i += 1) {
    const task = await runQueued(sessionId, { callModel: slow });
    assert.equal(task.status, 'failed');
    assert.equal(cursor(sessionId).observed_byte, before);
    assert.equal(cursor(sessionId).observed_failures, 0);
    assert.ok(queued(sessionId).scheduled_for - queued(sessionId).enqueued_at <= 3_600_000);
  }
  assert.equal(audits('observation_gap', sessionId).length, 0);

  // The same failure while another session is extracted: now the chunk is the difference.
  const poison = await newSession(line('user', filler('POISON-SLOW', 400)));
  for (let i = 0; i < 3; i += 1) {
    const healthy = await newSession(line('user', filler(`OTHER-${i}`, 400)));
    db.prepare('UPDATE tasks SET enqueued_at = enqueued_at - 1000 WHERE id = ?').run(queued(poison.sessionId).id);
    await runQueued(healthy.sessionId, { callModel: recorder().callModel });
    // mutation: never count a failed call -> no gap is ever recorded, red
    await runQueued(poison.sessionId, { callModel: slow });
  }
  assert.equal(audits('observation_gap', poison.sessionId)[0]?.failures, 3);

  recovered = true;
  await runQueued(sessionId, { callModel: slow });
  assert.equal(audits('summarize_pending_applied', sessionId)[0].from_byte, before);
});

test('criterion 6: a rewritten file resets the cursor; an identical copy at a new inode keeps it', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('ORIGINAL', 400)));
  await drain(sessionId, { callModel: recorder().callModel });
  const settled = cursor(sessionId);
  assert.ok(settled.observed_tail);
  // Same bytes, new inode: nothing happens.
  const copy = `${transcript}.copy`;
  copyFileSync(transcript, copy);
  renameSync(copy, transcript);
  appendFileSync(transcript, line('assistant', filler('APPENDED', 400)));
  await stop(sessionId, transcript);
  await drain(sessionId, { callModel: recorder().callModel });
  assert.equal(audits('transcript_reset', sessionId).length, 0);
  // Different bytes before the cursor (a rewrite that grew): fingerprint reset, reseeded by the walk, context cleared.
  writeFileSync(transcript, line('user', filler('REWRITTEN', 900)) + line('assistant', filler('REWRITTEN-REPLY', 900)));
  await stop(sessionId, transcript);
  const model = recorder();
  await drain(sessionId, { callModel: model.callModel });
  const [reset] = audits('transcript_reset', sessionId);
  assert.equal(reset.reason, 'fingerprint');
  assert.ok(model.prompts[0].includes('REWRITTEN'));
  assert.equal(model.prompts[0].includes('CONTEXT (already processed'), false, 'a reset clears the context');
  // A file now shorter than the cursor: the Stop moves the target down and the same rule resets it.
  writeFileSync(transcript, line('user', filler('SHORT', 250)));
  await stop(sessionId, transcript);
  await drain(sessionId, { callModel: recorder().callModel });
  assert.equal(audits('transcript_reset', sessionId).length, 2);
  assert.equal(cursor(sessionId).observed_byte, statSync(transcript).size);
});

test('criterion 7: a legacy session is seeded at the trailing chunk-sized span; a new session starts at 0', async () => {
  const turns = Array.from({ length: 8 }, (_, i) => line(i % 2 ? 'assistant' : 'user', filler(`LEGACY-${i}`, 4990)));
  const { sessionId } = await newSession(turns.join(''));
  db.prepare('UPDATE session_context SET observed_byte = NULL WHERE session_id = ?').run(sessionId);
  const model = recorder();
  await drain(sessionId, { callModel: model.callModel });
  assert.equal(model.prompts.length, 1);
  assert.ok(model.prompts[0].includes('LEGACY-7') && model.prompts[0].includes('LEGACY-5'));
  assert.equal(model.prompts[0].includes('LEGACY-0 '), false, 'older text counts as already extracted');
  assert.ok(model.prompts[0].includes('CONTEXT (already processed'), 'the text before the seed is the context');
  // review nit: the seed's cursor move is audited like every other move.
  const [seeded] = audits('summarize_pending_seeded', sessionId);
  assert.equal(seeded.from_byte, 0);
  assert.equal(seeded.to_byte, audits('summarize_pending_applied', sessionId)[0].from_byte);
  const fresh = await newSession(line('user', filler('FRESH', 400)));
  await drain(fresh.sessionId, { callModel: recorder().callModel });
  assert.equal(audits('summarize_pending_applied', fresh.sessionId)[0].from_byte, 0);
});

test('criterion 8: a 50-character preference waits for more text, then is extracted once the session is quiet', async () => {
  const preference = 'Always use pnpm in this repository, never npm.';
  const { sessionId } = await newSession(line('user', preference));
  const model = recorder(() => memory('This repository uses pnpm, never npm.'));
  const lastHook = Number(db.prepare('SELECT updated_at FROM session_context WHERE session_id = ?').get(sessionId).updated_at);
  const task = await runQueued(sessionId, { callModel: model.callModel, now: () => lastHook + 1000 });
  assert.equal(task.error_excerpt, 'skipped: deferred:short_chunk');
  assert.equal(task.outcome, 'deferred');
  assert.equal(queued(sessionId).scheduled_for, lastHook + 600_000);
  assert.equal(model.prompts.length, 0);
  await runQueued(sessionId, { callModel: model.callModel, now: () => lastHook + 600_001 });
  assert.equal(model.prompts.length, 1);
  assert.ok(model.prompts[0].includes(preference));
  assert.equal(describeExtractionHealth(db).skipped_24h >= 0, true);
});

test('criterion 9: the next chunk\'s context is the stored tail, filtered like the text it came from', async () => {
  const first = line('user', `${filler('CTX-ONE', 400)} <private>SECRET-TOKEN</private>`)
    + line('user', '<system-reminder>HOOK-CONTEXT</system-reminder>visible request text that is long enough to keep.');
  const { sessionId, transcript } = await newSession(first);
  const model = recorder();
  await drain(sessionId, { callModel: model.callModel });
  // mutation: rebuild the context by reading the file back -> the stored sentinel is not in the prompt, red
  db.prepare("UPDATE session_context SET observed_tail = observed_tail || ' STORED-TAIL-SENTINEL' WHERE session_id = ?").run(sessionId);
  appendFileSync(transcript, line('assistant', filler('CTX-TWO', 400)));
  await stop(sessionId, transcript);
  await drain(sessionId, { callModel: model.callModel });
  const second = model.prompts[1];
  assert.ok(second.includes('CONTEXT (already processed; do not extract from it):'));
  assert.ok(second.includes('STORED-TAIL-SENTINEL'));
  for (const prompt of model.prompts) {
    assert.equal(prompt.includes('SECRET-TOKEN'), false);
    assert.equal(prompt.includes('HOOK-CONTEXT'), false);
  }
  const [, applied] = audits('summarize_pending_applied', sessionId);
  assert.ok(applied.context_chars > 0);
});

test('criterion 10: a backlog\'s second chunk can replace what its first chunk inserted (processing-time chronology)', async () => {
  const old = '2020-01-01T00:00:00.000Z';
  const text = line('user', filler('CHRONO-A', 15000), old) + line('user', filler('CHRONO-B', 15000), old);
  const { sessionId } = await newSession(text);
  const base = 'The release script verifies the signed tag before it publishes any artifact';
  let firstId = null;
  const model = recorder((prompt, n) => {
    if (n === 1) return memory(base);
    firstId = Number(db.prepare('SELECT id FROM memories WHERE content = ?').get(base).id);
    return { synthesized: [{ content: `${base}, and refuses an unsigned one.`, type: 'rule', scope: 'project', tags: ['cursor'], learned: 'x', replaces: firstId, kind: 'refine' }] };
  });
  await drain(sessionId, { callModel: model.callModel });
  const shadow = db.prepare(
    `SELECT details FROM audit_log WHERE action = 'converge_shadow' AND json_extract(details, '$.session_id') = ? AND json_extract(details, '$.op') = 'replace'`
  ).get(sessionId);
  assert.ok(shadow, 'the second chunk proposed a replace');
  // mutation: compare a session-own target by content time -> 2020 is before the insert, gate 'chronology', red
  assert.equal(JSON.parse(shadow.details).gate, 'pass');
});

test('criteria 11-12: with no model the chunk is a stub and the cursor moves; the applied audit stores no excerpt', async () => {
  const stubbed = await newSession(line('user', filler('STUB', 400)));
  await drain(stubbed.sessionId, { callModel: null });
  const [stub] = audits('summarize_pending_stub', stubbed.sessionId);
  assert.match(stub.transcript_excerpt, /STUB/);
  assert.equal(cursor(stubbed.sessionId).observed_byte, stub.to_byte);
  const applied = await newSession(line('user', filler('APPLIED', 400)));
  await drain(applied.sessionId, { callModel: recorder().callModel });
  const [details] = audits('summarize_pending_applied', applied.sessionId);
  assert.equal(Object.hasOwn(details, 'transcript_excerpt'), false);
  for (const key of ['from_byte', 'to_byte', 'chars', 'context_chars', 'excerpt_sha256', 'oversized_lines', 'inserted_count', 'skipped_count']) {
    assert.ok(Object.hasOwn(details, key), key);
  }
});

test('a missing transcript ends its range as a recorded gap instead of waiting forever (R3.3)', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('GONE', 400)));
  rmSync(transcript);
  const task = await runQueued(sessionId, { callModel: recorder().callModel });
  assert.equal(task.error_excerpt, 'skipped: missing_file');
  const [gap] = audits('observation_gap', sessionId);
  assert.equal(gap.reason, 'missing_file');
  assert.equal(cursor(sessionId).observed_byte, cursor(sessionId).target_byte);
});

test('review SF1: a short turn followed by one that does not fit is extracted now, not deferred (R2.4/R3.3)', async () => {
  const { sessionId } = await newSession(line('user', 'Use pnpm.') + line('assistant', filler('BIG-REPLY', 15995)) + line('user', filler('AFTER', 400)));
  const model = recorder();
  const lastHook = Number(db.prepare('SELECT updated_at FROM session_context WHERE session_id = ?').get(sessionId).updated_at);
  const task = await runQueued(sessionId, { callModel: model.callModel, now: () => lastHook + 1000 });
  // mutation: stop before the next turn without marking the chunk full -> deferred:short_chunk, no call, red
  assert.equal(task.status, 'success');
  assert.equal(model.prompts.length, 1);
  assert.ok(model.prompts[0].includes('Use pnpm.') && !model.prompts[0].includes('BIG-REPLY'));
  assert.ok(queued(sessionId), 'the rest is queued');
});

test('review SF4: a fault before the chunk (an unreadable file) is counted too; the third ends the range as a gap', async () => {
  const { sessionId, transcript } = await newSession(line('user', filler('LOCKED', 400)));
  chmodSync(transcript, 0o000);
  try {
    const t0 = Date.now();
    let task = await runQueued(sessionId, { callModel: recorder().callModel, now: () => t0 });
    // mutation: let a pre-chunk error escape to the loop -> 'failed', nothing counted, red
    assert.match(task.error_excerpt, /^skipped: chunk_retry: .*EACCES/);
    assert.equal(cursor(sessionId).observed_failures, 1);
    await runQueued(sessionId, { callModel: recorder().callModel, now: () => t0 });
    task = await runQueued(sessionId, { callModel: recorder().callModel, now: () => t0 });
    assert.match(task.error_excerpt, /^skipped: chunk_failed: /);
    const [gap] = audits('observation_gap', sessionId);
    assert.equal(gap.reason, 'chunk_failed');
    assert.equal(cursor(sessionId).observed_byte, cursor(sessionId).target_byte);
    assert.equal(queued(sessionId), undefined, 'no endless retry');
  } finally {
    chmodSync(transcript, 0o600);
  }
});

test('review nit: a busy database is not the chunk\'s failure; it goes back to the loop uncounted', async () => {
  const { sessionId } = await newSession(line('user', filler('BUSY', 400)));
  const busy = async () => { throw Object.assign(new Error('database is locked'), { ccmemInsertFailure: true, errcode: 5, code: 'ERR_SQLITE_ERROR' }); };
  const task = await runQueued(sessionId, { callModel: recorder(() => memory('Busy stores retry later.')).callModel, insert: busy });
  assert.equal(task.status, 'failed');
  assert.equal(cursor(sessionId).observed_failures, 0);
  assert.ok(queued(sessionId), 'the loop queued the retry');
});
