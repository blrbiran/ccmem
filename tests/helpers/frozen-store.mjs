import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/**
 * Fixtures for spec 2026-12-03-read-on-pending-migration-design.md (#593 design residual).
 *
 * No environment variable redirects the migrations directory production reads, and the only pending set reachable from
 * the real tree contains 024 (not additive). So a store the hooks may read "frozen" is built by the REAL code (schema =
 * the newest shipped migration), and the code under test is a COPY of `scripts/` and `hooks/` with one extra, additive
 * migration on top: to that copy the store is one additive migration behind.
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const REAL_CLI = path.join(REPO, 'scripts', 'cli.mjs');

export const SEED_WORD = 'zebracornical';

export function latestShippedVersion() {
  return Math.max(...readdirSync(path.join(REPO, 'scripts', 'migrations'))
    .filter((file) => /\.(sql|cjs)$/.test(file))
    .map((file) => Number(file.split('_', 1)[0])));
}

/** The newest shipped migration that rewrites data (not additive): a store just below it has memory off while pending. */
export async function newestRewritingVersion() {
  const { isAdditiveMigration } = await import('../../scripts/lib/db.mjs');
  const dir = path.join(REPO, 'scripts', 'migrations');
  return Math.max(...readdirSync(dir).filter((file) => /\.(sql|cjs)$/.test(file))
    .filter((file) => !isAdditiveMigration(file, file.endsWith('.sql') ? readFileSync(path.join(dir, file), 'utf8') : ''))
    .map((file) => Number(file.split('_', 1)[0])));
}

export function additiveMigration(version) {
  return [
    '-- test-only additive migration (spec 2026-12-03 §6): one new column, nothing rewritten',
    'ALTER TABLE memories ADD COLUMN zz_test TEXT;',
    `UPDATE schema_meta SET version = ${version}, applied_at = strftime('%s','now') * 1000;`,
    'INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)',
    `  VALUES (${version - 1}, ${version}, 'test additive', strftime('%s','now') * 1000, 'ccmem-test');`,
    ''
  ].join('\n');
}

/**
 * A copy of `scripts/` and `hooks/` with an extra migration file and optional string patches
 * (`{ 'lib/injectable.mjs': [[from, to]] }`, paths relative to the copied `scripts/`).
 */
export function scriptsCopy(t, { extraMigration = undefined, patch = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-frozen-code-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(path.join(REPO, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(REPO, 'hooks'), path.join(dir, 'hooks'), { recursive: true });
  const next = latestShippedVersion() + 1;
  const migration = extraMigration ?? { name: `${String(next).padStart(3, '0')}_test_additive.sql`, sql: additiveMigration(next) };
  writeFileSync(path.join(dir, 'scripts', 'migrations', migration.name), migration.sql);
  for (const [file, replacements] of Object.entries(patch)) {
    const target = path.join(dir, 'scripts', file);
    let text = readFileSync(target, 'utf8');
    for (const [from, to] of replacements) {
      assert.ok(text.includes(from), `patch for ${file} must find its anchor: ${from}`);
      text = text.replace(from, to);
    }
    writeFileSync(target, text);
  }
  return { dir, scripts: path.join(dir, 'scripts'), hook: path.join(dir, 'scripts', 'hook.mjs'), cli: path.join(dir, 'scripts', 'cli.mjs'), next };
}

export function isolatedEnv(root, extra = {}) {
  const env = {
    ...process.env,
    CCMEM_DATA_ROOT: root,
    CCMEM_TEST_MODE: '1',
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl'),
    ...extra
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  return env;
}

/**
 * A store built by the real code (schema = newest shipped), with one global memory carrying SEED_WORD in the global
 * injection cache. `journal`: 'delete' (a DELETE-mode store) or 'wal-frames' (WAL, with frames not yet checkpointed into
 * global.db -- the case where a read-write connection's close would rewrite global.db, spec R-S3).
 */
export function frozenStore(t, { journal = 'delete', config = { embedding: { enabled: false } }, seed = null } = {}) {
  const build = mkdtempSync(path.join(tmpdir(), 'ccmem-frozen-build-'));
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-frozen-root-'));
  t.after(() => {
    rmSync(build, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const out = spawnSync(process.execPath, ['--no-warnings', REAL_CLI, 'stats'], { encoding: 'utf8', env: isolatedEnv(build), timeout: 20_000 });
  assert.equal(out.status, 0, `the real code builds the store: ${out.stderr}`);
  const dbPath = path.join(build, 'global.db');
  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  const id = Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, pinned, source, trust_score, decay_status,
       helpful_count, unhelpful_count, last_touched_at, created_at, updated_at)
     VALUES ('global', NULL, 'fact', ?, 0, 'user_explicit', 0.9, 'active', 0, 0, ?, ?, ?) RETURNING id`
  ).get(`${SEED_WORD} deploys always go through the blue pipeline`, now, now, now).id);
  db.prepare(`INSERT INTO injection_cache (scope, rendered_text, member_ids, rendered_at) VALUES ('global', ?, ?, ?)`)
    .run(`- ${SEED_WORD} deploys always go through the blue pipeline`, JSON.stringify([id]), now);
  seed?.(db, { id, now });
  if (journal === 'delete') {
    db.exec('PRAGMA journal_mode = DELETE');
    db.close();
    copyFileSync(dbPath, path.join(root, 'global.db'));
  } else {
    assert.equal(journal, 'wal-frames');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA wal_autocheckpoint = 0');
    // Frames only the WAL holds: copied while this connection is open, so its close cannot checkpoint them into the copy.
    db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES ('test.wal_frame', 'x', ?)`).run(now);
    copyFileSync(dbPath, path.join(root, 'global.db'));
    copyFileSync(`${dbPath}-wal`, path.join(root, 'global.db-wal'));
    db.close();
  }
  writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const project = path.join(root, 'project');
  mkdirSync(project);
  return { root, project, memoryId: id };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** What spec §6 compares: global.db's hash, and the WAL's hash / absence / emptiness. */
export function dbBytes(root) {
  const db = path.join(root, 'global.db');
  const wal = `${db}-wal`;
  let walState = 'absent';
  if (existsSync(wal)) walState = statSync(wal).size === 0 ? 'empty' : sha256(wal);
  return { db: sha256(db), wal: walState };
}

/** Spec §6 "db bytes unchanged": db equal; a WAL present before is equal; a WAL absent before is absent or empty after. */
export function assertDbUnchanged(before, after, label = '') {
  assert.equal(after.db, before.db, `global.db bytes changed ${label}`);
  if (before.wal === 'absent' || before.wal === 'empty') {
    assert.ok(after.wal === 'absent' || after.wal === 'empty', `a WAL appeared with content ${label}`);
  } else {
    assert.equal(after.wal, before.wal, `the WAL changed ${label}`);
  }
}

export function runHook(copy, root, mode, input, { agent = null, env = {} } = {}) {
  const args = ['--no-warnings', copy.hook, mode, ...(agent ? ['--agent', agent] : [])];
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: isolatedEnv(root, env), timeout: 30_000, input: JSON.stringify(input) });
}

export function metricsLines(root) {
  const file = path.join(root, 'metrics.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
