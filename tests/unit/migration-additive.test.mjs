import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isAdditiveMigration } from '../../scripts/lib/db.mjs';

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §2.1 / §6 T1. While a migration is pending, the hooks keep injecting
 * from the old schema only if every pending file is additive: it adds tables, columns and indexes and rewrites no
 * existing value, so a query naming none of the added objects returns the same rows on the old store as on the migrated
 * one. A file that rewrites data (021's UPDATE tasks, 024's copy-drop-rename) must keep memory off, or new code would
 * inject from rows its own migration means to change.
 *
 * Every shipped file is pinned here. A new migration that is missing from this table fails the test, so each one is
 * classified consciously by the person adding it.
 */
const MIGRATIONS = fileURLToPath(new URL('../../scripts/migrations/', import.meta.url));

// 001-014: computed once and read (2026-12-03). They can never decide anything: a store below 15 always has 015 (.cjs)
// pending, and versions 7-11 run through JS handlers in db.mjs rather than their .sql text. Pinned only so the table is
// complete. 001: INSERT INTO schema_meta; 002: UPDATE memories; 007: UPDATE audit_log; 009: INSERT INTO
// contradiction_alerts + DROP; 010: UPDATE tasks / task_runs.
const EXPECTED = {
  '001_initial.sql': false,
  '002_v02.sql': false,
  '003_v03.sql': true,
  '004_v04.sql': true,
  '005_v04_compat.sql': true,
  '006_v05.sql': true,
  '007_v06.sql': false,
  '008_v07.sql': true,
  '009_v08.sql': false,
  '010_v08_backlog.sql': false,
  '011_v09.sql': true,
  '012_v010.sql': true,
  '013_v011.sql': true,
  '014_v012.sql': true,
  '015_v012_repair.cjs': false, // arbitrary code
  '016_v013.sql': true,
  '017_v015_agents.sql': true,
  '018_v016_orca_run_outcomes.sql': true,
  '019_v017_session_transcript.sql': true,
  '020_v018_memory_provenance.sql': true,
  '021_task_reclaimed_ms.sql': false, // UPDATE tasks
  '022_reversible_synthesis_versions.sql': true,
  '023_explicit_expiry_and_attribution.sql': true,
  '024_pi_agent_attribution.sql': false, // copy, DROP, RENAME, triggers
  '025_transcript_cursor.sql': false, // UPDATE (legacy cursor, queued-row conversion), DROP INDEX
  '026_query_indexes.sql': true
};

test('every shipped migration is classified, and the classification is the pinned one (spec §6 T1)', () => {
  const files = readdirSync(MIGRATIONS).filter((file) => /\.(sql|cjs)$/.test(file)).sort();
  for (const file of files) {
    assert.ok(Object.hasOwn(EXPECTED, file), `${file} is not in the pinned table: classify it (additive or not) consciously`);
    const text = file.endsWith('.sql') ? readFileSync(path.join(MIGRATIONS, file), 'utf8') : '';
    assert.equal(isAdditiveMigration(file, text), EXPECTED[file], file);
  }
  assert.deepEqual(Object.keys(EXPECTED).sort(), files, 'the table names only files that exist');
});

const BOOKKEEPING = "UPDATE schema_meta SET version = 25, applied_at = 1;\nINSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (24, 25, 'x', 1, 'ccmem-cli');\n";

test('additive shapes pass; a comment that mentions a rewrite is only a comment (spec §6 T1)', () => {
  assert.equal(isAdditiveMigration('025_x.sql', `-- UPDATE memories SET content = ''\nALTER TABLE memories ADD COLUMN alias TEXT;\n${BOOKKEEPING}`), true);
  assert.equal(isAdditiveMigration('025_x.sql', `/* DELETE FROM memories; */\nCREATE TABLE IF NOT EXISTS aliases (id INTEGER PRIMARY KEY, term TEXT NOT NULL);\nCREATE INDEX idx_aliases_term ON aliases(term) WHERE term IS NOT NULL;\n${BOOKKEEPING}`), true);
  // A `;` inside a string literal does not end the statement.
  assert.equal(isAdditiveMigration('025_x.sql', `CREATE TABLE notes (id INTEGER PRIMARY KEY, sep TEXT DEFAULT ';');\n${BOOKKEEPING}`), true);
});

test('anything that rewrites, drops or hides behaviour is not additive (spec §6 T1)', () => {
  for (const statement of [
    "UPDATE memories SET status = 'archived' WHERE id = 1",
    'DELETE FROM memories',
    'DROP TABLE memories',
    'CREATE TRIGGER t AFTER INSERT ON memories BEGIN SELECT 1; END',
    'CREATE VIRTUAL TABLE v USING fts5(content)',
    'CREATE TABLE x AS SELECT * FROM memories',
    'ALTER TABLE memories RENAME COLUMN content TO body',
    'CREATE VIEW v AS SELECT 1',
    "INSERT INTO config_kv (key, value, set_at) VALUES ('a', 'b', 1)"
  ]) {
    assert.equal(isAdditiveMigration('025_x.sql', `${statement};\n${BOOKKEEPING}`), false, statement);
  }
  assert.equal(isAdditiveMigration('025_x.cjs', ''), false, 'a .cjs migration is arbitrary code');
});

test('a `--` inside a string literal does not hide the statement after it (spec review B1)', () => {
  // A naive "strip `--` to end of line, split on `;`" reads this line as one bookkeeping INSERT and drops the DELETE.
  assert.equal(isAdditiveMigration('025_x.sql', "INSERT INTO schema_migrations (description) VALUES ('x--y'); DELETE FROM memories;\n"), false);
});

test('an unterminated quote or block comment fails closed (spec §6 T1)', () => {
  assert.equal(isAdditiveMigration('025_x.sql', "ALTER TABLE memories ADD COLUMN a TEXT DEFAULT 'oops;\n"), false);
  assert.equal(isAdditiveMigration('025_x.sql', 'ALTER TABLE memories ADD COLUMN a TEXT; /* never closed\n'), false);
});
