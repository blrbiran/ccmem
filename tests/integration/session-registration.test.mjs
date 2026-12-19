import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Transcript cursor Rev7 (+ review): every hook registers the session's transcript, so the lost-Stop sweep finds a
// session none of whose Stops ran. Driven through the real hook entry (scripts/hook.mjs), each mode on its own temp data
// root; nothing here touches a real ~/.claude/ccmem.
process.env.CCMEM_TEST_MODE = '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(ROOT, 'scripts/hook.mjs');
const HOUR = 3_600_000;
const roots = [];
test.after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const { sweepLostStops } = await import('../../scripts/daemon/tasks/summarize-queue.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');

const MODES = {
  legacy: { embedding: { enabled: false }, hook_service: { enabled: false } },
  replace: { embedding: { enabled: false }, hook_service: { enabled: false }, retrieval: { applicable: { enabled: true, mode: 'replace' } } }
};

async function world(mode) {
  const dataRoot = mkdtempSync(path.join(tmpdir(), `ccmem-registration-${mode}-`));
  roots.push(dataRoot);
  writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify(MODES[mode]));
  const env = { ...process.env, CCMEM_DATA_ROOT: dataRoot, CCMEM_CONFIG_PATH: path.join(dataRoot, 'config.json') };
  delete env.CCMEM_INTERNAL;
  // Create and migrate the store once, as an installed ccmem has it.
  process.env.CCMEM_DATA_ROOT = dataRoot;
  process.env.CCMEM_CONFIG_PATH = path.join(dataRoot, 'config.json');
  openDb().close();
  const db = new DatabaseSync(path.join(dataRoot, 'global.db'));
  let n = 0;
  return {
    dataRoot, db,
    sid: () => `reg-${mode}-${++n}`,
    hook(event, input) {
      const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', HOOK, event],
        { cwd: dataRoot, env, encoding: 'utf8', input: JSON.stringify({ cwd: dataRoot, ...input }) });
      assert.equal(result.status, 0, result.stderr);
      return result;
    },
    transcript(sessionId, text = 'remember: the build uses pnpm') {
      const file = path.join(dataRoot, `${sessionId}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
        + `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'noted' }] } })}\n`);
      const old = (Date.now() - 2 * HOUR) / 1000;
      utimesSync(file, old, old);
      return file;
    },
    row: (sessionId) => db.prepare('SELECT * FROM session_context WHERE session_id = ?').get(sessionId),
    queued: (sessionId) => db.prepare(
      `SELECT id FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.session_id') = ?`
    ).all(sessionId).length
  };
}

const worlds = { legacy: await world('legacy'), replace: await world('replace') };
test.after(() => { for (const w of Object.values(worlds)) w.db.close(); });
const later = Date.now() + 2 * HOUR;

// C1 (review SF3: both hooks x both recall paths). Mutations: drop the path from registerSession, or drop any one of the
// four registration sites -> that case has no path, is never swept -> red.
for (const mode of ['legacy', 'replace']) {
  for (const event of ['session-start', 'prompt-submit']) {
    test(`C1 ${event} (${mode}) registers the transcript, and a session with no Stop is swept and queued from byte 0`, () => {
      const w = worlds[mode];
      const s = w.sid();
      const file = w.transcript(s);
      w.hook(event, { session_id: s, transcript_path: file, ...(event === 'prompt-submit' ? { prompt: 'what build tool do we use?' } : {}) });
      const row = w.row(s);
      assert.equal(row.transcript_path, file);
      assert.equal(row.transcript_agent, 'claude-code');
      assert.equal(row.target_byte, null);
      assert.equal(row.observed_byte, 0);
      sweepLostStops(w.db, { now: later });
      assert.ok(w.row(s).target_byte > 0);
      assert.equal(w.queued(s), 1);
      assert.equal(w.row(s).observed_byte, 0, 'the task reads from the start');
    });
  }
}

// C2 + C5. Mutation: write excluded.transcript_path unconditionally in registerSession -> the path is cleared -> red.
test('C2/C5 a later hook without a path keeps the path and parser, and never moves the cursor', () => {
  const w = worlds.legacy;
  const s = w.sid();
  const file = w.transcript(s);
  w.hook('prompt-submit', { session_id: s, transcript_path: file, prompt: 'first' });
  w.db.prepare('UPDATE session_context SET target_byte = 77, observed_byte = 33, observed_fp = ?, observed_tail = ? WHERE session_id = ?')
    .run('fp', 'tail', s);
  w.hook('prompt-submit', { session_id: s, prompt: 'second, no path' });
  w.hook('session-start', { session_id: s });
  const row = w.row(s);
  assert.deepEqual([row.transcript_path, row.transcript_agent], [file, 'claude-code']);
  assert.deepEqual([row.target_byte, row.observed_byte, row.observed_fp, row.observed_tail], [77, 33, 'fp', 'tail']);
});

// C6 (review SF1). Mutation: Stop writes excluded.transcript_path unconditionally -> red.
test('C6 a Stop without a path keeps the registered path', () => {
  const w = worlds.legacy;
  const s = w.sid();
  const file = w.transcript(s);
  w.hook('prompt-submit', { session_id: s, transcript_path: file, prompt: 'hello' });
  w.hook('stop', { session_id: s });
  assert.equal(w.row(s).transcript_path, file);
});

// C4 (review N3). Mutation: reinstate the sweep's legacy exclusion -> not queued -> red.
test('C4 a legacy row (no cursor yet) with a registered path is swept; its task seeds it as for a first Stop', () => {
  const w = worlds.legacy;
  const s = w.sid();
  const file = w.transcript(s);
  w.db.prepare(`INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at,
    agent, observed_byte) VALUES (?, 'p', 0, 4, 0, 4, ?, 'claude-code', NULL)`).run(s, Date.now() - 3 * HOUR);
  w.hook('prompt-submit', { session_id: s, transcript_path: file, prompt: 'resumed' });
  assert.equal(w.row(s).observed_byte, null, 'registration does not touch the cursor');
  sweepLostStops(w.db, { now: later });
  assert.equal(w.queued(s), 1);
});

// C3 (review N2): a Stop whose write hits a held lock is swallowed by withHookSafety (exit 0, nothing written); the
// sweep then recovers the turn.
test('C3 a Stop lost to a held write lock is recovered by the sweep', () => {
  const w = worlds.legacy;
  const s = w.sid();
  const file = w.transcript(s);
  w.hook('prompt-submit', { session_id: s, transcript_path: file, prompt: 'hello' });
  const holder = new DatabaseSync(path.join(w.dataRoot, 'global.db'));
  holder.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  try {
    const stop = w.hook('stop', { session_id: s, transcript_path: file });
    assert.match(stop.stderr, /stop failed|locked|busy/i);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.equal(w.row(s).target_byte, null, 'the Stop wrote nothing');
  assert.equal(w.queued(s), 0);
  sweepLostStops(w.db, { now: later });
  assert.ok(w.row(s).target_byte > 0);
  assert.equal(w.queued(s), 1);
});
