import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-savetmp-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdSave } = await import('../../scripts/lib/cmd/save.mjs');

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

test('cmdSave writes NULL temporal_type even when the column carries a legacy DEFAULT', async (t) => {
  const db = openDb();
  t.after(() => db.close());

  // #684: rebuild the column with supported DDL on the empty fixture only. The
  // legacy DEFAULT matters: on shipped DDL, omitting the column also stores NULL.
  db.exec(`
    ALTER TABLE memories DROP COLUMN temporal_type;
    ALTER TABLE memories ADD COLUMN temporal_type TEXT DEFAULT 'temporary';
  `);

  // Control: a writer that does NOT name the column gets 'temporary' on this
  // schema. That is the field bug — a memory silently tagged temporary becomes
  // eligible for fast expiry it was never meant to be subject to — and it is
  // what makes the assertion below meaningful rather than vacuous.
  db.exec(
    `INSERT INTO memories (scope, type, content, source, created_at, updated_at, last_touched_at)
     VALUES ('global', 'fact', 'control row written without naming temporal_type', 'auto_inferred', 1, 1, 1)`
  );
  assert.equal(
    db.prepare(`SELECT temporal_type FROM memories ORDER BY id DESC LIMIT 1`).get().temporal_type,
    'temporary',
    'fixture sanity: on this schema, omitting the column lets the DEFAULT win'
  );

  await cmdSave(db, { cwd: process.cwd(), content: 'this project standardises on pnpm for dependency management' });

  const row = db.prepare(
    `SELECT temporal_type, summary_meta FROM memories ORDER BY id DESC LIMIT 1`
  ).get();
  assert.equal(row.temporal_type, null,
    'NULL means untagged; only synthesis may tag. save.mjs must name the column explicitly to defeat the DEFAULT');
  assert.equal(row.summary_meta, null,
    'same reasoning: an unnamed column is at the mercy of whatever DEFAULT the live schema grew');
});
