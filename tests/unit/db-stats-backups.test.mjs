import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #662: `db-stats` reports adjacent backups as a read-only inventory. It must reuse the numeric name
// predicate migration rotation already uses, keep numeric migration snapshots apart from other copies,
// report `-wal`/`-shm` next to a backup as a separate observation, and never follow a symlink or treat a
// directory as backup bytes. When it cannot look, it says so instead of reporting zero.
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-db-stats-backups-'));
const home = path.join(root, 'home');
mkdirSync(home, { mode: 0o700 });
process.env.HOME = home;
process.env.CCMEM_DATA_ROOT = root;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(root, { recursive: true, force: true }));

const { inventoryBackups, formatDbStats } = await import('../../scripts/lib/admin/db-stats.mjs');
const { listMigrationBackups } = await import('../../scripts/lib/db.mjs');

const dbPath = path.join(root, 'global.db');
const write = (name, bytes) => writeFileSync(path.join(root, name), 'x'.repeat(bytes));

write('global.db', 10);
write('global.db-wal', 5);
write('global.db-shm', 6);
write('global.db.bak.100', 100);
write('global.db.bak.200', 200);
write('global.db.bak.150.partial', 150);
write('global.db.bak', 10);
write('global.db.bak.notes', 20);
write('global.db.bak-2026-01-01', 30);
write('global.db.bak.100-wal', 7);
write('global.db.bak.100-shm', 8);
write('global.db.bak-wal', 9);
write('global.db.bak.notes-shm', 11);
write('.global.db.backup-unfinished.partial', 12);
write('global.db.bakery', 13);
write('global.db.bakery-wal', 14);
write('other.db.bak.100', 15);

test('inventoryBackups counts numeric migration snapshots apart from other copies and sidecars (#662)', () => {
  const inventory = inventoryBackups(dbPath);
  assert.equal(inventory.state, 'listed');
  assert.equal(inventory.reason, null);
  // mutation: classify every `.bak.*` name as a migration backup -> other copies inflate this bucket, red
  assert.deepEqual(inventory.migration, { files: 2, bytes: 300 });
  // `.bak`, `.bak.notes`, `.bak-2026-01-01`, `.bak.150.partial`: other names, never migration
  assert.deepEqual(inventory.other, { files: 4, bytes: 210 });
  // sidecars are counted beside the backups, not added to their bytes
  assert.deepEqual(inventory.sidecars, { files: 4, bytes: 35 });
  assert.deepEqual(inventory.excluded, { symlink: 0, directory: 0, unmeasured: 0 });
  // the live store and its -wal/-shm are not backups; the interrupted snapshot is not one either
  assert.doesNotMatch(JSON.stringify(inventory), /backup-unfinished/);

  // mutation: write a second numeric matcher in db-stats -> a name the rotation lists but the inventory
  // does not (or the reverse) makes this red.
  assert.deepEqual(
    inventory.migration,
    { files: listMigrationBackups(dbPath).length, bytes: listMigrationBackups(dbPath).reduce((sum, row) => sum + lstatSync(row.path).size, 0) }
  );
  // deterministic: aggregation order cannot leak readdir order
  assert.deepEqual(inventoryBackups(dbPath), inventory);
});

test('inventoryBackups never stats the replacement-character alias of an invalid UTF-8 name (#662)', () => {
  const dir = path.join(root, 'raw-names');
  mkdirSync(dir);
  const valid = path.join(dir, 'global.db.bak.�');
  writeFileSync(valid, 'valid');
  // macOS may reject malformed name bytes. Emulate readdir's encoding behavior, and lstat the real file.
  const names = [Buffer.from('global.db.bak.�'), Buffer.concat([Buffer.from('global.db.bak.'), Buffer.from([0xff])]), Buffer.from([0xff])];
  const lookedUp = [];
  const inventory = inventoryBackups(path.join(dir, 'global.db'), {
    readdir: (_dir, options) => options?.encoding === 'buffer' ? names : names.map((name) => name.toString('utf8')),
    lstat: (file) => { lookedUp.push(file); return lstatSync(file); }
  });
  assert.deepEqual(inventory.other, { files: 1, bytes: 5 });
  assert.deepEqual(inventory.excluded, { symlink: 0, directory: 0, unmeasured: 1 });
  assert.deepEqual(lookedUp, [valid]);
});

