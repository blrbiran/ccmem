import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tester #635 criterion 4: a daemon step that catches its own error and writes an audit row (`*_error` / `*_failed`)
// was invisible unless diagnose had a counter for that one action; only summarize_pending_insert_error had one, so
// summarize_pending_judgment_failed (and a dozen others) never surfaced. One rule now counts every such action.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-failures-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
const configPath = path.join(dataRoot, 'config.json');
writeFileSync(configPath, JSON.stringify({ embedding: { enabled: false } }));
process.env.CCMEM_CONFIG_PATH = configPath;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');

function diagnose(...args) {
  return spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', '--', 'diagnose', ...args],
    { cwd: dataRoot, env: { ...process.env }, encoding: 'utf8' });
}

test('diagnose counts every *_error and *_failed audit action of the last 24 h by class, and nothing else', () => {
  const db = openDb();
  const now = Date.now();
  const insert = db.prepare('INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, ?, NULL, ?)');
  try {
    for (let i = 0; i < 2; i += 1) {
      insert.run(now - 1000, 'summarize_pending_judgment_failed', JSON.stringify({ task_id: 1, error_class: 'Error', sqlite_code: 'ERR_SQLITE_ERROR', sqlite_errcode: 275 }));
    }
    insert.run(now - 1000, 'retention_error', JSON.stringify({ error: 'boom' }));
    insert.run(now - 1000, 'summarize_pending_insert_error', JSON.stringify({ kind: 'error', error_class: 'TypeError' }));
    insert.run(now - 1000, 'summarize_pending_insert_error', JSON.stringify({ kind: 'refused', error_class: 'Error' }));
    // Outside the window, and not failures: none of these may be counted.
    insert.run(now - 25 * 60 * 60 * 1000, 'retention_error', null);
    insert.run(now - 1000, 'llm_backend_failover', null);
    insert.run(now - 1000, 'summarize_pending_applied', null);
    // A LIKE without ESCAPE would read `_` as "any character" and match this one.
    insert.run(now - 1000, 'xerror', null);
  } finally {
    db.close();
  }

  const json = diagnose('--json');
  assert.equal(json.status, 0, json.stderr);
  const failures = JSON.parse(json.stdout).failures_24h;
  // mutation: restrict the query to one action again -> judgment and retention rows missing, red
  assert.deepEqual(failures, [
    { action: 'summarize_pending_judgment_failed', kind: 'error', error_class: 'Error', count: 2 },
    { action: 'retention_error', kind: 'error', error_class: 'unknown', count: 1 },
    { action: 'summarize_pending_insert_error', kind: 'error', error_class: 'TypeError', count: 1 },
    { action: 'summarize_pending_insert_error', kind: 'refused', error_class: 'Error', count: 1 }
  ]);

  const text = diagnose();
  assert.equal(text.status, 0, text.stderr);
  // mutation: drop the text loop -> no line, red
  assert.match(text.stdout, /^ccmem: 2 summarize_pending_judgment_failed in the last 24 h \(Error 2\); audit_log has the details$/m);
  assert.match(text.stdout, /^ccmem: 1 retention_error in the last 24 h \(unknown 1\); audit_log has the details$/m);
  // A refusal by the save gates is not a fault: it is reported on its own line, never summed with the errors.
  assert.match(text.stdout, /^ccmem: 1 summarize_pending_insert_error in the last 24 h \(TypeError 1\); audit_log has the details$/m);
  assert.match(text.stdout, /^ccmem: 1 summarize_pending_insert_error \(refused\) in the last 24 h \(Error 1\); audit_log has the details$/m);
  assert.doesNotMatch(text.stdout, /llm_backend_failover|xerror/);
});
