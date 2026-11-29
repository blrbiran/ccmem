import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Tester #593: pulling ccmem's source ahead of the production store locked the whole CLI, including the diagnostic verbs
 * that exist to answer "what is going on": `admin diagnose`, `stats` and `admin daemon status` all exited 1 with
 * "run `ccmem admin migrate`", while the migration itself requires `ccmem admin daemon stop` first — and `daemon status`
 * was refused too, so the operator could not even see the daemon's state before stopping it.
 *
 * Read-only verbs now open the older store as it is and print a banner naming both versions. Write paths keep the gate.
 */
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));

/** A store one migration behind the code, in DELETE journal mode so a silent journal-mode write is visible. */
function staleStore(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-stale-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'), CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl') };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], { encoding: 'utf8', env, timeout: 20_000 });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const db = new DatabaseSync(path.join(root, 'global.db'));
  const current = db.prepare('SELECT version FROM schema_meta').get().version;
  // Make the store look one migration behind without undoing a migration (the columns may already exist): the pending
  // plan is what the gate reads, and it only needs a version lower than the latest migration file.
  db.prepare('UPDATE schema_meta SET version = ?').run(current - 1);
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();
  const journalMode = () => {
    const copy = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
    try { return copy.prepare('PRAGMA journal_mode').get().journal_mode; } finally { copy.close(); }
  };
  return { cli, journalMode, root };
}

test('the read-only verbs answer on a store one migration behind, and say so (#593)', (t) => {
  const { cli } = staleStore(t);
  for (const args of [['stats'], ['list'], ['admin', 'diagnose'], ['admin', 'daemon', 'status']]) {
    const out = cli(...args);
    assert.equal(out.status, 0, `${args.join(' ')} must answer on a stale store; stderr: ${out.stderr}`);
    const both = `${out.stdout}${out.stderr}`;
    assert.match(both, /read-only view/, `${args.join(' ')} must say the view is read-only`);
    assert.match(both, /code expects \d+/, `${args.join(' ')} must name the schema the code expects`);
  }
});

test('a write verb keeps the gate, and names the two-step way forward (#593)', (t) => {
  const { cli } = staleStore(t);
  const out = cli('forget', '1');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /schema migration required/);
  // Criterion 2: both steps in order, not just the one that then refuses for a second reason.
  assert.match(out.stderr, /admin daemon stop && ccmem admin migrate/);
  assert.match(out.stderr, /read-only/);
});

test('a read-only view changes nothing it refuses: a DELETE-mode store stays DELETE (#593)', (t) => {
  const { cli, journalMode } = staleStore(t);
  assert.equal(journalMode(), 'delete', 'the fixture starts in DELETE mode');
  assert.equal(cli('stats').status, 0);
  assert.equal(journalMode(), 'delete', 'opening read-only must not switch the journal mode');
});