test('inventoryBackups never follows a symlink or counts a directory as backup bytes (#662)', () => {
  const outside = path.join(root, 'outside');
  mkdirSync(outside);
  const target = path.join(outside, 'target.bin');
  writeFileSync(target, Buffer.alloc(5000));
  symlinkSync(target, path.join(root, 'global.db.bak.300'));
  const directory = path.join(root, 'global.db.bak.400');
  mkdirSync(directory);
  writeFileSync(path.join(directory, 'inside.bin'), Buffer.alloc(9000));
  write('global.db.bak.500', 5);

  const inventory = inventoryBackups(dbPath);
  // mutation: use statSync instead of lstatSync -> 5000 bytes of the target join this bucket, red
  assert.deepEqual(inventory.migration, { files: 3, bytes: 305 });
  // mutation: recurse into a directory named like a backup -> 9000 more bytes, red
  assert.deepEqual(inventory.excluded, { symlink: 1, directory: 1, unmeasured: 0 });
  assert.equal(lstatSync(target).size, 5000, 'the symlink target size is unchanged');
  assert.equal(lstatSync(path.join(directory, 'inside.bin')).size, 9000);
});

test('inventoryBackups reports a missing directory instead of inventing zero counts (#662)', () => {
  const missing = path.join(root, 'not-there', 'global.db');
  assert.deepEqual(inventoryBackups(missing), {
    state: 'missing',
    reason: 'directory-missing',
    migration: null,
    other: null,
    sidecars: null,
    excluded: null
  });
});

test('inventoryBackups reports a directory it cannot read as skipped, never as empty (#662)', () => {
  const unreadable = path.join(root, 'unreadable');
  mkdirSync(unreadable);
  const inventory = inventoryBackups(path.join(unreadable, 'global.db'), {
    readdir(dir) { const error = new Error(`EACCES: permission denied, scandir '${dir}'`); error.code = 'EACCES'; throw error; }
  });
  // mutation: swallow the readdir error and return the zero buckets -> state "listed", red
  assert.deepEqual(inventory, {
    state: 'skipped',
    reason: 'directory-unreadable',
    migration: null,
    other: null,
    sidecars: null,
    excluded: null
  });
});

test('inventoryBackups skips a linked store directory (#662)', () => {
  const link = path.join(root, 'linked-store');
  symlinkSync(root, link);
  assert.deepEqual(inventoryBackups(path.join(link, 'global.db')), {
    state: 'skipped',
    reason: 'directory-symlink',
    migration: null,
    other: null,
    sidecars: null,
    excluded: null
  });
});

test('inventoryBackups counts a name that disappears before lstat as unmeasured, not as bytes (#662)', () => {
  const vanished = path.join(root, 'vanishing');
  mkdirSync(vanished);
  writeFileSync(path.join(vanished, 'global.db.bak.600'), 'x'.repeat(99));
  const inventory = inventoryBackups(path.join(vanished, 'global.db'), {
    lstat: () => { const error = new Error('gone'); error.code = 'ENOENT'; throw error; }
  });
  assert.deepEqual(inventory.migration, { files: 0, bytes: 0 });
  assert.deepEqual(inventory.excluded, { symlink: 0, directory: 0, unmeasured: 1 });
});

const stats = (backups) => ({
  path: '/store/global.db',
  file_bytes: 10,
  wal_bytes: null,
  page_size: 4096,
  page_count: 1,
  free_pages: 0,
  dbstat: true,
  tables: [],
  audit_top_actions: [],
  backups
});

test('the human summary tells "none", "missing", and "skipped" apart (#662)', () => {
  const listed = formatDbStats(stats({ state: 'listed', reason: null, migration: { files: 0, bytes: 0 }, other: { files: 0, bytes: 0 }, sidecars: { files: 0, bytes: 0 }, excluded: { symlink: 0, directory: 0, unmeasured: 0 } }));
  assert.match(listed, /^backups: none listed; read-only, retention is separate$/m);
  const missing = formatDbStats(stats({ state: 'missing', reason: 'directory-missing', migration: null, other: null, sidecars: null, excluded: null }));
  assert.match(missing, /^backups: not listed \(directory missing\); no inventory inferred$/m);
  const skipped = formatDbStats(stats({ state: 'skipped', reason: 'directory-unreadable', migration: null, other: null, sidecars: null, excluded: null }));
  assert.match(skipped, /^backups: not listed \(directory unreadable\); no safe inference$/m);
  const excluded = formatDbStats(stats({ state: 'listed', reason: null, migration: { files: 1, bytes: 0 }, other: { files: 0, bytes: 0 }, sidecars: { files: 0, bytes: 0 }, excluded: { symlink: 1, directory: 1, unmeasured: 2 } }));
  assert.match(excluded, /1 migration-pattern \(0 bytes\).*1 symlink, 1 directory, 2 unmeasured/m);
  const skippedEntries = formatDbStats(stats({ state: 'listed', reason: null, migration: { files: 0, bytes: 0 }, other: { files: 0, bytes: 0 }, sidecars: { files: 0, bytes: 0 }, excluded: { symlink: 0, directory: 0, unmeasured: 1 } }));
  assert.match(skippedEntries, /0 migration-pattern \(0 bytes\).*1 unmeasured/m);
});
