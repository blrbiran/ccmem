import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { describeMigrationSchemas } from '../../scripts/lib/admin/feedback-schema.mjs';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ccmem-schema-details-'));
  const file = join(root, 'global.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  ensureSchema(db);
  return { db, file, cli: (...args) => spawnSync(process.execPath, [cli, 'admin', 'diagnose', '--migrations', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: root }
  }) };
}

const tasksSql = db => db.prepare("SELECT sql FROM main.sqlite_schema WHERE name='tasks'").get().sql;
const replaceTasks = (db, transform) => {
  const sql = tasksSql(db);
  db.exec(`DROP TABLE main.tasks; ${transform(sql)}`);
};

test('migration diagnosis names only shipped columns and changed metadata fields', t => {
  const f = fixture(t);
  const before = f.cli('--json');
  assert.equal(before.status, 0, before.stderr);
  // Rev4 R4.3 (spec 2026-12-19-daemon-schema-repair-design.md): the diagnosis also declares the indexes, by name only.
  assert.deepEqual(JSON.parse(before.stdout).tasks_schema, { status: 'match', indexes: { missing: [], extra: [], changed: [] } });
  replaceTasks(f.db, sql => sql.replace('attempts INTEGER NOT NULL DEFAULT 0', 'attempts INTEGER DEFAULT 8'));
  const privateName = 'private_schema_identifier_not_for_report';
  const privateValue = 'private_schema_literal_not_for_report';
  f.db.exec(`ALTER TABLE tasks ADD COLUMN "${privateName}" TEXT DEFAULT '${privateValue}' CHECK(length("${privateName}") > 0)`);
  const json = f.cli('--json');
  assert.equal(json.status, 1, json.stderr);
  // Ruling: Orca f1e237, 2026-12-15 (#661/#693): the existing JSON difference adds only the redacted CHECK flag.
  assert.deepEqual(JSON.parse(json.stdout).tasks_schema.difference, {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 1,
    changedColumns: [{ name: 'attempts', fields: ['notNull', 'default'] }], checkConstraintsDiffer: true
  });
  const text = f.cli();
  assert.equal(text.status, 1, text.stderr);
  // Ruling: Orca f1e237, 2026-12-15 (#661/#693): the same text diagnostic adds the CHECK category, not its contents.
  assert.match(text.stdout, /schema difference:.*1 extra column.*attempts \(notNull, default\).*CHECK constraints differ/);
  const outputs = json.stdout + json.stderr + text.stdout + text.stderr;
  assert.equal(outputs.includes(privateName), false);
  assert.equal(outputs.includes(privateValue), false);
});

test('a changed table CHECK is diagnosed even when every column field matches, without leaking the CHECK', t => {
  const f = fixture(t);
  const privateName = 'private_check_name_not_for_report';
  const privateValue = 'private_check_value_not_for_report)';
  replaceTasks(f.db, sql => sql.replace(/\)$/, `, CONSTRAINT "${privateName}" ﻿CHECK ((type <> '${privateValue}')))`));
  const json = f.cli('--json');
  assert.equal(json.status, 1, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).tasks_schema.difference, {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 0,
    changedColumns: [], checkConstraintsDiffer: true
  });
  const text = f.cli();
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /schema difference: DDL differs; CHECK constraints differ/);
  const outputs = json.stdout + json.stderr + text.stdout + text.stderr;
  for (const privateSql of [privateName, privateValue, 'CREATE TABLE', 'type <>']) {
    assert.equal(outputs.includes(privateSql), false);
  }
});

test('changing an existing column CHECK is diagnosed but reformatting it is not CHECK drift', t => {
  const { db } = fixture(t);
  const sql = db.prepare("SELECT sql FROM main.sqlite_schema WHERE name='memory_feedback'").get().sql;
  const replace = ddl => db.exec(`DROP TABLE main.memory_feedback; ${ddl}`);
  const difference = () => describeMigrationSchemas(db, undefined, { differences: true }).memory_feedback_schema.difference;
  replace(sql.replace(' AUTOINCREMENT', '').replace('CHECK (agent', 'check /* ignored ( ) CHECK (0) */ \v(AGENT'));
  assert.deepEqual(difference(), {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 0, changedColumns: []
  });
  replace(sql.replace("'pi'", "'private_agent_check_value'"));
  assert.deepEqual(difference(), {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 0,
    changedColumns: [], checkConstraintsDiffer: true
  });
});

