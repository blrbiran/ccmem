import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DB_MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/lib/db.mjs');

// Each process opens the store the way a hook or the CLI does, and reads the schema version it was given.
const OPEN = `
  const { openDb, getSchemaVersion, latestMigrationVersion } = await import(process.argv[1]);
  // Start together: processes that start one after another do not meet.
  while (Date.now() < Number(process.argv[2])) {}
  const db = openDb();
  if (getSchemaVersion(db) !== latestMigrationVersion()) throw new Error('opened a half-built store: ' + getSchemaVersion(db));
  db.close();
`;

function open(root, startAt) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', OPEN, DB_MODULE, String(startAt)],
      { env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: root } },
      (error, _stdout, stderr) => resolve(error ? stderr.trim() : null));
  });
}

// A new install starts several sessions at once. Before, they built the schema on top of each other: some failed with
// "table schema_meta already exists", some read a store at version 5.
// Mutation: open the real path without the draft -> failures, red.
test('sessions that start together on a new install all open a complete store', async (t) => {
  for (let round = 0; round < 3; round += 1) {
    const root = mkdtempSync(path.join(tmpdir(), 'ccmem-fresh-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const startAt = Date.now() + 1_500;
    const failures = (await Promise.all(Array.from({ length: 8 }, () => open(root, startAt)))).filter((error) => error !== null);
    assert.deepEqual(failures, []);
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.new-')), [], 'no draft is left');
    const db = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    db.close();
  }
});

test('a draft a dead process left is removed; one that may still be in use is not', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-fresh-stale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['.global.db.new-dead', '.global.db.new-dead-wal', '.global.db.new-live', 'global.db.bak.1']) writeFileSync(path.join(root, name), 'x');
  const old = new Date(Date.now() - 120_000);
  for (const name of ['.global.db.new-dead', '.global.db.new-dead-wal', 'global.db.bak.1']) utimesSync(path.join(root, name), old, old);
  assert.equal(await open(root, 0), null);
  // Mutation: remove by name only -> the live draft goes too, red.
  assert.deepEqual(readdirSync(root).filter((name) => !/^global\.db(-wal|-shm)?$/.test(name)).sort(), ['.global.db.new-live', 'global.db.bak.1']);
});
