import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { latestMigrationVersion as latestShippedMigration } from '../../scripts/lib/db.mjs';
const LATEST_SCHEMA = latestShippedMigration();

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-explicit-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1',
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const run = (script, args, input) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, script), ...args], {
    encoding: 'utf8', env, input, timeout: 20_000
  });
  const cli = (...args) => run('cli.mjs', args);
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const db = new DatabaseSync(path.join(root, 'global.db'));
  db.exec(`
    DROP INDEX idx_memories_session_id;
    ALTER TABLE memories DROP COLUMN session_id;
    ALTER TABLE memories DROP COLUMN transcript_path;
    ALTER TABLE tasks DROP COLUMN reclaimed_ms;
    DELETE FROM schema_migrations WHERE to_version IN (20, 21);
    UPDATE schema_meta SET version = 19;
    CREATE TABLE migration_sentinel (value TEXT);
    INSERT INTO migration_sentinel VALUES ('preserve me');
  `);
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();
  const version = (file = 'global.db') => {
    const copy = new DatabaseSync(path.join(root, file), { readOnly: true });
    try {
      assert.equal(copy.prepare('SELECT value FROM migration_sentinel').get().value, 'preserve me');
      return copy.prepare('SELECT version FROM schema_meta').get().version;
    } finally {
      copy.close();
    }
  };
  const backups = () => readdirSync(root).filter((file) => /^(?:global\.db\.bak\.\d+$|\.global\.db\.backup-)/.test(file));
  const open = () => new DatabaseSync(path.join(root, 'global.db'));
  return { root, run, cli, version, backups, open };
}

for (const [mode, eventName] of [['session-start', 'SessionStart'], ['prompt-submit', 'UserPromptSubmit'], ['stop', null]]) {
  for (const input of [{ session_id: 'old-schema-session' }, {}]) {
    test(`${mode} leaves a populated older store alone (${input.session_id ? 'with' : 'without'} session ID)`, (t) => {
      const { run, version, backups, open } = fixture(t);
      const out = run('hook.mjs', [mode], JSON.stringify(input));
      assert.equal(version(), 19, 'a hook must never upgrade the store');
      assert.deepEqual(backups(), []);
      const db = open();
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
      db.close();
      assert.equal(out.status, 0, out.stderr);
      // Ruling (human, 2026-12-01 session 94b2f66d: necessary criteria may be rewritten; #593): a Claude Code SessionStart
      // now also tells the person memory is off (a top-level systemMessage); the injected context stays empty.
      const expected = eventName ? { hookSpecificOutput: { hookEventName: eventName, additionalContext: '' } } : {};
      const got = JSON.parse(out.stdout);
      if (mode === 'session-start') {
        assert.match(got.systemMessage, /^ccmem: memory is off for this session -- schema migration required/);
        delete got.systemMessage;
      }
      assert.deepEqual(got, expected);
      assert.match(out.stderr, /ccmem admin migrate/);
    });
  }
}

/**
 * Ruling (2026-11-29, human-authorized "这次批准改写所有必要的判据", tester #593): `stats` left the list of commands that must
 * FAIL on a stale store. What this criterion pins is "an ordinary open never upgrades", and that is still asserted below
 * (version stays 19, no backup appears) — but requiring the failure itself was the closed loop #593 documents: `stats`,
 * `admin diagnose` and `admin daemon status` are what an operator runs to find out why the store is stale, and they were
 * refused while `admin migrate` needs `daemon stop` first. Criterion rewritten 2026-12-20 (human authorisation; spec
 * 2026-12-20-daemon-applies-migrations): the daemon left the refused list -- it applies the migration at start
 * (tests/integration/daemon-applies-migrations.test.mjs C1). Hooks and ordinary CLI opens still never upgrade.
 */
test('ordinary CLI opens leave upgrades to the explicit command and the daemon', (t) => {
  const { cli, version, backups } = fixture(t);
  const help = cli('admin', 'migrate', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /admin migrate/);
  // Still refused: a write.
  const write = cli('forget', '1');
  assert.notEqual(write.status, 0);
  assert.match(write.stderr, /ccmem admin migrate/);
  // Read-only verbs answer, say so, and upgrade nothing.
  for (const args of [['stats'], ['admin', 'diagnose'], ['admin', 'daemon', 'status']]) {
    const result = cli(...args);
    assert.equal(result.status, 0, `${args.join(' ')} must answer on a stale store: ${result.stderr}`);
    assert.match(`${result.stdout}${result.stderr}`, /read-only view/);
  }
  assert.equal(version(), 19);
  assert.deepEqual(backups(), []);
});