test('SQL defaults, comments and quoted or longer identifiers are not CHECK constraints', t => {
  const f = fixture(t);
  replaceTasks(f.db, sql => sql.replace(/\)$/, `,
    private_default TEXT DEFAULT (upper('CHECK(0)')),
    private_quoted "CHECK"(42), private_dollar prefix$CHECK(42), private_unicode 界CHECK(42)
    /* CHECK (0) */)`));
  const json = f.cli('--json');
  assert.equal(json.status, 1, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).tasks_schema.difference, {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 4, changedColumns: []
  });
  const text = f.cli();
  assert.equal(text.status, 1, text.stderr);
  assert.doesNotMatch(text.stdout, /schema difference:.*CHECK constraints differ/);
});

test('DDL-only mismatch is named without mistaking TEMP columns for main', t => {
  const { db } = fixture(t);
  replaceTasks(db, sql => sql.replace(' AUTOINCREMENT', ''));
  db.exec('CREATE TEMP TABLE tasks(secret TEXT)');
  assert.deepEqual(describeMigrationSchemas(db, undefined, { differences: true }).tasks_schema.difference, {
    tableMissing: false, definitionDiffers: true, missingColumns: [], extraColumnCount: 0, changedColumns: []
  });
  db.exec('ALTER TABLE main.tasks DROP COLUMN reclaimed_ms');
  assert.deepEqual(describeMigrationSchemas(db, undefined, { differences: true }).tasks_schema.difference.missingColumns, ['reclaimed_ms']);
});

test('a catalog object named pragma_table_xinfo cannot shadow the diagnostic', t => {
  const { db } = fixture(t);
  db.exec('CREATE TABLE pragma_table_xinfo(note TEXT); ALTER TABLE main.tasks ADD COLUMN drift TEXT');
  const verdict = describeMigrationSchemas(db, undefined, { differences: true }).tasks_schema;
  assert.equal(verdict.status, 'mismatch');
  assert.equal(verdict.difference.extraColumnCount, 1);
});

test('a view named tasks is not a table and contributes no column observations', t => {
  const { db } = fixture(t);
  db.exec("DROP TABLE main.tasks; CREATE VIEW tasks AS SELECT 1 AS id, 'private' AS unexpected");
  assert.deepEqual(describeMigrationSchemas(db, undefined, { differences: true }).tasks_schema.difference, {
    tableMissing: true, definitionDiffers: true,
    missingColumns: ['id', 'type', 'payload', 'scheduled_for', 'enqueued_at', 'started_at', 'finished_at', 'status', 'attempts', 'error_excerpt', 'duration_ms', 'reclaimed_ms', 'outcome'],
    extraColumnCount: 0, changedColumns: []
  });
});

test('version, catalog and columns stay on one WAL snapshot', t => {
  const { db, file } = fixture(t);
  db.exec('PRAGMA journal_mode=WAL; ALTER TABLE main.tasks ADD COLUMN prior TEXT');
  const writer = new DatabaseSync(file);
  t.after(() => writer.close());
  const prepare = db.prepare;
  let interleaved = false;
  db.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.includes('FROM main.sqlite_schema') && !interleaved) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => {
        const row = get(...args);
        if (args[0] === 'tasks') {
          writer.exec('ALTER TABLE main.tasks ADD COLUMN later TEXT');
          interleaved = true;
        }
        return row;
      };
    }
    return statement;
  };
  try {
    const first = describeMigrationSchemas(db, undefined, { differences: true });
    assert.equal(interleaved, true);
    assert.equal(first.tasks_schema.difference?.extraColumnCount, 1);
  } finally { db.prepare = prepare; }
  assert.equal(describeMigrationSchemas(db, undefined, { differences: true }).tasks_schema.difference.extraColumnCount, 2);
});
