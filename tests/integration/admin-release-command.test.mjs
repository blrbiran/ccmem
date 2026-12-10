import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #644 S11-2 (master spec 2026-12-07 §9.16.D): ccmem is loaded from a working-tree symlink and had no previous
// deployment to roll back to. `release build` snapshots the runnable tree with a build-info and a per-file manifest;
// `release show --verify` re-hashes it; `store backup` writes a VACUUM INTO snapshot. Own temp data root and source tree.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-release-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

// A test that asserts an empty store gets its own root; getDataRoot() reads the env on every call.
const extraRoots = [];
test.after(() => { for (const root of extraRoots) rmSync(root, { recursive: true, force: true }); });
function freshRoot(name) {
  const root = mkdtempSync(path.join(tmpdir(), `ccmem-release-${name}-`));
  extraRoots.push(root);
  process.env.CCMEM_DATA_ROOT = root;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  return root;
}

const { cmdAdminReleaseBuild, cmdAdminReleaseList, cmdAdminReleaseShow, cmdAdminStoreBackup } = await import('../../scripts/lib/admin/release.mjs');
const { openDb, getDbPath, getSchemaVersion } = await import('../../scripts/lib/db.mjs');

function sourceTree() {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-release-src-'));
  mkdirSync(path.join(root, 'scripts', 'daemon'), { recursive: true });
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'hooks'), { recursive: true });
  mkdirSync(path.join(root, 'commands'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'cli.mjs'), '// cli\n');
  writeFileSync(path.join(root, 'scripts', 'daemon', 'main.mjs'), '// daemon\n');
  writeFileSync(path.join(root, 'bin', 'ccmem'), '#!/bin/sh\n');
  writeFileSync(path.join(root, 'hooks', 'hook.json'), '{}\n');
  writeFileSync(path.join(root, 'commands', 'save.md'), '# save\n');
  writeFileSync(path.join(root, 'package.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'config.default.json'), '{}\n');
  return root;
}

test('release build snapshots the runnable tree with a build-info and a manifest', async () => {
  const source = sourceTree();
  const built = await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_000_000, label: 'test' });
  assert.match(built.id, /^2027-.*-test$/);
  assert.equal(built.missing.includes('package-lock.json'), true);
  const info = JSON.parse(readFileSync(path.join(built.dir, 'build-info.json'), 'utf8'));
  assert.equal(info.schema, 'ccmem-build-info-v1');
  assert.equal(info.id, built.id);
  assert.equal(info.commit, 'unknown');
  // The manifest names every copied file, and not build-info.json itself (written after the walk).
  assert.equal(Object.keys(info.files).includes('scripts/daemon/main.mjs'), true);
  assert.equal(Object.keys(info.files).includes('build-info.json'), false);
  assert.equal(info.dependencyClosure.nodeModules, 'not-bundled');
});

test('release show --verify reports the files that changed since the build', async () => {
  const source = sourceTree();
  const built = await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_001_000 });
  assert.deepEqual((await cmdAdminReleaseShow(built.id, { verify: true })).mismatched, []);
  // mutation: skip the re-hash -> this list stays empty and the criterion is red
  writeFileSync(path.join(built.dir, 'scripts', 'cli.mjs'), '// tampered\n');
  assert.deepEqual((await cmdAdminReleaseShow(built.id, { verify: true })).mismatched, ['scripts/cli.mjs']);
});

test('release list reports built releases newest-last, and an empty store has none', async () => {
  freshRoot('list');
  assert.deepEqual(await cmdAdminReleaseList(), []);
  const source = sourceTree();
  await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_002_000, label: 'a' });
  await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_003_000, label: 'b' });
  const rows = await cmdAdminReleaseList();
  assert.equal(rows.length, 2);
  assert.match(rows[0].id, /-a$/);
  assert.match(rows[1].id, /-b$/);
});

test('store backup writes a VACUUM INTO snapshot beside global.db and refuses to overwrite it', async () => {
  const db = openDb();
  try {
    const first = await cmdAdminStoreBackup(db, { dbPath: getDbPath(), now: 1_800_000_004_000 });
    assert.equal(first.path, `${getDbPath()}.bak.1800000004000`);
    assert.ok(first.bytes > 0);
    const copy = new (await import('node:sqlite')).DatabaseSync(first.path, { readOnly: true });
    try {
      assert.equal(getSchemaVersion(copy), getSchemaVersion(db));
    } finally {
      copy.close();
    }
    await assert.rejects(cmdAdminStoreBackup(db, { dbPath: getDbPath(), now: 1_800_000_004_000 }), /store-backup-exists/);
  } finally {
    db.close();
  }
});

test('the CLI wires admin release and admin store backup', () => {
  // Its own data root: the module tests above already built releases under `dataRoot`.
  const cliRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-release-cli-'));
  test.after(() => rmSync(cliRoot, { recursive: true, force: true }));
  writeFileSync(path.join(cliRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: cliRoot };
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', ...args], { cwd: cliRoot, env, encoding: 'utf8' });
  const list = run('release', 'list', '--json');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  const build = run('release', 'build', '--label', 'cli');
  assert.equal(build.status, 0, build.stderr);
  assert.match(build.stdout, /release .*cli built at /);
  const shown = run('release', 'list', '--json');
  assert.equal(JSON.parse(shown.stdout).length, 1);
  const unknown = run('release', 'bogus');
  assert.equal(unknown.status, 64);
  const backup = run('store', 'backup');
  assert.equal(backup.status, 0, backup.stderr);
  assert.match(backup.stdout, /store backup .*\.bak\.\d+ /);
});