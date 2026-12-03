import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #576: ccmem injects into Claude Code, Codex, OMP and pi; "is it any use, and to whom?" needs the recall report split
// by the agent that received the injection (recent_injections.agent; NULL = rows from before attribution). Own store:
// the per-memory fixture in recall-report.test.mjs carries no agent.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-recall-agent-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdRecallReport, formatRecallReport } = await import('../../scripts/lib/admin/recall-report.mjs');

const DAY = 86400000;
const now = Date.now();
let idx = 0;
function inject(db, session, ids, agent, ago = DAY) {
  idx += 1;
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
     VALUES (?, ?, 'user_prompt_submit', ?, ?, ?)`
  ).run(session, idx, JSON.stringify(ids), now - ago, agent);
}
function feedback(db, session, ids, outcome, agent) {
  db.prepare(
    `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, recorded_at, agent)
     VALUES (?, 'user_prompt_submit', ?, ?, ?, ?)`
  ).run(session, JSON.stringify(ids), outcome, now - DAY, agent);
}

const db = openDb();
inject(db, 'c1', [1, 2], 'claude-code');
inject(db, 'c1', [2], 'claude-code');
inject(db, 'c2', [3], 'claude-code');
inject(db, 'x1', [1, 4, 5], 'codex');
inject(db, 'old', [9], null);
inject(db, 'gone', [7], 'omp', 40 * DAY); // outside the window
feedback(db, 'c1', [1, 2], 'helpful_implicit', 'claude-code');
feedback(db, 'c2', [3], 'unknown', 'claude-code');
feedback(db, 'x1', [1, 4, 5], 'unknown', 'codex');

test('#576 --by-agent splits injections, sessions, distinct memories and feedback by the receiving agent', () => {
  const report = cmdRecallReport(db, { days: 14, byAgent: true, now });
  // mutation: group by session instead of agent / drop the window bound -> red
  assert.deepEqual(report.by_agent, [
    { agent: 'claude-code', injection_rows: 3, slots: 4, sessions: 2, distinct_memories: 3, feedback_rows: 2, helpful: 1, unknown: 1, judged: 0, used: 0 },
    { agent: 'codex', injection_rows: 1, slots: 3, sessions: 1, distinct_memories: 3, feedback_rows: 1, helpful: 0, unknown: 1, judged: 0, used: 0 },
    { agent: 'unattributed', injection_rows: 1, slots: 1, sessions: 1, distinct_memories: 1, feedback_rows: 0, helpful: 0, unknown: 0, judged: 0, used: 0 }
  ]);
  assert.match(formatRecallReport(report), /by agent:\n.*\n\s+claude-code\s+3\s+4\s+2\s+3\s+2\s+1\s+1\s+0\s+0\n/);
  assert.equal(cmdRecallReport(db, { days: 14, now }).by_agent, undefined, 'only when asked');
});

test('#576 the CLI accepts --by-agent and prints the split', () => {
  const result = spawnSync(process.execPath, [CLI, 'admin', 'recall-report', '--by-agent', '--json'], {
    cwd: dataRoot, env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot }, encoding: 'utf8'
  });
  // mutation: leave --by-agent out of the known flags -> "unknown argument", exit 64, red
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).by_agent.map((row) => row.agent), ['claude-code', 'codex', 'unattributed']);
});
