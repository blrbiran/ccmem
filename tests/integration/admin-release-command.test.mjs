import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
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
  writeFileSync(path.join(root, 'scripts', 'hook.mjs'), '// hook\n');
  writeFileSync(path.join(root, 'scripts', 'daemon', 'main.mjs'), '// daemon\n');
  writeFileSync(path.join(root, 'bin', 'ccmem'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(path.join(root, 'hooks', 'hooks.json'), '{}\n');
  writeFileSync(path.join(root, 'commands', 'save.md'), '# save\n');
  mkdirSync(path.join(root, '.claude-plugin'));
  writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'package-lock.json'), '{}\n');
  writeFileSync(path.join(root, 'package.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'config.default.json'), '{}\n');
  for (const agent of ['omp', 'pi']) {
    mkdirSync(path.join(root, 'integrations', agent), { recursive: true });
    writeFileSync(path.join(root, 'integrations', agent, 'ccmem-extension.ts'), `// ${agent}\n`);
  }
  return root;
}

// #686: the OMP and Pi loaders import integrations/ through <dataRoot>/current, so a tree without it cannot be built.
// mutation: drop 'integrations' from SOURCE_DIRS / the required files -> the build succeeds, red
test('build refuses a source without integrations/ before publication', async () => {
  freshRoot('no-integrations');
  const source = sourceTree();
  rmSync(path.join(source, 'integrations', 'pi'), { recursive: true });
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_009_000, label: 'noint' }), /release-incomplete:integrations\/pi\/ccmem-extension\.ts/);
  assert.deepEqual(await cmdAdminReleaseList(), []);
});

test('release build snapshots the runnable tree with a build-info and a manifest', async () => {
  const source = sourceTree();
  const built = await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_000_000, label: 'test' });
  assert.match(built.id, /^2027-.*-test$/);
  assert.deepEqual(built.missing, []);
  const info = JSON.parse(readFileSync(path.join(built.dir, 'build-info.json'), 'utf8'));
  assert.equal(info.schema, 'ccmem-build-info-v1');
  assert.equal(info.id, built.id);
  assert.equal(info.commit, 'unknown');
  // The manifest names every copied file, and not build-info.json itself (written after the walk).
  assert.equal(Object.keys(info.files).includes('scripts/daemon/main.mjs'), true);
  assert.equal(Object.keys(info.files).includes('build-info.json'), false);
  assert.equal(info.dependencyClosure.nodeModules, 'not-bundled');
  assert.equal(lstatSync(built.dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(path.join(built.dir, 'bin', 'ccmem')).mode & 0o777, 0o700);
  assert.equal(lstatSync(path.join(built.dir, 'build-info.json')).mode & 0o777, 0o600);
});

