import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, truncateSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Transcript cursor spec R2.1/R3.1/R4.6/R5.5/I7/I8: one queued summarize_pending row per session, written only by
// ensureSummarizeQueued; the Stop hook records a target byte on session_context (never a whole-file scan) and queues
// work only when the cursor is not at that target. The daemon's retry path and its startup sweep use the same helper,
// so a retry can never collide with a Stop's row on the unique index (which would stop the daemon).
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-summarize-queue-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { ensureSummarizeQueued, sweepSummarizeBacklog } = await import('../../scripts/daemon/tasks/summarize-queue.mjs');
const { handleStop } = await import('../../scripts/handlers/stop.mjs');
const { runTask } = await import('../../scripts/daemon/loop.mjs');
const transcriptModule = await import('../../scripts/lib/transcript.mjs');
const db = openDb();
test.after(() => db.close());

let n = 0;
const sid = () => `q-${++n}`;
const queued = (sessionId) => db.prepare(
  `SELECT * FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.session_id') = ?`
).all(sessionId);
const cursorOf = (sessionId) => ({ ...db.prepare('SELECT target_byte, observed_byte, transcript_agent FROM session_context WHERE session_id = ?').get(sessionId) });
const line = (role, text) => `${JSON.stringify({ type: role, message: { role, content: text } })}\n`;

test('ensureSummarizeQueued keeps one queued row per session, payload { session_id } only', () => {
  const s = sid();
  const first = ensureSummarizeQueued(db, s, { now: 1000 });
  const second = ensureSummarizeQueued(db, s, { now: 2000 });
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.equal(second.taskId, first.taskId);
  const rows = queued(s);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].payload), { session_id: s });
  // A plain enqueue brings the row forward, never back.
  assert.equal(rows[0].scheduled_for, 1000);
});

test('the unique index rejects a second queued row inserted any other way', () => {
  const s = sid();
  ensureSummarizeQueued(db, s);
  assert.throws(() => db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, 1, 1, 'queued')`
  ).run(JSON.stringify({ session_id: s })), /UNIQUE constraint failed/);
});

test('a backoff is never shortened by a plain enqueue; a retry merges as max (R3.1)', () => {
  const s = sid();
  ensureSummarizeQueued(db, s, { now: 1000 });
  ensureSummarizeQueued(db, s, { scheduledFor: 61_000, attempts: 2, mark: 'backend_unavailable:1: gone', now: 1000 });
  let [row] = queued(s);
  assert.equal(row.scheduled_for, 61_000);
  assert.equal(row.attempts, 2);
  assert.equal(row.error_excerpt, 'backend_unavailable:1: gone');
  // mutation: drop the `tasks.error_excerpt IS NOT NULL` arm -> the Stop pulls the row to 5000, red
  ensureSummarizeQueued(db, s, { now: 5000 });
  [row] = queued(s);
  assert.equal(row.scheduled_for, 61_000);
  assert.equal(row.error_excerpt, 'backend_unavailable:1: gone');
  // A shorter backoff does not shorten a longer one either.
  ensureSummarizeQueued(db, s, { scheduledFor: 30_000, attempts: 1, mark: 'retry: ', now: 5000 });
  [row] = queued(s);
  assert.equal(row.scheduled_for, 61_000);
  assert.equal(row.attempts, 2);
  assert.equal(row.error_excerpt, 'retry: ');
});

test('an unmarked later schedule (a deferral) does not delay a row new text already queued', () => {
  const s = sid();
  ensureSummarizeQueued(db, s, { now: 1000 });
  ensureSummarizeQueued(db, s, { scheduledFor: 601_000, now: 2000 });
  assert.equal(queued(s)[0].scheduled_for, 1000);
});

test('a loop retry while a queued row exists neither throws nor duplicates (R2.1)', async () => {
  const s = sid();
  const now = Date.now();
  const running = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'queued')`
  ).run(JSON.stringify({ session_id: s }), now, now).lastInsertRowid);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(running);
  // While the task runs, a Stop queues the session's next row; then the backend turns out to be unavailable.
  const dispatch = async () => {
    ensureSummarizeQueued(db, s);
    throw Object.assign(new Error('spawn claude ENOENT'), { backendUnavailable: { backend: 'claude' } });
  };
  assert.equal(await runTask(db, task, dispatch), true);
  const rows = queued(s);
  assert.equal(rows.length, 1);
  assert.match(rows[0].error_excerpt, /^backend_unavailable:1: /);
  assert.ok(rows[0].scheduled_for >= now + 60_000, 'the retry keeps its backoff');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(running).status, 'failed');
});

