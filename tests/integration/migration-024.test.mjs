import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { latestMigrationVersion as latestShippedMigration } from '../../scripts/lib/db.mjs';
const LATEST_SCHEMA = latestShippedMigration();

// Spec 2026-12-01-pi-omp-coverage-design.md §2.5 (a), criterion 15. SQLite cannot alter a CHECK, so 024 rebuilds each
// attribution column (add a widened copy, copy, drop, rename). The risk is the copy: a rebuilt column that silently
// lost its values would erase every row's attribution while every other check stays green. So the fixture is a real
// v23 store with non-NULL values in all three columns and a populated FTS index, and the hashes compare (id, column)
// before and after. The v23 fixture is made by running the rollback written in the migration's own header, so the
// documented rollback is exercised too. Everything runs on a temp data root.
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const MIGRATION = path.join(scripts, 'migrations/024_pi_agent_attribution.sql');
const { STORABLE_AGENTS } = await import('../../scripts/lib/agents.mjs');
const { ftsDiagnostics } = await import('../../scripts/lib/db.mjs');

const COLUMNS = [['memories', 'origin_agent'], ['recent_injections', 'agent'], ['memory_feedback', 'agent']];
const TRIGGERS = ['memories_ad', 'memories_ai', 'memories_au'];

function documentedRollback(file = MIGRATION) {
  const header = readFileSync(file, 'utf8');
  const block = header.match(/^-- {3}BEGIN IMMEDIATE;\n[\s\S]*?^-- {3}COMMIT;$/m);
  assert.ok(block, 'the migration header documents a SQL rollback');
  return block[0].split('\n').map((line) => line.replace(/^-- {3}/, '')).join('\n');
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-mig024-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', HOME: root,
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], {
    encoding: 'utf8', env, timeout: 20_000
  });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const open = () => new DatabaseSync(path.join(root, 'global.db'));
  const backups = () => readdirSync(root).filter((file) => /^global\.db\.bak\.\d+$/.test(file));
  return { root, cli, open, backups };
}

const hashOf = (db, table, column) => createHash('sha256')
  .update(JSON.stringify(db.prepare(`SELECT id, ${column} AS v FROM ${table} ORDER BY id`).all().map((row) => [row.id, row.v])))
  .digest('hex');

function tryInsertAgent(db, table, column, value) {
  const now = Date.now();
  try {
    db.exec('SAVEPOINT probe');
    if (table === 'memories') {
      db.prepare(`INSERT INTO memories (scope, type, content, source, created_at, updated_at, last_touched_at, ${column})
                  VALUES ('global', 'fact', 'probe row', 'user_explicit', ?, ?, ?, ?)`).run(now, now, now, value);
    } else if (table === 'recent_injections') {
      db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, ${column})
                  VALUES (?, 0, 'user_prompt_submit', '[]', ?, ?)`).run(`probe-${value}-${now}`, now, value);
    } else {
      db.prepare(`INSERT INTO memory_feedback (session_id, injection_source, injected_ids, recorded_at, ${column})
                  VALUES ('probe', 'user_prompt_submit', '[]', ?, ?)`).run(now, value);
    }
    return true;
  } catch (error) {
    assert.match(String(error.message), /CHECK constraint failed/, `${table}.${column}=${value}`);
    return false;
  } finally {
    db.exec('ROLLBACK TO probe; RELEASE probe');
  }
}

function seedV23(db) {
  const now = Date.now();
  const insertMemory = db.prepare(`INSERT INTO memories (scope, type, content, source, created_at, updated_at, last_touched_at, origin_agent)
                                   VALUES ('global', 'fact', ?, 'user_explicit', ?, ?, ?, ?)`);
  const agents = ['claude-code', 'codex', 'omp', null];
  for (let i = 0; i < 12; i += 1) insertMemory.run(`seed memory ${i} quokkaneedle${i}`, now, now, now, agents[i % 4]);
  // A gap in the ids: the rebuild must keep the original ids, not renumber them.
  db.prepare("DELETE FROM memories WHERE content LIKE 'seed memory 5 %'").run();
  const insertInjection = db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
                                      VALUES (?, ?, 'user_prompt_submit', '[1]', ?, ?)`);
  const insertFeedback = db.prepare(`INSERT INTO memory_feedback (session_id, injection_source, injected_ids, recorded_at, agent)
                                     VALUES (?, 'user_prompt_submit', '[1]', ?, ?)`);
  for (let i = 0; i < 8; i += 1) {
    insertInjection.run(`s${i}`, i, now, agents[i % 4]);
    insertFeedback.run(`s${i}`, now, agents[(i + 1) % 4]);
  }
}