// Spec 2026-12-21-path-launcher-follows-current-design.md §9 B1: a PATH call runs `current`, so `release build` takes
// its source from the tree the call reached (CCMEM_INVOKED_ROOT), and never re-snapshots a release.
test('release build refuses a source inside the releases directory, and the CLI builds the invoked tree', async () => {
  freshRoot('build-source');
  const source = sourceTree();
  const first = await cmdAdminReleaseBuild({ repoRoot: source, now: 1_800_000_010_000, label: 'one' });
  // mutation: drop the releases-directory check -> a second release copied from the first, red
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: first.dir, now: 1_800_000_011_000, label: 'two' }), /release-build-source-is-a-release:/);
  const other = sourceTree();
  writeFileSync(path.join(other, 'scripts', 'cli.mjs'), '// other cli\n');
  const run = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', 'build', '--label', 'invoked'],
    { env: { ...process.env, CCMEM_INVOKED_ROOT: other }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const built = (await cmdAdminReleaseList()).find((entry) => entry.id.endsWith('-invoked'));
  // mutation: ignore CCMEM_INVOKED_ROOT in cli.mjs -> the build copies this checkout, red
  assert.equal(readFileSync(path.join(built.dir ?? path.join(process.env.CCMEM_DATA_ROOT, 'releases', built.id), 'scripts', 'cli.mjs'), 'utf8'), '// other cli\n');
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

const FIXED_NOW = Date.parse('2027-01-01T00:00:00.000Z');
const FIXED_ID = '2027-01-01T00-00-00-000Z';

function releaseRoot(name) {
  const root = path.join(freshRoot(name), 'releases');
  mkdirSync(root, { mode: 0o700 });
  return root;
}

for (const [name, prepare, preserved] of [
  ['empty', dir => mkdirSync(dir), dir => assert.deepEqual(readdirSync(dir), [])],
  ['partial', dir => { mkdirSync(dir); writeFileSync(path.join(dir, 'old'), 'keep'); }, dir => {
    assert.deepEqual(readdirSync(dir), ['old']);
    assert.equal(readFileSync(path.join(dir, 'old'), 'utf8'), 'keep');
  }],
  ['file', dir => writeFileSync(dir, 'keep'), dir => assert.equal(readFileSync(dir, 'utf8'), 'keep')],
  ['dangling', dir => symlinkSync('absent', dir), dir => assert.equal(readlinkSync(dir), 'absent')]
]) {
  test(`build does not replace an occupied ID (${name})`, async () => {
    const root = releaseRoot(name);
    const dir = path.join(root, FIXED_ID);
    prepare(dir);
    const before = lstatSync(dir);
    await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-exists/);
    preserved(dir);
    assert.equal(lstatSync(dir).ino, before.ino);
    assert.deepEqual(readdirSync(root), [FIXED_ID]);
  });
}

test('two separate ccmem publishers cannot both succeed on one ID', async () => {
  const root = releaseRoot('concurrent');
  const moduleUrl = new URL('../../scripts/lib/admin/release.mjs', import.meta.url).href;
  const run = repoRoot => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
    `import { cmdAdminReleaseBuild } from ${JSON.stringify(moduleUrl)}; await cmdAdminReleaseBuild({ repoRoot: process.argv[1], now: ${FIXED_NOW} });`, repoRoot]);
  const results = await Promise.allSettled([run(sourceTree()), run(sourceTree())]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find(r => r.status === 'rejected').reason.stderr, /release-(busy|exists)/);
  assert.deepEqual(readdirSync(root), [FIXED_ID]);
  assert.deepEqual((await cmdAdminReleaseShow(FIXED_ID, { verify: true })).mismatched, []);
});

test('abandoned claims and stages are hidden and never reclaimed', async () => {
  const root = releaseRoot('stale');
  const claim = `.claim-${FIXED_ID}`;
  mkdirSync(path.join(root, claim));
  mkdirSync(path.join(root, '.stage-stale'));
  assert.deepEqual(await cmdAdminReleaseList(), []);
  await assert.rejects(cmdAdminReleaseShow(claim), /release-build-info-invalid/);
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-busy/);
  assert.deepEqual(readdirSync(root).sort(), [claim, '.stage-stale']);
});

test('a build does not write through a symlinked release root', async () => {
  const parent = freshRoot('symlink');
  const target = path.join(parent, 'other');
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, path.join(parent, 'releases'));
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-root-unsafe/);
  assert.deepEqual(readdirSync(target), []);
});

test('an existing public release root is read-only to the publisher, not chmodded', async () => {
  const root = releaseRoot('public');
  chmodSync(root, 0o755);
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-root-unsafe/);
  assert.equal(lstatSync(root).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(root), []);
});

test('list refuses a writable release root without repairing its permissions', async () => {
  const root = releaseRoot('writable');
  chmodSync(root, 0o770);
  await assert.rejects(cmdAdminReleaseList(), /release-root-unsafe/);
  assert.equal(lstatSync(root).mode & 0o777, 0o770);
});

test('build refuses a release root not owned by this user', async () => {
  const root = releaseRoot('wrong-owner');
  const lstat = fsp.lstat;
  fsp.lstat = async (file, ...args) => {
    const entry = await lstat(file, ...args);
    if (file === root) entry.uid += 1;
    return entry;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-root-unsafe/);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    fsp.lstat = lstat;
    syncBuiltinESMExports();
  }
});