/**
 * #754: `admin migrate --dry-run` previews what the command would do -- from, to, the pending files, whether it backs up
 * -- from the same plan the daemon and the command use (`pendingMigrations`), and changes nothing: the store's bytes and
 * mtime, its directory listing and its audit rows stay as they were. Mutation: open the store read-write (or run the
 * migration) in the dry-run branch -> the byte/mtime or listing assertion fails.
 */
test('admin migrate --dry-run previews the pending upgrade and changes nothing (#754)', (t) => {
  const { root, cli, version } = fixture(t);
  const file = path.join(root, 'global.db');
  const before = { bytes: readFileSync(file), mtime: statSync(file).mtimeMs, listing: readdirSync(root).sort() };
  const preview = cli('admin', 'migrate', '--dry-run', '--json');
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout);
  assert.equal(plan.from, 19);
  assert.equal(plan.to, LATEST_SCHEMA);
  assert.equal(plan.backup, true);
  assert.ok(plan.pending.length >= 1);
  assert.match(plan.pending[0], /^020_/);
  assert.match(plan.pending.at(-1), new RegExp(`^0*${LATEST_SCHEMA}_`));
  const text = cli('admin', 'migrate', '--dry-run');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`schema 19 → ${LATEST_SCHEMA}: ${plan.pending.length} pending migration`));
  assert.match(text.stdout, /backs up global\.db first/);
  assert.equal(version(), 19);
  assert.ok(readFileSync(file).equals(before.bytes), 'store bytes unchanged');
  assert.equal(statSync(file).mtimeMs, before.mtime);
  assert.deepEqual(readdirSync(root).sort(), before.listing, 'no backup, sidecar or marker written');

  assert.equal(cli('admin', 'migrate').status, 0);
  const current = JSON.parse(cli('admin', 'migrate', '--dry-run', '--json').stdout);
  assert.deepEqual(current, { from: LATEST_SCHEMA, to: LATEST_SCHEMA, pending: [], backup: false });
  assert.match(cli('admin', 'migrate', '--dry-run').stdout, new RegExp(`schema ${LATEST_SCHEMA} is current: nothing to migrate`));
  // An empty file is not a store with data: the command would create the schema, not back anything up.
  // Mutation: drop `populated` from the backup verdict -> backup: true, red.
  writeFileSync(file, '');
  const empty = JSON.parse(cli('admin', 'migrate', '--dry-run', '--json').stdout);
  assert.equal(empty.from, 0);
  assert.equal(empty.backup, false);
  assert.equal(readFileSync(file).length, 0, 'the empty file stays empty');
  for (const args of [['--json'], ['--dry-run', '--bogus'], ['--dry-run', '--dry-run']]) {
    const refused = cli('admin', 'migrate', ...args);
    assert.equal(refused.status, 64, `${args.join(' ')} is a usage error`);
    assert.match(refused.stderr, /Usage: ccmem admin migrate \[--dry-run \[--json\]\]/);
  }
});

test('admin migrate publishes a pre-upgrade snapshot and is idempotent', (t) => {
  const { root, cli, version, backups } = fixture(t);
  const existing = Array.from({ length: 5 }, (_, i) => `global.db.bak.${i + 1}`);
  for (const file of existing) copyFileSync(path.join(root, 'global.db'), path.join(root, file));
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(version(), LATEST_SCHEMA);
  const names = backups();
  const added = names.filter((name) => !existing.includes(name));
  for (const name of existing) assert.ok(names.includes(name), `keeps ${name}`);
  assert.equal(added.length, 1);
  assert.match(added[0], /^global\.db\.bak\.\d+$/);
  assert.equal(version(added[0]), 19);
  assert.equal(cli('admin', 'migrate').status, 0);
  assert.deepEqual(backups(), names);
  assert.equal(cli('stats').status, 0);
});

test('admin migrate refuses a store held by a running daemon before taking a backup', (t) => {
  const { cli, version, backups, open } = fixture(t);
  const db = open();
  db.prepare(`INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
    VALUES (1, ?, 'fixture', ?, ?, 1)`).run(process.pid, Date.now(), Date.now());
  db.close();
  const result = cli('admin', 'migrate');
  assert.equal(version(), 19, 'stop the daemon before taking the migration snapshot');
  assert.deepEqual(backups(), []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ccmem admin daemon stop/);
});