test('migration 024 admits pi in the three attribution columns and keeps every row, id, FTS entry and trigger (criterion 15)', (t) => {
  const { root, cli, open, backups } = fixture(t);

  // A fresh store is at the latest version; run the documented rollbacks (025's, then 024's) to get a real v23 shape.
  const db = open();
  db.exec(documentedRollback(path.join(scripts, 'migrations/025_transcript_cursor.sql')));
  db.exec(documentedRollback());
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 23);
  for (const [table, column] of COLUMNS) {
    assert.equal(tryInsertAgent(db, table, column, 'pi'), false, `v23 ${table}.${column} rejects 'pi'`);
    assert.equal(tryInsertAgent(db, table, column, 'omp'), true, `v23 ${table}.${column} admits 'omp'`);
  }
  seedV23(db);
  const before = Object.fromEntries(COLUMNS.map(([table, column]) => [table, hashOf(db, table, column)]));
  const rowCounts = Object.fromEntries(COLUMNS.map(([table]) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const seqBefore = db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('memories','recent_injections','memory_feedback') ORDER BY name").all().map((row) => ({ ...row }));
  const ftsBefore = db.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n;
  const needleId = db.prepare("SELECT id FROM memories WHERE content LIKE '%quokkaneedle7'").get().id;
  assert.equal(ftsBefore, rowCounts.memories, 'the fixture FTS index is populated');
  for (const [table, column] of COLUMNS) {
    const nonNull = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NOT NULL`).get().n;
    assert.ok(nonNull > 0, `${table}.${column} holds values a lost copy would erase`);
  }
  db.close();
  assert.deepEqual(backups(), []);

  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);

  const after = open();
  try {
    assert.equal(after.prepare('SELECT version FROM schema_meta').get().version, LATEST_SCHEMA);
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE from_version = 23 AND to_version = 24').get().n, 1);
    // mutation: delete one `UPDATE … SET <c>_v24 = <c>` copy -> that table's hash red
    for (const [table, column] of COLUMNS) assert.equal(hashOf(after, table, column), before[table], `${table}.${column} values kept`);
    for (const [table] of COLUMNS) assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, rowCounts[table]);
    assert.deepEqual(
      after.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('memories','recent_injections','memory_feedback') ORDER BY name").all().map((row) => ({ ...row })),
      seqBefore
    );
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n, ftsBefore);
    assert.deepEqual(after.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'quokkaneedle7'").all().map((row) => row.rowid), [needleId]);
    assert.deepEqual(
      after.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'memories' ORDER BY name").all().map((row) => row.name),
      TRIGGERS
    );
    // 024 drops and recreates the three FTS triggers around the rebuild; they must come back as the canonical SQL,
    // or every later open would report repair-needed. mutation: change a recreated trigger's body -> red
    const fts = ftsDiagnostics(after);
    assert.equal(fts.trigger_health, 'ready', JSON.stringify(fts));
    assert.deepEqual(fts.triggers_present, ['memories_ai', 'memories_ad', 'memories_au']);
    assert.equal(after.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(after.prepare('PRAGMA foreign_key_check').all().length, 0);
    for (const [table] of COLUMNS) {
      assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}') WHERE name LIKE '%_v24'`).get().n, 0, `${table} has no leftover copy column`);
    }

    // mutation: omit 'pi' from one CHECK -> that column's 'pi' insert red
    for (const [table, column] of COLUMNS) {
      assert.equal(tryInsertAgent(after, table, column, 'pi'), true, `${table}.${column} admits 'pi'`);
      assert.equal(tryInsertAgent(after, table, column, 'bogus'), false, `${table}.${column} rejects 'bogus'`);
      assert.equal(tryInsertAgent(after, table, column, null), true, `${table}.${column} admits NULL`);
      // The code's storable set and the schema's CHECK set must agree: a value storableAgent passes but the CHECK
      // rejects fails the insert and costs the session its rows.
      for (const agent of STORABLE_AGENTS) assert.equal(tryInsertAgent(after, table, column, agent), true, `${table}.${column} admits ${agent}`);
    }
  } finally {
    after.close();
  }

  // admin migrate wrote the pre-migration snapshot, and it is the v23 store.
  const [backup] = backups();
  assert.ok(backup, 'a global.db.bak.<ms> exists');
  const snapshot = new DatabaseSync(path.join(root, backup), { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT version FROM schema_meta').get().version, 23);
    assert.equal(hashOf(snapshot, 'memories', 'origin_agent'), before.memories);
  } finally {
    snapshot.close();
  }
});
