import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Transcript cursor Rev6: the text after a session's target is queued only by a Stop, so a lost last Stop (a write
// dropped on a locked database, or a turn that ended without one) would leave that tail unextracted forever. The
// daemon's sweep stands in for that Stop -- by the same target rule, never against a live one, and cheaply.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-stop-sweep-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { sweepLostStops } = await import('../../scripts/daemon/tasks/summarize-queue.mjs');
const { scheduleCronTasks, _resetStopSweepSchedule } = await import('../../scripts/daemon/loop.mjs');
const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
const { setMode } = await import('../../scripts/lib/mode.mjs');
const db = openDb();
test.after(() => db.close());

const HOUR = 3_600_000;
let n = 0;
const sid = () => `sweep-${++n}`;
const line = (role, text) => `${JSON.stringify({ type: role, message: { role, content: text } })}\n`;
const queued = (sessionId) => db.prepare(
  `SELECT * FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.session_id') = ?`
).all(sessionId);
const targetOf = (sessionId) => db.prepare('SELECT target_byte FROM session_context WHERE session_id = ?').get(sessionId).target_byte;
const swept = (sessionId) => db.prepare(
  `SELECT details FROM audit_log WHERE action = 'summarize_stop_swept' AND json_extract(details, '$.session_id') = ?`
).all(sessionId).map((row) => JSON.parse(row.details));

/**
 * A session whose last recorded Stop saw `before`, after which `after` was appended and no Stop followed.
 * `hookAgeMs` is how long ago the last hook ran; `fileAgeMs` how long ago the transcript was last written.
 */
function lostStopSession({ now, before = line('user', 'first') + line('assistant', 'ok'), after = line('user', 'remember: tabs') + line('assistant', 'noted'),
  hookAgeMs = 2 * HOUR, fileAgeMs = 2 * HOUR, observed = 'target', target = 'before' } = {}) {
  const s = sid();
  const file = path.join(dataRoot, `${s}.jsonl`);
  writeFileSync(file, before);
  const targetByte = target === 'before' ? Buffer.byteLength(before) : target;
  appendFileSync(file, after);
  const seconds = (now - fileAgeMs) / 1000;
  utimesSync(file, seconds, seconds);
  db.prepare(
    `INSERT INTO session_context (session_id, updated_at, transcript_path, transcript_agent, target_byte, observed_byte)
     VALUES (?, ?, ?, 'claude-code', ?, ?)`
  ).run(s, now - hookAgeMs, file, targetByte, observed === 'target' ? targetByte : observed);
  return { s, file };
}

test('a quiet session whose transcript grew past its target is targeted and queued once (criterion 1)', () => {
  const now = Date.now();
  const { s, file } = lostStopSession({ now, after: line('user', 'remember: tabs') + '{"type":"user","mess' });
  const completeEnd = statSync(file).size - Buffer.byteLength('{"type":"user","mess');
  const first = sweepLostStops(db, { now });
  assert.ok(first.advanced >= 1);
  // The last complete line, as Stop would record it; the half-written line is left for later.
  assert.equal(targetOf(s), completeEnd);
  assert.equal(queued(s).length, 1);
  assert.deepEqual(swept(s), [{ session_id: s, from_byte: completeEnd - Buffer.byteLength(line('user', 'remember: tabs')), to_byte: completeEnd, size: statSync(file).size }]);
  // Idempotent: nothing new, nothing done.
  sweepLostStops(db, { now });
  assert.equal(targetOf(s), completeEnd);
  assert.equal(queued(s).length, 1);
  assert.equal(swept(s).length, 1);
});

test('a live or unswept-able session is left alone (criterion 2)', () => {
  const now = Date.now();
  // mutation: drop the mtime test -> a turn still writing its transcript is swept, red
  const writing = lostStopSession({ now, fileAgeMs: 60_000 });
  // mutation: drop `updated_at <= now - quiet` -> a session that just had a hook is swept, red
  const recentHook = lostStopSession({ now, hookAgeMs: 60_000 });
  // R3.2: a legacy row with no target waits for its next Stop. mutation: drop the legacy clause -> red
  const legacy = lostStopSession({ now, observed: null, target: null });
  const outside = lostStopSession({ now, hookAgeMs: 100 * HOUR, fileAgeMs: 100 * HOUR });
  const missing = lostStopSession({ now });
  rmSync(missing.file);
  const before = {};
  for (const { s } of [writing, recentHook, legacy, outside, missing]) before[s] = targetOf(s);
  sweepLostStops(db, { now });
  for (const { s } of [writing, recentHook, legacy, outside, missing]) {
    assert.equal(targetOf(s), before[s], s);
    assert.equal(queued(s).length, 0, s);
    assert.equal(swept(s).length, 0, s);
  }
});