test('daemon stop remains available while schema upgrade is pending', (t) => {
  const { cli, version, backups } = fixture(t);
  const result = cli('admin', 'daemon', 'stop');
  assert.match(result.stdout, /not running/i, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(version(), 19);
  assert.deepEqual(backups(), []);
});

// Tester #454: a store built by another ccmem lineage already carried session_context.transcript_path at
// version 18, so 019's plain ADD COLUMN failed with "duplicate column name" and the upgrade could never finish.
test('admin migrate refuses FTS maintenance while the daemon is running before taking a backup', (t) => {
  const { cli, backups, open } = fixture(t);
  assert.equal(cli('admin', 'migrate').status, 0);
  const db = open();
  db.exec(`
    CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END;
  `);
  const now = Date.now();
  db.prepare(`INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
    VALUES (1, 999999, 'fixture', ?, ?, 1)`).run(now, now);
  db.close();

  const before = backups();
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stop the running daemon/);
  assert.deepEqual(backups(), before);
  const unchanged = open();
  try {
    assert.equal(Boolean(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_insert'").get()), true);
  } finally {
    unchanged.close();
  }
});

test('admin migrate completes on a version-18 store that already has a column a later migration adds', (t) => {
  const { cli, version, open } = fixture(t);
  const db = open();
  db.exec(`DELETE FROM schema_migrations WHERE to_version = 19; UPDATE schema_meta SET version = 18;`);
  db.close();
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(version(), LATEST_SCHEMA);
  const after = open();
  try {
    const columns = (table) => after.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row.name);
    assert.equal(columns('session_context').filter((name) => name === 'transcript_path').length, 1);
    assert.ok(columns('memories').includes('session_id'));
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE to_version IN (19, 20)').get().n, 2);
  } finally {
    after.close();
  }
});

// Tester #454 (second half, registered unfixed in the handoff): 017 and 018 created their tables and index with a plain
// CREATE, so a store whose version says 16 but which already holds those objects (another lineage, or a copy whose
// bookkeeping was rolled back without the DROP steps) failed `admin migrate` with "already exists" on every try, and
// memory stayed off for good. The objects, and a row in each table, are left in place exactly as such a store has them.
test('admin migrate completes on a version-16 store that already holds the tables and index 017 and 018 create', (t) => {
  const { cli, version, open } = fixture(t);
  assert.equal(cli('admin', 'migrate').status, 0);
  const db = open();
  db.exec(`
    INSERT INTO llm_backend_state (backend, exhausted_until, last_error, updated_at) VALUES ('fixture', NULL, 'kept', 1);
    INSERT INTO orca_run_outcomes (project_key, run_id, outcome, abandoned, memory_ids, observed_at, recorded_at)
      VALUES ('p', 'r1', 'done', 0, '[]', 1, 1);
    DELETE FROM schema_migrations WHERE to_version > 16;
    UPDATE schema_meta SET version = 16;
  `);
  db.close();
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(version(), LATEST_SCHEMA);
  const after = open();
  try {
    // IF NOT EXISTS leaves an existing table as it is: the rows already there survive the upgrade.
    assert.equal(after.prepare("SELECT last_error FROM llm_backend_state WHERE backend = 'fixture'").get().last_error, 'kept');
    assert.equal(after.prepare("SELECT outcome FROM orca_run_outcomes WHERE run_id = 'r1'").get().outcome, 'done');
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE to_version IN (17, 18)').get().n, 2);
  } finally {
    after.close();
  }
});


test('ordinary opens leave stale FTS artifacts untouched; admin migrate backs up and repairs only known legacy triggers', (t) => {
  const { root, cli, backups, open } = fixture(t);
  assert.equal(cli('admin', 'migrate').status, 0);
  const db = open();
  try {
    const now = Date.now();
    db.prepare(`INSERT INTO memories (scope, type, content, source, last_touched_at, created_at, updated_at)
      VALUES ('global', 'rule', 'fts repair sentinel', 'user_explicit', ?, ?, ?)`).run(now, now, now);
    db.exec(`
      CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
        DELETE FROM memories_fts WHERE rowid = old.id;
      END;
      CREATE TRIGGER memories_fts_update AFTER UPDATE OF content ON memories BEGIN
        UPDATE memories_fts SET content = new.content WHERE rowid = new.id;
      END;
      CREATE TRIGGER custom_memories_trigger AFTER UPDATE OF content ON memories BEGIN SELECT 1; END;
      DELETE FROM memories_fts;
    `);
  } finally {
    db.close();
  }

  const before = backups();
  const regularOpen = cli('stats');
  assert.equal(regularOpen.status, 0, regularOpen.stderr);
  const unchanged = open();
  try {
    assert.equal(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_insert'").get() != null, true);
    assert.equal(Boolean(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_ai'").get()), true);
    assert.throws(() => unchanged.exec(`INSERT INTO memories (scope, type, content, source, last_touched_at, created_at, updated_at)
      VALUES ('global', 'rule', 'double-write probe', 'user_explicit', 1, 1, 1)`), { errcode: 19 });
    assert.equal(unchanged.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n, 0);
  } finally {
    unchanged.close();
  }
  assert.deepEqual(backups(), before, 'ordinary opens must not snapshot or repair FTS');

  const repaired = cli('admin', 'migrate');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /dropped 3 legacy FTS triggers/);
  const saved = cli('save', 'fts repair post-migration write');
  assert.equal(saved.status, 0, saved.stderr);
  const after = open();
  try {
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n, 2);
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n, after.prepare('SELECT COUNT(*) AS n FROM memories').get().n);
    assert.equal(Boolean(after.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name IN ('memories_fts_insert', 'memories_fts_update', 'memories_fts_delete') LIMIT 1").get()), false);
    assert.equal(after.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='custom_memories_trigger'").get() != null, true);
  } finally {
    after.close();
  }
  const added = backups().filter((name) => !before.includes(name));
  assert.equal(added.length, 1);
  const snapshot = new DatabaseSync(path.join(root, added[0]), { readOnly: true });
  try {
    assert.equal(snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_insert'").get() != null, true);
    assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM memories_fts').get().n, 0);
  } finally {
    snapshot.close();
  }
  const stableBackups = backups();
  const repeated = cli('admin', 'migrate');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /dropped 0 legacy FTS triggers/);
  assert.deepEqual(backups(), stableBackups, 'a second maintenance pass makes no new snapshot');
});

test('failed FTS rebuild rolls back trigger deletion and leaves a recoverable snapshot', (t) => {
  const { root, cli, backups, open } = fixture(t);
  assert.equal(cli('admin', 'migrate').status, 0);
  const db = open();
  try {
    db.exec(`
      DROP TABLE memories_fts;
      CREATE TABLE memories_fts (content TEXT);
      INSERT INTO memories_fts VALUES ('custom table payload');
      CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
      END;
    `);
  } finally {
    db.close();
  }

  const before = backups();
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a recognized FTS5 table/);
  const added = backups().filter((name) => !before.includes(name));
  assert.equal(added.length, 1);
  for (const file of ['global.db', added[0]]) {
    const copy = new DatabaseSync(path.join(root, file), { readOnly: true });
    try {
      assert.equal(copy.prepare('SELECT content FROM memories_fts').get().content, 'custom table payload');
      assert.equal(Boolean(copy.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_insert'").get()), true);
    } finally {
      copy.close();
    }
  }
});

test('admin migrate preserves a custom trigger that only reuses a legacy FTS name', (t) => {
  const { cli, backups, open } = fixture(t);
  assert.equal(cli('admin', 'migrate').status, 0);
  const db = open();
  db.exec(`CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN SELECT 1; END`);
  db.close();

  const before = backups();
  const diagnosis = cli('admin', 'diagnose');
  assert.equal(diagnosis.status, 1);
  assert.match(diagnosis.stdout, /unrecognized=memories_fts_insert/);
  const maintenance = cli('admin', 'migrate');
  assert.equal(maintenance.status, 0, maintenance.stderr);
  assert.deepEqual(backups(), before);

  const after = open();
  try {
    assert.equal(Boolean(after.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_insert'").get()), true);
  } finally {
    after.close();
  }
});

test('migration 21 relabels old reclaimed age without changing ordinary task duration (#507)', (t) => {
  const { cli, open } = fixture(t);
  const db = open();
  db.exec(`INSERT INTO tasks (type, status, scheduled_for, enqueued_at, started_at, finished_at, duration_ms, error_excerpt)
    VALUES ('summarize_pending', 'failed', 1, 1, 1, 26492400001, 26492400000, 'daemon exited while this task was running'),
           ('summarize_pending', 'success', 1, 1, 1, 2501, 2500, NULL)`);
  db.close();
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  const migrated = open();
  try {
    const [orphan, normal] = migrated.prepare('SELECT duration_ms, reclaimed_ms FROM tasks ORDER BY id').all();
    assert.equal(orphan.duration_ms, 0, 'the historical reclaim age must leave the runtime column');
    assert.equal(orphan.reclaimed_ms, 26492400000);
    assert.equal(normal.duration_ms, 2500);
    assert.equal(normal.reclaimed_ms, null);
  } finally {
    migrated.close();
  }
});

test('migration 22 adds reversible synthesis lineage without rewriting existing memories', (t) => {
  const { root, cli, version, open } = fixture(t);
  const before = open();
  // A real v21 store: the shared fixture is at 19, before 021 added reclaimed_ms.
  before.exec(`BEGIN IMMEDIATE;
    ALTER TABLE tasks ADD COLUMN reclaimed_ms INTEGER;
    ALTER TABLE memory_feedback DROP COLUMN agent;
    ALTER TABLE recent_injections DROP COLUMN agent;
    ALTER TABLE memories DROP COLUMN expire_reason;
    ALTER TABLE memories DROP COLUMN expires_at;
    ALTER TABLE memories DROP COLUMN superseded_by;
    ALTER TABLE memories DROP COLUMN parent_id;
    ALTER TABLE memories DROP COLUMN root_id;
    ALTER TABLE memories DROP COLUMN version;
    DELETE FROM schema_migrations WHERE to_version >= 22;
    UPDATE schema_meta SET version = 21;
    COMMIT;`);
  const now = Date.now();
  const originalId = Number(before.prepare(`INSERT INTO memories (
    scope, type, content, source, trust_score, status, decay_status,
    last_touched_at, created_at, updated_at
  ) VALUES ('global', 'fact', 'preserve this source exactly', 'user_explicit', 0.7, 'active', 'active', ?, ?, ?)`)
    .run(now, now, now).lastInsertRowid);
  before.close();

  assert.equal(version(), 21);
  const migrated = cli('admin', 'migrate');
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.equal(version(), LATEST_SCHEMA);

  const db = open();
  try {
    const columns = db.prepare(`SELECT name, type, "notnull" AS not_null, dflt_value FROM pragma_table_info('memories')`).all();
    const byName = new Map(columns.map((column) => [column.name, column]));
    assert.deepEqual(
      ['version', 'root_id', 'parent_id', 'superseded_by'].map((name) => byName.get(name)?.type),
      ['INTEGER', 'INTEGER', 'INTEGER', 'INTEGER']
    );
    assert.equal(byName.get('version').not_null, 1);
    assert.equal(byName.get('version').dflt_value, '1');
    for (const name of ['root_id', 'parent_id', 'superseded_by']) {
      assert.equal(byName.get(name).not_null, 0, `${name} stays nullable for existing rows`);
    }
    assert.deepEqual(
      { ...db.prepare('SELECT content, version, root_id, parent_id, superseded_by FROM memories WHERE id = ?').get(originalId) },
      { content: 'preserve this source exactly', version: 1, root_id: null, parent_id: null, superseded_by: null }
    );
  } finally {
    db.close();
  }

  const rollbackPath = path.join(root, 'rollback.db');
  copyFileSync(path.join(root, 'global.db'), rollbackPath);
  const rollback = new DatabaseSync(rollbackPath);
  try {
    rollback.exec(`BEGIN IMMEDIATE;
      ALTER TABLE memory_feedback DROP COLUMN agent;
      ALTER TABLE recent_injections DROP COLUMN agent;
      ALTER TABLE memories DROP COLUMN expire_reason;
      ALTER TABLE memories DROP COLUMN expires_at;
      ALTER TABLE memories DROP COLUMN superseded_by;
      ALTER TABLE memories DROP COLUMN parent_id;
      ALTER TABLE memories DROP COLUMN root_id;
      ALTER TABLE memories DROP COLUMN version;
      DELETE FROM schema_migrations WHERE to_version >= 22;
      UPDATE schema_meta SET version = 21;
      COMMIT;`);
    assert.equal(rollback.prepare('SELECT version FROM schema_meta').get().version, 21);
    assert.deepEqual(
      rollback.prepare("SELECT name FROM pragma_table_info('memories') WHERE name IN ('version', 'root_id', 'parent_id', 'superseded_by') ORDER BY name").all(),
      []
    );
    assert.equal(rollback.prepare('SELECT content FROM memories WHERE id = ?').get(originalId).content, 'preserve this source exactly');
  } finally {
    rollback.close();
  }
});