test('a target already present at the final lstat is not replaced', async () => {
  const root = releaseRoot('late-target');
  const target = path.join(root, FIXED_ID);
  let ino;
  const writeFile = fsp.writeFile;
  fsp.writeFile = async (file, ...args) => {
    await writeFile(file, ...args);
    if (path.basename(file) === 'build-info.json') {
      mkdirSync(target);
      ino = lstatSync(target).ino;
    }
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW }), /release-exists/);
    assert.ok(ino);
    assert.equal(lstatSync(target).ino, ino);
    assert.deepEqual(readdirSync(target), []);
    assert.deepEqual(readdirSync(root), [FIXED_ID]);
  } finally {
    fsp.writeFile = writeFile;
    syncBuiltinESMExports();
  }
});

test('failure before publication does not leave a final ID', async () => {
  const root = releaseRoot('incomplete');
  const source = sourceTree();
  rmSync(path.join(source, 'package-lock.json'));
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: source, now: FIXED_NOW }), /release-incomplete/);
  assert.deepEqual(readdirSync(root), []);
});

test('build refuses a source without the plugin hook entrypoint before publication', async () => {
  const root = releaseRoot('no-hook');
  const source = sourceTree();
  rmSync(path.join(source, 'scripts', 'hook.mjs'));
  await assert.rejects(cmdAdminReleaseBuild({ repoRoot: source, now: FIXED_NOW }), /release-incomplete:scripts\/hook\.mjs/);
  assert.deepEqual(readdirSync(root), []);
});

test('cleanup failure after publication retains the verified snapshot and reports residue', async () => {
  const root = releaseRoot('cleanup');
  const claim = path.join(root, `.claim-${FIXED_ID}`);
  const rmdir = fsp.rmdir;
  fsp.rmdir = (dir, ...args) => dir === claim ? Promise.reject(new Error('claim cleanup blocked')) : rmdir(dir, ...args);
  syncBuiltinESMExports();
  try {
    const built = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
    assert.match(built.cleanupWarning ?? '', /claim cleanup blocked/);
    assert.deepEqual((await cmdAdminReleaseShow(FIXED_ID, { verify: true })).mismatched, []);
    assert.equal(lstatSync(claim).isDirectory(), true);
  } finally {
    fsp.rmdir = rmdir;
    syncBuiltinESMExports();
  }
});

for (const [name, modify, expected] of [
  ['extra', dir => writeFileSync(path.join(dir, 'scripts', 'extra.mjs'), '// extra'), 'scripts/extra.mjs'],
  ['missing', dir => rmSync(path.join(dir, 'scripts', 'cli.mjs')), 'scripts/cli.mjs'],
  ['symlink', dir => {
    const file = path.join(dir, 'scripts', 'cli.mjs');
    const other = path.join(dir, '..', 'same-bytes');
    writeFileSync(other, readFileSync(file));
    rmSync(file);
    symlinkSync(other, file);
  }, 'scripts/cli.mjs'],
  ['hard link', dir => linkSync(path.join(dir, 'scripts', 'cli.mjs'), path.join(dir, '..', 'link')), 'scripts/cli.mjs'],
  ['nonexecutable bin', dir => chmodSync(path.join(dir, 'bin', 'ccmem'), 0o600), 'bin/ccmem']
]) {
  test(`exact release verification rejects ${name}`, async () => {
    freshRoot('verify');
    const { dir, id } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
    modify(dir);
    assert.deepEqual((await cmdAdminReleaseShow(id, { verify: true })).mismatched, [expected]);
  });
}

for (const [name, mutate] of [
  ['malformed JSON', text => text.slice(0, -2)],
  ['duplicate keys', (text, info) => text.replace(`  "id": "${info.id}",`, `  "id": "wrong",\n  "id": "${info.id}",`)],
  ['wrong ID', (_text, info) => JSON.stringify({ ...info, id: 'other' }, null, 2) + '\n'],
  ['array manifest', (_text, info) => JSON.stringify({ ...info, files: [] }, null, 2) + '\n'],
  ['unsafe path', (_text, info) => JSON.stringify({ ...info, files: { ...info.files, '../package.json': '0'.repeat(64) } }, null, 2) + '\n']
]) {
  test(`release metadata refuses ${name}`, async () => {
    freshRoot('metadata');
    const { dir, id } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
    const metadata = path.join(dir, 'build-info.json');
    const text = readFileSync(metadata, 'utf8');
    writeFileSync(metadata, mutate(text, JSON.parse(text)));
    await assert.rejects(cmdAdminReleaseShow(id, { verify: true }), /release-build-info-invalid/);
  });
}

