import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Fact supersession R1.8 / R1.9 #17: whether the auto-resolver may leave shadow is decided by code over an
// independent judge's labels. A wrongly retired rule drops out of every session, so one `lost` fact fails the
// verdict outright and the sample must be large enough to mean something.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-verdict-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { supersessionVerdict, VerdictInputError } = await import('../../scripts/analysis/supersession-verdict.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');
const { writeAuditMany } = await import('../../scripts/lib/audit.mjs');

const SCRIPT = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'scripts/analysis/supersession-verdict.mjs');
const ids = Array.from({ length: 45 }, (_v, i) => 1000 + i);
const labels = (spec) => spec.flatMap(([label, n]) => Array.from({ length: n }, () => label))
  .map((label, i) => ({ alert_id: ids[i], label }));

test('#17 the verdict needs 40 labels, no lost fact, and 95% correct', () => {
  // mutation: change MIN_LABELS / MIN_PRECISION / the lost rule -> one of these flips
  assert.equal(supersessionVerdict(labels([['correct', 39]]), ids).qualifies, false);
  assert.equal(supersessionVerdict(labels([['correct', 40]]), ids).qualifies, true);
  assert.equal(supersessionVerdict(labels([['correct', 39], ['lost', 1]]), ids).qualifies, false);
  assert.equal(supersessionVerdict(labels([['correct', 38], ['wrong', 2]]), ids).qualifies, true);
  assert.equal(supersessionVerdict(labels([['correct', 37], ['wrong', 3]]), ids).qualifies, false);
  assert.throws(() => supersessionVerdict([{ alert_id: 7, label: 'correct' }], ids), VerdictInputError);
  assert.throws(() => supersessionVerdict([{ alert_id: ids[0], label: 'fine' }], ids), VerdictInputError);
  assert.throws(() => supersessionVerdict([{ alert_id: ids[0], label: 'correct' }, { alert_id: ids[0], label: 'correct' }], ids), VerdictInputError);
});

test('#17 the command reads shadow decisions from a db read-only and exits 0 / 1 / 2', () => {
  const db = openDb();
  for (const id of ids) {
    writeAuditMany(db, 'contradiction_auto_resolve_shadow', [], { alert_id: id, replaced_id: 1, replacement_id: 2, direction: 'a_replaces_b' });
  }
  db.close();
  const dbPath = path.join(dataRoot, 'global.db');
  const run = (...args) => spawnSync(process.execPath, ['--experimental-sqlite', SCRIPT, '--db', dbPath, ...args], { encoding: 'utf8' });
  const dump = run('--dump');
  assert.equal(dump.status, 0, dump.stderr);
  assert.equal(dump.stdout.trim().split('\n').length, ids.length);
  const write = (name, rows) => {
    const file = path.join(dataRoot, name);
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
    return file;
  };
  assert.equal(run('--labels', write('pass.jsonl', labels([['correct', 40]]))).status, 0);
  assert.equal(run('--labels', write('fail.jsonl', labels([['correct', 39], ['lost', 1]]))).status, 1);
  assert.equal(run('--labels', write('bad.jsonl', [{ alert_id: 1, label: 'correct' }])).status, 2);
});
