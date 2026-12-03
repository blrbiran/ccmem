import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #570 / #576 follow-up: recall-report's headline was "injected but never referenced", which counts verbatim quotes only
// and so read as "almost nothing injected is used". The extraction model now judges which injected memories a session
// used (memory_feedback rows judged_by_extraction / used_by_extraction); the headline leads with that, says when there
// are too few judgments to read it, and --by-agent carries judged and used per agent. Own temp store.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-recall-used-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdRecallReport, formatRecallReport, MIN_JUDGED_MEMORIES, MIN_JUDGED_SESSIONS } = await import('../../scripts/lib/admin/recall-report.mjs');

const DAY = 86400000;
const now = Date.now();
let idx = 0;
function inject(db, session, ids, agent) {
  idx += 1;
  db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent) VALUES (?, ?, 'user_prompt_submit', ?, ?, ?)`)
    .run(session, idx, JSON.stringify(ids), now - DAY, agent);
}
function extraction(db, session, outcome, ids, agent) {
  db.prepare(`INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, outcome_locked, evidence, agent, recorded_at)
              VALUES (?, 'summarize_pending', ?, ?, 1, 'extraction', ?, ?)`).run(session, JSON.stringify(ids), outcome, agent, now - DAY);
}

const db = openDb();
test.after(() => db.close());

test('too few judgments: the headline says so instead of a ratio, and still gives the verbatim count (#570)', () => {
  inject(db, 'thin', [1, 2, 3], 'claude-code');
  extraction(db, 'thin', 'judged_by_extraction', [1, 2, 3], 'claude-code');
  extraction(db, 'thin', 'used_by_extraction', [2], 'claude-code');
  const report = cmdRecallReport(db, { days: 14, now });
  assert.deepEqual(report.injected_never_used, { judged: 3, unused: 2, enough_data: false });
  const text = formatRecallReport(report);
  // mutation: drop the enough_data check -> "2 of 3 judged" printed as if it meant something, red
  assert.match(text, /^injected but never used: too little extraction data to say \(3 judged memories in 1 sessions; needs 30 in 5\); never referenced verbatim \(a lower bound\): 3 of 3$/m);
});

test('enough judgments: the headline is the extraction-judged count; --by-agent carries judged and used (#570, #576)', () => {
  // MIN_JUDGED_SESSIONS sessions judging MIN_JUDGED_MEMORIES + 3 memories between them; ids 100.. are used in one session.
  const ids = Array.from({ length: MIN_JUDGED_MEMORIES + 3 }, (_, i) => 100 + i);
  for (let s = 0; s < MIN_JUDGED_SESSIONS; s += 1) {
    const mine = ids.filter((_, i) => i % MIN_JUDGED_SESSIONS === s);
    inject(db, `ok-${s}`, mine, 'pi');
    extraction(db, `ok-${s}`, 'judged_by_extraction', mine, 'pi');
  }
  extraction(db, 'ok-0', 'used_by_extraction', [100, 105], 'pi');
  const report = cmdRecallReport(db, { days: 14, now, byAgent: true });
  // 33 + the thin test's 3 judged; used: 100, 105 and the thin test's 2.
  // mutation: count unused as judged_count === 0 instead of used_count === 0 -> unused 0, red
  assert.deepEqual(report.injected_never_used, { judged: ids.length + 3, unused: ids.length + 3 - 3, enough_data: true });
  assert.match(formatRecallReport(report), /^injected but never used \(extraction-judged\): 33 of 36 judged memories; never referenced verbatim \(a lower bound\): 36 of 36$/m);
  const pi = report.by_agent.find((row) => row.agent === 'pi');
  // mutation: drop the by-agent extraction query -> judged 0 / used 0, red
  assert.equal(pi.judged, ids.length);
  assert.equal(pi.used, 2);
  assert.equal(report.by_agent.find((row) => row.agent === 'claude-code').used, 1);
  assert.match(formatRecallReport(report), /\n\s+pi\s+5\s+33\s+5\s+33\s+0\s+0\s+0\s+33\s+2\n/);
});