test('a summarize task whose error is not retryable is still re-queued: a session never stalls (R5.2b)', async () => {
  const s = sid();
  const now = Date.now();
  const id = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts) VALUES ('summarize_pending', ?, ?, ?, 'queued', 5)`
  ).run(JSON.stringify({ session_id: s }), now, now).lastInsertRowid);
  await runTask(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(id), async () => { throw new Error('unexpected'); });
  assert.equal(queued(s).length, 1);
});

test('the startup sweep queues every session behind its target or with a target to seed from, and no caught-up one', () => {
  const insert = db.prepare(
    `INSERT INTO session_context (session_id, updated_at, transcript_path, target_byte, observed_byte) VALUES (?, 1, '/t.jsonl', ?, ?)`
  );
  const behind = sid();
  const legacy = sid();
  const legacyNoTarget = sid();
  const done = sid();
  insert.run(behind, 500, 100);
  insert.run(legacy, 500, null);
  insert.run(legacyNoTarget, null, null);
  insert.run(done, 500, 500);
  sweepSummarizeBacklog(db);
  assert.equal(queued(behind).length, 1);
  // review SF2: a legacy session the migration gave a target (e.g. from a row that was running when the daemon
  // stopped) is resumed; one without a target waits for its next Stop.
  assert.equal(queued(legacy).length, 1);
  assert.equal(queued(legacyNoTarget).length, 0);
  assert.equal(queued(done).length, 0);
});

function stopFor(sessionId, transcriptPath, extra = {}) {
  return handleStop(db, { session_id: sessionId, transcript_path: transcriptPath, cwd: dataRoot, ...extra }, extra.deps ?? {});
}

test('Stop records the target as the newest complete-line end and queues the session (I7/R4.6)', async () => {
  const s = sid();
  const file = path.join(dataRoot, `${s}.jsonl`);
  writeFileSync(file, line('user', 'hello there') + line('assistant', 'hi'));
  const complete = statSync(file).size;
  appendFileSync(file, '{"type":"user","message":{"ro');
  await stopFor(s, file);
  assert.deepEqual(cursorOf(s), { target_byte: complete, observed_byte: 0, transcript_agent: 'claude-code' });
  assert.equal(queued(s).length, 1);
  assert.deepEqual(JSON.parse(queued(s)[0].payload), { session_id: s });
});

test('Stop never moves the target back, except to follow a file that shrank (R5.5)', async () => {
  const s = sid();
  const file = path.join(dataRoot, `${s}.jsonl`);
  writeFileSync(file, line('user', 'one') + line('assistant', 'two'));
  await stopFor(s, file);
  const first = cursorOf(s).target_byte;
  // A window with no complete line (one line longer than the window) leaves the target unchanged.
  db.prepare('UPDATE session_context SET target_byte = ? WHERE session_id = ?').run(first + 10, s);
  const big = path.join(dataRoot, `${s}-big.jsonl`);
  writeFileSync(big, 'x'.repeat(3 * 1024 * 1024));
  await stopFor(s, big);
  assert.equal(cursorOf(s).target_byte, first + 10);
  // A file shorter than the target was rewritten: the target follows it down -- the task's reset signal.
  const small = path.join(dataRoot, `${s}-small.jsonl`);
  writeFileSync(small, line('user', 'new'));
  await stopFor(s, small);
  assert.equal(cursorOf(s).target_byte, statSync(small).size);
});

test('Stop queues nothing when the cursor is already at the target (criterion 3)', async () => {
  const s = sid();
  const file = path.join(dataRoot, `${s}.jsonl`);
  writeFileSync(file, line('user', 'done already'));
  await stopFor(s, file);
  const target = cursorOf(s).target_byte;
  db.prepare("DELETE FROM tasks WHERE type = 'summarize_pending' AND json_extract(payload, '$.session_id') = ?").run(s);
  db.prepare('UPDATE session_context SET observed_byte = target_byte WHERE session_id = ?').run(s);
  for (let i = 0; i < 3; i += 1) await stopFor(s, file);
  assert.equal(cursorOf(s).target_byte, target);
  // mutation: enqueue on every Stop -> three Stops with no new bytes leave a queued row, red
  assert.equal(queued(s).length, 0);
  // A legacy cursor (NULL) is queued so its first task can seed it.
  db.prepare('UPDATE session_context SET observed_byte = NULL WHERE session_id = ?').run(s);
  await stopFor(s, file);
  assert.equal(queued(s).length, 1);
});

test('Stop reads the tail window only: a 20 MB transcript costs at most 2 MiB plus one line (criterion 8)', async () => {
  const s = sid();
  const file = path.join(dataRoot, `${s}.jsonl`);
  const chunk = line('assistant', 'z'.repeat(1000));
  const fd = fs.openSync(file, 'w');
  for (let written = 0; written < 20 * 1024 * 1024; written += Buffer.byteLength(chunk)) fs.writeSync(fd, chunk);
  fs.closeSync(fd);
  let bytesRead = 0;
  const io = { ...fs, readSync: (...args) => { const got = fs.readSync(...args); bytesRead += got; return got; } };
  await stopFor(s, file, { deps: { io } });
  assert.equal(typeof transcriptModule.scanTranscript, 'undefined', 'the whole-file scan is gone');
  // mutation: read the whole file in Stop -> ~20 MB through the seam, red
  assert.ok(bytesRead <= 2 * 1024 * 1024 + Buffer.byteLength(chunk), `read ${bytesRead} bytes`);
  assert.equal(cursorOf(s).target_byte, statSync(file).size);
  truncateSync(file, 0);
});

test('review SF4: a summarize retry the loop schedules is capped at one hour', async () => {
  const s = sid();
  const now = Date.now();
  const id = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts) VALUES ('summarize_pending', ?, ?, ?, 'queued', 20)`
  ).run(JSON.stringify({ session_id: s }), now, now).lastInsertRowid);
  await runTask(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(id), async () => { throw new Error('unexpected'); });
  const [row] = queued(s);
  // mutation: drop the cap -> 2^20 minutes, red
  assert.ok(row.scheduled_for - row.enqueued_at <= 3_600_000, `${row.scheduled_for - row.enqueued_at} ms`);
});
