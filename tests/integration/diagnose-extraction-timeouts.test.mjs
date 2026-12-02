import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tester #496 criterion 7: extraction that times out loses a session's memories, and `admin diagnose` -- the first thing
// a person runs when memory looks thin -- did not say so. It now states one line with the number of summarize_pending
// tasks that ended failed on a timeout in the last 24 h (a task that timed out and then succeeded on retry did finish,
// and is not counted), and says nothing when there were none.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const NODE = process.execPath;
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-diagnose-timeouts-'));
const dataRoot = path.join(base, 'data');
const home = path.join(base, 'home');
for (const dir of [dataRoot, home]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
const env = {
  ...process.env,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot,
  CCMEM_LAUNCHAGENT_DIR: path.join(base, 'launch-agents'),
  CODEX_HOME: path.join(base, 'codex'),
  CCMEM_PI_AGENT_DIR: path.join(base, 'pi'),
  CCMEM_OMP_AGENT_DIR: path.join(base, 'omp'),
  HOME: home
};
for (const name of ['CCMEM_CONFIG_PATH', 'CCMEM_INTERNAL', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR']) delete env[name];
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(base, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');

const HOUR = 3600000;
function task(db, { status, error = null, ago = HOUR, type = 'summarize_pending', seq }) {
  const at = Date.now() - ago;
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, error_excerpt)
     VALUES (?, ?, ?, ?, ?, ?, ?, 3, ?)`
  ).run(type, JSON.stringify({ session_id: 's', last_message_seq: seq }), at, at, at, at, status, error);
}

const diagnose = () => spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'diagnose'], { cwd: base, env, encoding: 'utf8' });
const LINE = /summarize_pending tasks did not finish because of timeouts in the last 24 h/;

test('#496 criterion 7: diagnose says nothing about timeouts when no extraction timed out', () => {
  const db = openDb();
  task(db, { status: 'success', seq: 1 });
  task(db, { status: 'failed', error: 'spawn claude ENOENT', seq: 2 });
  db.close();
  const result = diagnose();
  assert.equal(result.stderr.includes('Error'), false, result.stderr);
  assert.doesNotMatch(result.stdout, LINE);
});

test('#496 criterion 7: diagnose states how many extractions failed on a timeout in the last 24 h', () => {
  const db = openDb();
  task(db, { status: 'failed', error: 'claude -p timeout after 120000ms', seq: 3 });
  task(db, { status: 'failed', error: 'codex timeout after 180000ms', seq: 4 });
  task(db, { status: 'failed', error: 'claude -p timeout after 120000ms', ago: 30 * HOUR, seq: 5 }); // outside 24 h
  task(db, { status: 'failed', error: 'claude -p timeout after 120000ms', type: 'contradiction_audit', seq: 6 }); // not extraction
  db.close();
  const result = diagnose();
  // mutation: drop the line -> red; count every failed task (or every type, or no 24 h bound) -> "3"/"4", red
  assert.match(result.stdout, /^ccmem: 2 summarize_pending tasks did not finish because of timeouts in the last 24 h$/m, result.stdout);
});