test('a manifest path must match the actual spelling even on a case-folding filesystem', async () => {
  freshRoot('alias');
  const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
  const file = path.join(dir, 'build-info.json');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace('"scripts/cli.mjs"', '"scripts/CLI.mjs"'));
  assert.deepEqual((await cmdAdminReleaseShow(id, { verify: true })).mismatched, ['scripts/CLI.mjs', 'scripts/cli.mjs']);
});

for (const required of ['hooks/hooks.json', '.claude-plugin/plugin.json', 'scripts/hook.mjs']) {
  test(`validation requires ${required} even when payload and hashes otherwise agree`, async () => {
    freshRoot('required');
    const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
    const file = path.join(dir, 'build-info.json');
    const info = JSON.parse(readFileSync(file, 'utf8'));
    rmSync(path.join(dir, required));
    delete info.files[required];
    if (required.startsWith('.claude-plugin')) {
      const note = '.claude-plugin/other.json';
      const bytes = '{}\n';
      writeFileSync(path.join(dir, note), bytes);
      info.files[note] = createHash('sha256').update(bytes).digest('hex');
    }
    writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`);
    assert.ok((await cmdAdminReleaseShow(id, { verify: true })).mismatched.includes(required));
  });
}

test('verification follows the payload config under the release ID, not the diagnostic sourceRoot', async () => {
  const root = releaseRoot('config');
  const source = sourceTree();
  writeFileSync(path.join(source, 'config.json'), '{"localOnly":true}\n');
  const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: source, now: FIXED_NOW });
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
  const file = path.join(dir, 'build-info.json');
  const info = JSON.parse(readFileSync(file, 'utf8'));
  info.sourceRoot = path.join(root, 'absent-source');
  writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`);
  assert.deepEqual((await cmdAdminReleaseShow(id, { verify: true })).mismatched, []);
  writeFileSync(path.join(dir, 'config.default.json'), '{"modified":true}\n');
  assert.deepEqual((await cmdAdminReleaseShow(id, { verify: true })).mismatched, ['config.default.json']);
});

