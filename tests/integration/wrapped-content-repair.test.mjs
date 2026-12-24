// The one-time repair of memories stored as the JSON {"content":"..."}: the backup-failure path first (nothing may change),
// then one daily maintenance run applies it through its real wiring, and a later run must not repeat it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.env.CCMEM_TEST_MODE = '1';
const DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-unwrap-'));
process.env.CCMEM_DATA_ROOT = DATA_ROOT;
delete process.env.CCMEM_CONFIG_PATH;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runWrappedContentRepairOnce } = await import('../../scripts/lib/repair-wrapped-content.mjs');
const { runDailyMaintenance } = await import('../../scripts/daemon/tasks/daily-maintenance.mjs');

const db = openDb();
const lockedDir = path.join(DATA_ROOT, 'locked');
test.after(() => {
  db.close();
  try { chmodSync(lockedDir, 0o700); } catch {}
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

const WORDS = 'Keep "quoted" words\nand lines, 中文 too';
// [label, stored, after]; `after` null means the row must not change.
const ROWS = [
  ['wrapped', JSON.stringify({ content: WORDS }), WORDS],
  ['wrapped with space around it', ` ${JSON.stringify({ content: ' inner ' })}\n`, 'inner'],
  ['plain text', 'Use {"content":"x"} as the body', null],
  ['another key beside it: may be meant', JSON.stringify({ content: 'x', port: 1 }), null],
  ['another key only', JSON.stringify({ memory: 'x' }), null],
  ['content is not text', JSON.stringify({ content: { a: 1 } }), null],
  ['empty inside', JSON.stringify({ content: ' ' }), null],
  ['cut JSON', '{"content":"x', null],
  ['a JSON array', '[1]', null],
  ['a JSON number', '42', null]
];
const now = Date.now();
const insert = db.prepare(`INSERT INTO memories (scope, type, content, source, status, decay_status, created_at, updated_at, last_touched_at, embedding, embedding_sig)
  VALUES ('global', 'fact', ?, 'auto_inferred', 'active', 'active', ?, ?, ?, x'00', 'sig')`);
const ids = ROWS.map(([, stored]) => Number(insert.run(stored, now, now, now).lastInsertRowid));
const rows = (store = db) => store.prepare('SELECT id, content, embedding_sig, status FROM memories ORDER BY id').all().map((row) => ({ ...row }));
const before = rows();
const audits = (action) => db.prepare('SELECT details FROM audit_log WHERE action = ?').all(action).map((row) => JSON.parse(row.details));

test('a failed backup changes nothing and leaves the repair for the next run', () => {
  mkdirSync(lockedDir);
  const lockedDb = path.join(lockedDir, 'global.db');
  writeFileSync(lockedDb, '');
  chmodSync(lockedDir, 0o500);
  const result = runWrappedContentRepairOnce(db, { dbPath: lockedDb });
  // mutation: go on without a backup -> the rows change, red
  assert.deepEqual([result, rows()], [{ ran: false, skipped: 'backup_failed' }, before]);
  assert.equal(audits('repair_wrapped_content_error').length, 1);
});

test('daily maintenance takes the text out once, behind a backup, and leaves every other row alone', async () => {
  const run = (label) => runDailyMaintenance(db, { payload: JSON.stringify({ lease_key: `unwrap-${label}` }) });
  // mutation: drop the call from daily maintenance -> nothing changes, red
  await run('one');
  const after = rows();
  // mutation: drop any condition of WRAPPED -> its labelled row changes, red
  ROWS.forEach(([label, , text], i) => {
    assert.deepEqual(after[i], text === null ? before[i] : { ...before[i], content: text, embedding_sig: null }, label);
  });
  const [{ backup, ...audit }] = audits('memory_content_unwrapped');
  assert.deepEqual(audit, { count: 2, ids: ids.slice(0, 2) });
  const image = new DatabaseSync(backup, { readOnly: true });
  try { assert.deepEqual(rows(image), before, 'the backup holds the wrapped text'); } finally { image.close(); }

  const found = (word) => db.prepare('SELECT rowid AS id FROM memories_fts WHERE memories_fts MATCH ?').all(word).map((row) => row.id);
  assert.deepEqual([found('content').includes(ids[0]), found('quoted').includes(ids[0])], [false, true], 'the search index follows the text');

  // A person may save such JSON on purpose later. mutation: ignore the marker -> it is unwrapped too, red
  const later = Number(insert.run(JSON.stringify({ content: 'saved later' }), now, now, now).lastInsertRowid);
  await run('two');
  assert.equal(db.prepare('SELECT content FROM memories WHERE id = ?').get(later).content, '{"content":"saved later"}');
});
