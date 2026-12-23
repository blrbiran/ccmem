import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tester #496 criterion 7: extraction that keeps timing out costs a session its memories, and `admin diagnose` -- the first
// thing a person runs when memory looks thin -- did not say so. It states one line with the number of summarize_pending
// calls their timeout killed in the last 24 h, retries included, and says nothing when there were none. The count is the
// daemon's own (the cost log), not a reading of error texts (spec 2026-12-23 R17).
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
const { daemonCostFile } = await import('../../scripts/lib/metrics.mjs');
openDb().close();

const HOUR = 3600000;
const calls = (...rows) => writeFileSync(daemonCostFile(), rows.map(({ ago = HOUR, type = 'summarize_pending', timedOut = true }) =>
  `${JSON.stringify({ ts: Date.now() - ago, task_type: type, timed_out: timedOut })}\n`).join(''));

const diagnose = () => spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'diagnose'], { cwd: base, env, encoding: 'utf8' });
const LINE = /memory extraction calls timed out in the last 24 h/;

test('#496 criterion 7: diagnose says nothing about timeouts when no extraction timed out', () => {
  calls({ timedOut: false });
  const result = diagnose();
  assert.equal(result.stderr.includes('Error'), false, result.stderr);
  assert.doesNotMatch(result.stdout, LINE);
});

test('#496 criterion 7: diagnose states how many extraction calls timed out in the last 24 h', () => {
  calls({}, {}, { ago: 30 * HOUR }, { type: 'contradiction_audit' }, { timedOut: false });
  // A task text that mentions a timeout is not a call that timed out.
  const db = openDb();
  const now = Date.now();
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
    VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'failed', 'codex timeout after 180000ms', 'failure')`).run(now, now, now, now);
  db.close();
  const result = diagnose();
  // mutation: drop the line -> red; count every call, every type or no 24 h bound, or read task texts -> not 2, red
  assert.match(result.stdout, /^ccmem: 2 memory extraction calls timed out in the last 24 h$/m, result.stdout);
});
