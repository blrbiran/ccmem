import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #570: "does .ccmem help at all?" could not be answered -- nothing joined what was injected with what was referenced.
// `ccmem admin recall-report` is that join, read-only, over the tables that already exist. Its numbers drive decisions
// about which memories to keep, so each one is pinned on a fixture whose answer is known, the `referenced` column says it
// is a lower bound (matching is verbatim; ~91% of feedback rows are `unknown`), and reading it must never write.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-recall-report-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdRecallReport } = await import('../../scripts/lib/admin/recall-report.mjs');

const DAY = 86400000;
const now = Date.now();

function mem(db, { status = 'active', decay = 'active' } = {}) {
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags)
     VALUES ('global', NULL, 'rule', 'x', 'auto_inferred', 0.5, ?, ?, 0, ?, ?, ?, '[]')`
  ).run(status, decay, now, now, now).lastInsertRowid);
}

let idx = 0;
function inject(db, session, ids, { ago = DAY, fused = null } = {}) {
  idx += 1;
  const scores = ids.map((id) => ({ id, f: fused?.[id] ?? 0.5 }));
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, scores)
     VALUES (?, ?, 'user_prompt_submit', ?, ?, ?)`
  ).run(session, idx, JSON.stringify(ids), now - ago, JSON.stringify(scores));
}

function feedback(db, session, ids, outcome, { ago = DAY } = {}) {
  db.prepare(
    `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, recorded_at)
     VALUES (?, 'user_prompt_submit', ?, ?, ?)`
  ).run(session, JSON.stringify(ids), outcome, now - ago);
}

function seed(db) {
  const a = mem(db); // injected 3x in 2 sessions, referenced once
  const b = mem(db); // injected 1x, never referenced
  const c = mem(db); // active, injectable, never injected
  const d = mem(db, { decay: 'archived' }); // not injectable: not counted as "never injected"
  const e = mem(db); // injected only outside the window
  inject(db, 's1', [a, b], { fused: { [a]: 0.4, [b]: 0.2 } });
  inject(db, 's1', [a], { fused: { [a]: 0.6 } });
  inject(db, 's2', [a], { fused: { [a]: 0.8 } });
  inject(db, 's3', [e], { ago: 40 * DAY });
  feedback(db, 's1', [a, b], 'unknown');
  feedback(db, 's1', [a], 'helpful_implicit');
  feedback(db, 's2', [a], 'unknown');
  db.prepare(
    `INSERT INTO orca_run_outcomes (project_key, run_id, outcome, abandoned, memory_ids, observed_at, recorded_at)
     VALUES ('p', 'r1', 'succeeded', 0, ?, ?, ?), ('p', 'r2', 'failed', 0, ?, ?, ?)`
  ).run(JSON.stringify([a]), now - DAY, now - DAY, JSON.stringify([a, b]), now - DAY, now - DAY);
  return { a, b, c, d, e };
}

const db = openDb();
const ids = seed(db);

test('#570 per-memory injections, sessions, slot share and the top list are what the fixture holds', () => {
  const report = cmdRecallReport(db, { days: 30, top: 1, now });
  assert.equal(report.window.days, 30);
  assert.equal(report.injection_rows, 3);
  assert.equal(report.slots, 4);
  const byId = Object.fromEntries(report.memories.map((row) => [row.id, row]));
  // mutation: count rows instead of slots -> a's share is 3/3, not 3/4
  assert.deepEqual(byId[ids.a], {
    id: ids.a, injected_count: 3, sessions: 2, slot_share: 0.75, avg_fused: 0.6,
    referenced_count: 1, judged_count: 0, used_count: 0, run_succeeded: 1, run_failed: 1
  });
  assert.deepEqual(byId[ids.b], {
    id: ids.b, injected_count: 1, sessions: 1, slot_share: 0.25, avg_fused: 0.2,
    referenced_count: 0, judged_count: 0, used_count: 0, run_succeeded: 0, run_failed: 1
  });
  // mutation: drop the window filter -> e (injected 40 days ago) is counted
  assert.equal(byId[ids.e], undefined);
  assert.deepEqual(report.memories.map((row) => row.id), [ids.a, ids.b], 'sorted by id, stable');
  assert.deepEqual(report.top.map((row) => row.id), [ids.a]);
});

test('#570 never-injected counts active injectable memories only; injected-but-never-referenced is labelled a lower-bound reading', () => {
  const report = cmdRecallReport(db, { days: 30, top: 10, now });
  // c and e are injectable and not injected in the window; d is archived.
  // mutation: drop the injectable predicate -> d is counted (3)
  assert.equal(report.never_injected, 2);
  assert.equal(report.active_injectable, 4);
  // mutation: count referenced from all feedback instead of helpful outcomes -> b counts as referenced (0)
  assert.equal(report.injected_never_referenced, 1);
  assert.deepEqual(report.feedback, { rows: 3, unknown: 2, helpful: 1, unhelpful: 0 });
  assert.match(report.notes.referenced, /lower bound/);
  // It credits agreement, not reliance; calling it a lower bound invites retiring rows on it.
  // mutation: call `used` a lower bound again -> red
  assert.doesNotMatch(report.notes.used, /lower bound/);
  assert.match(report.notes.used, /not a bound in either direction/);
});

function dump(database) {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()]));
}

test('#570 the report writes nothing: no change on its connection, and the database reads the same after the CLI ran', () => {
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  cmdRecallReport(db, { days: 30, top: 10, now });
  // mutation: record the report run in audit_log -> total_changes grows
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);

  const dbFile = path.join(dataRoot, 'global.db');
  // WAL mode: a write lands in global.db-wal first. Fold everything into the main file and empty the log, so any write
  // by the CLI shows as a changed main file or a non-empty log.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  // An empty log and a removed one hold the same thing: no write.
  const files = () => [dbFile, `${dbFile}-wal`].map((file) => {
    let bytes;
    try { bytes = readFileSync(file); } catch { return 'empty'; }
    return bytes.length ? createHash('sha256').update(bytes).digest('hex') : 'empty';
  }).join(' ');
  const env = { ...process.env, CCMEM_DATA_ROOT: dataRoot, HOME: dataRoot };
  delete env.CCMEM_CONFIG_PATH;
  const dumpBefore = dump(db);
  const hashBefore = files();
  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'recall-report', '--days', '30', '--json'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.memories.find((row) => row.id === ids.a).injected_count, 3);
  assert.equal(dump(db), dumpBefore);
  assert.equal(files(), hashBefore);
});

test('#570 #615 the CLI answers --help without running, and refuses a bad --days', () => {
  const env = { ...process.env, CCMEM_DATA_ROOT: dataRoot, HOME: dataRoot };
  delete env.CCMEM_CONFIG_PATH;
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, ...args], { env, encoding: 'utf8' });
  const help = run('admin', 'recall-report', '--json', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /admin recall-report \[--days N\] \[--top N\] \[--by-agent\] \[--json\]/);
  const bad = run('admin', 'recall-report', '--days', 'abc');
  assert.equal(bad.status, 64);
  const text = run('admin', 'recall-report', '--days', '30');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /referenced is a lower bound/);
});