test('a hook between the candidate read and the update wins: the sweep never overrides a live Stop (criterion 3)', () => {
  const now = Date.now();
  const { s, file } = lostStopSession({ now });
  const stopTarget = statSync(file).size + 1000; // what a Stop that saw a longer file would have written
  const io = {
    ...fs,
    statSync: (p, ...rest) => {
      const stat = fs.statSync(p, ...rest);
      if (p === file) {
        db.prepare('UPDATE session_context SET target_byte = ?, updated_at = ? WHERE session_id = ?').run(stopTarget, now, s);
      }
      return stat;
    }
  };
  sweepLostStops(db, { now, io });
  // mutation: drop `AND updated_at = :seen` -> the stale size (< the Stop's target) reads as a rewrite and the target
  // is pulled down to the sweep's older line end, red
  assert.equal(targetOf(s), stopTarget);
  assert.equal(swept(s).length, 0);
});

test('a rewritten (shorter) file moves the target by the same rule Stop uses (criterion 5)', () => {
  const now = Date.now();
  const { s, file } = lostStopSession({ now, target: 1_000_000 });
  sweepLostStops(db, { now });
  assert.equal(targetOf(s), statSync(file).size);
  assert.equal(queued(s).length, 1);
});

test('the sweep reads the file tail only, never the file (criterion 4)', () => {
  const now = Date.now();
  const chunk = line('assistant', 'z'.repeat(1000));
  let body = '';
  while (body.length < 3 * 1024 * 1024) body += chunk;
  const partial = 'p'.repeat(100 * 1024); // a half-written last line longer than one 64 KiB step
  const { s, file } = lostStopSession({ now, before: chunk, after: body + partial });
  // Count only the reads of the file under test (other fixtures' half-written lines are re-read on every sweep).
  let watched = file;
  let watchedFd = null;
  let bytesRead = 0;
  const io = {
    ...fs,
    openSync: (p, ...rest) => { const fd = fs.openSync(p, ...rest); watchedFd = p === watched ? fd : watchedFd === fd ? null : watchedFd; return fd; },
    readSync: (fd, ...rest) => { const got = fs.readSync(fd, ...rest); if (fd === watchedFd) bytesRead += got; return got; }
  };
  sweepLostStops(db, { now, io });
  assert.equal(targetOf(s), statSync(file).size - partial.length);
  // mutation: find the line end with parseTranscriptWindow (a 2 MiB read and parse) -> red
  assert.ok(bytesRead <= partial.length + 64 * 1024, `read ${bytesRead} bytes`);

  // No newline within Stop's 2 MiB window: the target stays, as it would for Stop, after at most that window.
  const long = lostStopSession({ now, after: 'q'.repeat(3 * 1024 * 1024) });
  watched = long.file;
  watchedFd = null;
  const target = targetOf(long.s);
  bytesRead = 0;
  sweepLostStops(db, { now, io });
  assert.equal(targetOf(long.s), target);
  assert.ok(bytesRead <= 2 * 1024 * 1024, `read ${bytesRead} bytes`);
});

test('the daemon tick sweeps at most every 5 minutes, not in shadow mode, and status counts it (criterion 6)', () => {
  const now = Date.now();
  _resetStopSweepSchedule(0);
  setMode(db, 'shadow');
  const shadowed = lostStopSession({ now });
  const target = targetOf(shadowed.s);
  scheduleCronTasks(db, new Date(now));
  // mutation: sweep regardless of mode -> red
  assert.equal(targetOf(shadowed.s), target);
  setMode(db, 'active');
  _resetStopSweepSchedule(0);
  scheduleCronTasks(db, new Date(now));
  assert.equal(queued(shadowed.s).length, 1);
  assert.equal(swept(shadowed.s).length, 1);
  const audits = db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'summarize_stop_swept'`).get().n;
  assert.ok(audits >= 1);
  assert.equal(describeExtractionHealth(db, now).stop_swept_24h, audits);
  // Within the interval the tick does not sweep again; after it, it does.
  const later = lostStopSession({ now });
  scheduleCronTasks(db, new Date(now + 60_000));
  assert.equal(queued(later.s).length, 0);
  scheduleCronTasks(db, new Date(now + 5 * 60_000));
  assert.equal(queued(later.s).length, 1);
});
