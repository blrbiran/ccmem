import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #662: `ccmem admin db-stats` adds a read-only backup inventory. It reuses the numeric name predicate
// migration rotation uses, calls other `.bak*` copies observations, and reports `-wal`/`-shm` next to a
// backup separately. It never probes, repairs or prunes, and it never follows a symlink or counts a
// directory as bytes. Own temp store; no real model, no real user data.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-db-stats-backups-cli-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb, getDbPath } = await import('../../scripts/lib/db.mjs');
const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot };
const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'db-stats', ...args], { cwd: dataRoot, env, encoding: 'utf8' });
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const db = openDb();
db.close();
const dbPath = getDbPath();
const write = (name, bytes) => writeFileSync(path.join(dataRoot, name), Buffer.alloc(bytes, 7));
write('global.db.bak.1000', 1000);
write('global.db.bak.2000', 2000);
write('global.db.bak.1500.partial', 1500);
write('global.db.bak', 10);
write('global.db.bak.notes', 20);
write('global.db.bak-2026-01-01', 30);
write('global.db.bak.1000-wal', 40);
write('global.db.bak.1000-shm', 50);
const outside = path.join(dataRoot, 'outside');
mkdirSync(outside);
writeFileSync(path.join(outside, 'target.bin'), Buffer.alloc(4000, 9));
symlinkSync(path.join(outside, 'target.bin'), path.join(dataRoot, 'global.db.bak.3000'));
const directory = path.join(dataRoot, 'global.db.bak.4000');
mkdirSync(directory);
writeFileSync(path.join(directory, 'inside.bin'), Buffer.alloc(5000, 9));

const watched = [
  dbPath, `${dbPath}-wal`,
  'global.db.bak.1000', 'global.db.bak.2000', 'global.db.bak.1500.partial',
  'global.db.bak', 'global.db.bak.notes', 'global.db.bak-2026-01-01',
  'global.db.bak.1000-wal', 'global.db.bak.1000-shm'
].map((name) => (path.isAbsolute(name) ? name : path.join(dataRoot, name)));
const snapshot = (file) => {
  const entry = lstatSync(file);
  return { digest: digest(file), size: entry.size, mode: entry.mode, mtimeMs: entry.mtimeMs };
};

test('db-stats --json separates the backup observations (#662)', () => {
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout);
  // mutation: count every `.bak*` name as migration-pattern -> other copies join the bucket, red
  assert.deepEqual(stats.backups, {
    state: 'listed',
    reason: null,
    migration: { files: 2, bytes: 3000 },
    other: { files: 4, bytes: 1560 },
    sidecars: { files: 2, bytes: 90 },
    excluded: { symlink: 1, directory: 1, unmeasured: 0 }
  });
  // mutation: replace this with `{ prunable: ... }` -> retention integrity-checks and ranks separately, red
  assert.equal('prunable' in stats.backups, false);
  assert.match(result.stdout, /"backups": \{/);
});

test('the human summary says the inventory is read-only and retention is separate (#662)', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^backups: 2 migration-pattern \(3000 bytes\), 4 other \(1560 bytes\), 2 sidecars \(90 bytes\).*1 symlink, 1 directory.*retention is separate$/m);
});

test('db-stats writes no backup, sidecar, or symlink target (#662)', () => {
  // The live `-shm` may change during a read. Compare the live DB/WAL and backup files for mutation;
  // unchanged snapshots do not prove that the files were never opened.
  const before = watched.map((file) => { try { return snapshot(file); } catch { return null; } });
  const outsideBefore = digest(path.join(outside, 'target.bin'));
  assert.equal(run().status, 0);
  assert.deepEqual(watched.map((file) => { try { return snapshot(file); } catch { return null; } }), before);
  assert.equal(digest(path.join(outside, 'target.bin')), outsideBefore);
  assert.equal(lstatSync(path.join(dataRoot, 'global.db.bak.3000')).isSymbolicLink(), true);
  assert.equal(lstatSync(directory).isDirectory(), true);
});

test('a missing store is still the existing error, not an inventory claim (#662)', () => {
  const missing = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'db-stats', '--json'], {
    cwd: dataRoot,
    env: { ...env, CCMEM_DATA_ROOT: path.join(dataRoot, 'missing-root') },
    encoding: 'utf8'
  });
  // mutation: report an empty inventory for a store that is not there -> exit 0 and a "listed" object, red
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no database at /);
});