test('a complete v1 snapshot in an owned non-writable-to-others legacy root remains verifiable', async () => {
  const root = releaseRoot('legacy');
  chmodSync(root, 0o755);
  const dir = path.join(root, FIXED_ID);
  fs.cpSync(sourceTree(), dir, { recursive: true });
  const names = ['.claude-plugin/plugin.json', 'bin/ccmem', 'commands/save.md', 'config.default.json', 'hooks/hooks.json',
    'package-lock.json', 'package.json', 'scripts/cli.mjs', 'scripts/daemon/main.mjs', 'scripts/hook.mjs',
    // #686: a snapshot the OMP/Pi loaders can use through current must carry integrations/.
    'integrations/omp/ccmem-extension.ts', 'integrations/pi/ccmem-extension.ts'];
  const files = Object.fromEntries(names.map(name => {
    const file = path.join(dir, name);
    chmodSync(file, name === 'bin/ccmem' ? 0o755 : 0o644);
    return [name, createHash('sha256').update(readFileSync(file)).digest('hex')];
  }));
  const legacy = {
    schema: 'ccmem-build-info-v1', id: FIXED_ID, commit: 'a'.repeat(40), builtAt: '2027-01-01T00:00:00.000Z',
    node: 'v24.13.0', sourceRoot: '/old/checkout', missing: [],
    dependencyClosure: { packageLock: files['package-lock.json'], nodeModules: 'not-bundled' }, files
  };
  writeFileSync(path.join(dir, 'build-info.json'), `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
  assert.deepEqual((await cmdAdminReleaseShow(FIXED_ID, { verify: true })).mismatched, []);
  assert.deepEqual((await cmdAdminReleaseList()).map(row => row.id), [FIXED_ID]);
  assert.equal(lstatSync(root).mode & 0o777, 0o755);
});

test('release verification refuses a bin the OS marks non-executable despite its mode', async () => {
  freshRoot('noexec');
  const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
  const accessSync = fs.accessSync;
  fs.accessSync = (file, mode) => {
    if (file === path.join(dir, 'bin', 'ccmem') && mode === fs.constants.X_OK) throw new Error('execution denied');
    return accessSync(file, mode);
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await cmdAdminReleaseShow(id, { verify: true })).mismatched, ['bin/ccmem']);
  } finally {
    fs.accessSync = accessSync;
    syncBuiltinESMExports();
  }
});

test('release metadata rejects invalid UTF-8 rather than normalizing it on read', async () => {
  freshRoot('bad-utf8');
  const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
  const file = path.join(dir, 'build-info.json');
  const text = readFileSync(file, 'utf8');
  const info = { ...JSON.parse(text), sourceRoot: 'READ_ONLY_FIXTURE' };
  const [before, after] = JSON.stringify(info, null, 2).split('READ_ONLY_FIXTURE');
  writeFileSync(file, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(`${after}\n`)]));
  await assert.rejects(cmdAdminReleaseShow(id, { verify: true }), /release-build-info-invalid/);
});

test('metadata cannot present a release with both lock digests omitted', async () => {
  freshRoot('no-lock-digest');
  const { id, dir } = await cmdAdminReleaseBuild({ repoRoot: sourceTree(), now: FIXED_NOW });
  const file = path.join(dir, 'build-info.json');
  const info = JSON.parse(readFileSync(file, 'utf8'));
  delete info.files['package-lock.json'];
  delete info.dependencyClosure.packageLock;
  writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`);
  await assert.rejects(cmdAdminReleaseShow(id), /release-build-info-invalid/);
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
  const rows = JSON.parse(shown.stdout);
  assert.equal(rows.length, 1);
  const [row] = rows;
  writeFileSync(path.join(cliRoot, 'releases', row.id, 'scripts', 'unlisted.mjs'), '// extra\n');
  const rejected = run('release', 'show', row.id, '--verify', '--json');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(rejected.stderr, '');
  assert.equal(rejected.stdout, `${JSON.stringify({ ...JSON.parse(run('release', 'show', row.id, '--json').stdout), mismatched: ['scripts/unlisted.mjs'] }, null, 2)}\n`);
  const unknown = run('release', 'bogus');
  assert.equal(unknown.status, 64);
  const backup = run('store', 'backup');
  assert.equal(backup.status, 0, backup.stderr);
  assert.match(backup.stdout, /store backup .*\.bak\.\d+ /);
});

test('release JSON reads emit JSON errors on invalid arguments and failed loads', (t) => {
  const root = path.join(freshRoot('json-errors'), 'missing');
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', CLI, 'admin', 'release', ...args], {
    cwd: path.dirname(root), env: { ...process.env, CCMEM_DATA_ROOT: root }, encoding: 'utf8', timeout: 20_000
  });
  for (const [args, status, pattern] of [
    [['show', '--json', '--verify'], 64, /release show.*id/],
    [['list', '--json', '--verify'], 64, /--verify/],
    [['status', '--json', 'surplus'], 64, /surplus/],
    [['show', 'absent-release', '--json'], 1, /release-build-info-invalid:absent-release/]
  ]) {
    const out = run(...args);
    assert.ifError(out.error);
    assert.equal(out.status, status, out.stderr);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.status, status === 64 ? 'invalid_arguments' : 'failed');
    assert.match(payload.error, pattern);
    assert.equal(fs.existsSync(root), false);
  }
  mkdirSync(root, { mode: 0o700 });
  symlinkSync('missing-target', path.join(root, 'releases'));
  const failedList = run('list', '--json');
  assert.equal(failedList.status, 1, failedList.stderr);
  assert.match(JSON.parse(failedList.stdout).error, /release-root-unsafe/);
  assert.equal(readlinkSync(path.join(root, 'releases')), 'missing-target');
});
