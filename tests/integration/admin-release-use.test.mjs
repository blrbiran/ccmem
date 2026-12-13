import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #644 S11-2b (spec 2026-12-10-release-use-design.md): release use switches the plugin link, the bin link and the daemon
// plist to a built release; release rollback restores the recorded previous deployment. Every path is env-redirected to
// a temp dir and launchctl is a fake that records its args -- no criterion touches the live daemon, ~/.claude or
// /usr/local/bin.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-release-use-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { cmdAdminReleaseBuild } = await import('../../scripts/lib/admin/release.mjs');

function sourceTree(marker) {
  const root = mkdtempSync(path.join(dataRoot, `ccmem-release-src-${marker}-`));
  const dir = name => mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
  const file = (name, content, mode = 0o600) => writeFileSync(path.join(root, name), content, { mode });
  for (const name of ['scripts/daemon', 'bin', 'hooks', 'commands', '.claude-plugin']) dir(name);
  file('scripts/cli.mjs', `// cli ${marker}\n`);
  file('scripts/hook.mjs', `// hook ${marker}\n`);
  file('scripts/daemon/main.mjs', `// daemon ${marker}\n`);
  file('bin/ccmem', '#!/bin/sh\n', 0o700);
  file('hooks/hooks.json', '{}\n');
  file('commands/save.md', '# save\n');
  file('.claude-plugin/plugin.json', '{"name":"ccmem"}\n');
  file('package.json', '{"name":"ccmem"}\n');
  file('package-lock.json', '{}\n');
  file('config.default.json', '{}\n');
  return root;
}

function plistText(mainPath, store = dataRoot) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>--no-warnings</string>
    <string>--experimental-sqlite</string>
    <string>${mainPath}</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>CCMEM_DATA_ROOT</key><string>${store}</string>
  </dict>
</dict></plist>
`;
}

function world(store = dataRoot) {
  const checkout = mkdtempSync(path.join(store, 'checkout-'));
  mkdirSync(path.join(checkout, 'bin'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(checkout, 'bin', 'ccmem'), '#!/bin/sh\n', { mode: 0o700 });
  mkdirSync(path.join(checkout, 'scripts', 'daemon'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(checkout, 'scripts', 'daemon', 'main.mjs'), '// checkout\n', { mode: 0o600 });

  const pluginDir = mkdtempSync(path.join(store, 'plugin-'));
  const pluginLink = path.join(pluginDir, 'ccmem');
  symlinkSync(checkout, pluginLink);
  const binDir = mkdtempSync(path.join(store, 'bin-'));
  const binLink = path.join(binDir, 'ccmem');
  symlinkSync(path.join(checkout, 'bin', 'ccmem'), binLink);
  const laDir = mkdtempSync(path.join(store, 'launchagent-'));
  const plist = path.join(laDir, 'com.ccmem.daemon.plist');
  writeFileSync(plist, plistText(path.join(checkout, 'scripts', 'daemon', 'main.mjs'), store), { mode: 0o600 });

  const log = path.join(laDir, 'launchctl.log');
  const fakeCtl = path.join(laDir, 'fake-launchctl');
  writeFileSync(fakeCtl, '#!/bin/sh\numask 077\nprintf \'%s\\n\' "$*" >> "${0%/*}/launchctl.log"\n', { mode: 0o700 });

  const env = {
    ...process.env,
    CCMEM_TEST_MODE: '1',
    CCMEM_DATA_ROOT: store,
    CCMEM_PLUGIN_LINK: pluginLink,
    CCMEM_BIN_LINK: binLink,
    CCMEM_LAUNCHAGENT_DIR: laDir,
    CCMEM_LAUNCHCTL_BIN: fakeCtl
  };
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', ...args], { cwd: store, env, encoding: 'utf8' });
  return { checkout, pluginLink, binLink, plist, log, env, run };
}

test('use B then rollback returns plugin, bin and plist to A (A->B->A drill)', async () => {
  const w = world();
  const a = await cmdAdminReleaseBuild({ repoRoot: sourceTree('A'), now: 1_900_000_000_000, label: 'a' });
  const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('B'), now: 1_900_000_001_000, label: 'b' });

  const used = w.run('use', b.id, '--restart');
  assert.equal(used.status, 0, used.stderr);
  assert.equal(readlinkSync(w.pluginLink), b.dir);
  assert.equal(readlinkSync(w.binLink), path.join(b.dir, 'bin', 'ccmem'));
  const inUse = readFileSync(w.plist, 'utf8');
  assert.match(inUse, new RegExp(`<string>${b.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/scripts/daemon/main\\.mjs</string>`));
  assert.doesNotMatch(inUse, new RegExp(w.checkout.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // A plist change needs bootout + bootstrap (kickstart would restart the job with the old arguments).
  const reloadLines = readFileSync(w.log, 'utf8').trim().split('\n');
  assert.equal(reloadLines.length, 2);
  assert.match(reloadLines[0], /^bootout gui\/\d+ /);
  assert.match(reloadLines[1], /^bootstrap gui\/\d+ /);
  assert.match(reloadLines[1], new RegExp(w.plist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const rolled = w.run('rollback', '--restart');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(readlinkSync(w.pluginLink), w.checkout);
  assert.equal(readlinkSync(w.binLink), path.join(w.checkout, 'bin', 'ccmem'));
  assert.match(readFileSync(w.plist, 'utf8'), new RegExp(w.checkout.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(readFileSync(w.log, 'utf8').trim().split('\n').length, 4);
  // One-step rollback: a second rollback has nothing recorded.
  const twice = w.run('rollback');
  assert.notEqual(twice.status, 0);
  assert.match(twice.stderr, /release-no-previous/);
  // A built release is never deleted by a switch.
  assert.equal(readFileSync(path.join(b.dir, 'scripts', 'daemon', 'main.mjs'), 'utf8'), '// daemon B\n');
  assert.equal(readFileSync(path.join(a.dir, 'scripts', 'cli.mjs'), 'utf8'), '// cli A\n');
});

test('use refuses an invalid release and changes nothing', async () => {
  const w = world();
  const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('B'), now: 1_900_000_002_000, label: 'b' });
  // mutation: skip the manifest re-hash -> the tampered release is used, red
  writeFileSync(path.join(b.dir, 'scripts', 'cli.mjs'), '// tampered\n');
  const r = w.run('use', b.id);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /release-invalid/);
  assert.equal(readlinkSync(w.pluginLink), w.checkout);
  assert.equal(readlinkSync(w.binLink), path.join(w.checkout, 'bin', 'ccmem'));
});

test('use refuses a plist that names zero or two daemon mains', async () => {
  const w = world();
  const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('B'), now: 1_900_000_003_000, label: 'b' });
  writeFileSync(w.plist, plistText('/nowhere/elsewhere.mjs'));
  const zero = w.run('use', b.id);
  assert.notEqual(zero.status, 0);
  assert.match(zero.stderr, /release-plist-ambiguous:0/);
  writeFileSync(w.plist, `${plistText('/one/scripts/daemon/main.mjs')}${plistText('/two/scripts/daemon/main.mjs')}`);
  const two = w.run('use', b.id);
  assert.notEqual(two.status, 0);
  assert.match(two.stderr, /release-plist-ambiguous:2/);
  assert.equal(readlinkSync(w.pluginLink), w.checkout);
});

for (const [label, name, modify, expected] of [
  ['c', 'an unlisted file', dir => writeFileSync(path.join(dir, 'scripts', 'unlisted.mjs'), '// not in manifest\n'), /release-invalid/],
  ['no-hook', 'a hook missing from both the payload and manifest', dir => {
    const file = path.join(dir, 'build-info.json');
    const info = JSON.parse(readFileSync(file, 'utf8'));
    rmSync(path.join(dir, 'scripts', 'hook.mjs'));
    delete info.files['scripts/hook.mjs'];
    writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`);
  }, /release-invalid:.*:scripts\/hook\.mjs/]
]) {
  test(`use refuses ${name} before changing links, plist, state, backups or restart log`, async () => {
    const w = world();
    const c = await cmdAdminReleaseBuild({ repoRoot: sourceTree('C'), now: 1_900_000_005_000, label });
    modify(c.dir);
    const previousPlist = readFileSync(w.plist, 'utf8');
    const backupDir = path.join(dataRoot, 'release-backups');
    const backups = () => existsSync(backupDir) ? readdirSync(backupDir).sort() : null;
    const previousBackups = backups();
    const r = w.run('use', c.id, '--restart');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, expected);
    assert.equal(readlinkSync(w.pluginLink), w.checkout);
    assert.equal(readlinkSync(w.binLink), path.join(w.checkout, 'bin', 'ccmem'));
    assert.equal(readFileSync(w.plist, 'utf8'), previousPlist);
    assert.equal(existsSync(w.log), false);
    assert.deepEqual(backups(), previousBackups);
    assert.equal(existsSync(path.join(dataRoot, 'release-state.json')), false);
    assert.equal(existsSync(path.join(dataRoot, 'release-state.json.next')), false);
  });
}

test('test mode refuses the default installation paths before touching anything', async () => {
  const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('D'), now: 1_900_000_006_000, label: 'd' });
  const home = mkdtempSync(path.join(tmpdir(), 'ccmem-fake-home-'));
  const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot, HOME: home };
  delete env.CCMEM_PLUGIN_LINK;
  delete env.CCMEM_BIN_LINK;
  delete env.CCMEM_LAUNCHAGENT_DIR;
  const r = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', 'use', b.id], { cwd: dataRoot, env, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /release-use-real-path-refused/);
});
  test('use refuses a link path that is a real directory, not a symlink', async () => {
  const w = world();
  const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('B'), now: 1_900_000_004_000, label: 'b' });
  const realDir = mkdtempSync(path.join(tmpdir(), 'ccmem-real-dir-'));
  const r = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', 'use', b.id], {
    cwd: dataRoot,
    env: { ...w.env, CCMEM_PLUGIN_LINK: realDir },
    encoding: 'utf8'
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /release-link-not-symlink/);
});

async function preflightWorld() {
  const root = mkdtempSync(path.join(dataRoot, 'preflight-'));
  const w = world(root);
  w.env.HOME = mkdtempSync(path.join(root, 'home-'));
  const previous = process.env.CCMEM_DATA_ROOT;
  process.env.CCMEM_DATA_ROOT = root;
  try {
    const b = await cmdAdminReleaseBuild({ repoRoot: sourceTree('preflight'), now: 1_900_000_009_000, label: 'b' });
    return { ...w, root, b, state: path.join(root, 'release-state.json'), backups: path.join(root, 'release-backups') };
  } finally {
    process.env.CCMEM_DATA_ROOT = previous;
  }
}

function fileSnapshot(file) {
  const entry = lstatSync(file);
  const mode = entry.mode & 0o777;
  if (entry.isSymbolicLink()) return [mode, readlinkSync(file)];
  if (entry.isDirectory()) return [mode, (mode & 0o500) === 0o500 ? readdirSync(file).sort().map(name => [name, fileSnapshot(path.join(file, name))]) : null];
  return [mode, mode & 0o400 ? readFileSync(file) : null];
}

function assertPreflightRefused(w, args, reason, { secret } = {}) {
  const before = fileSnapshot(w.root);
  const result = w.run(...args, '--restart');
  assert.ok(isDeepStrictEqual(fileSnapshot(w.root), before), 'refusal must not publish backups/state, change routes, or call the supervisor');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, reason);
  if (secret) assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret), 'must not echo receipt values');
}

function assertRestrictedPreflight(w, args, reason, file, mode) {
  const before = fileSnapshot(w.root);
  const original = lstatSync(file).mode & 0o777;
  chmodSync(file, mode);
  try {
    assertPreflightRefused(w, args, reason);
    assert.equal(lstatSync(file).mode & 0o777, mode);
  } finally {
    chmodSync(file, original);
  }
  // A restricted leaf or directory was not readable in the first snapshot comparison.
  assert.ok(isDeepStrictEqual(fileSnapshot(w.root), before), 'permission refusal must also preserve contents hidden by the restriction');
}

const requiresNonRoot = process.getuid?.() === 0 ? 'root bypasses DAC mode checks' : false;

// Removing the parent check lets existing use start writing before the bad second route is reached.
for (const [label, disqualify, reason] of [
  ['missing', parent => renameSync(parent, `${parent}-displaced`), /release-parent-missing/],
  ['non-directory', parent => {
    renameSync(parent, `${parent}-displaced`);
    writeFileSync(parent, '', { mode: 0o600 });
  }, /release-parent-not-directory/]
]) {
  test(`use preflight: ${label} second link parent cannot leave publication residue`, async () => {
    const w = await preflightWorld();
    disqualify(path.dirname(w.binLink));
    assertPreflightRefused(w, ['use', w.b.id], reason);
  });
}

for (const [label, mode] of [['non-writable', 0o500], ['non-searchable', 0o600]]) {
  test(`use preflight: ${label} second link parent cannot leave publication residue`, { skip: requiresNonRoot }, async () => {
    const w = await preflightWorld();
    assertRestrictedPreflight(w, ['use', w.b.id], /release-parent-not-writable/, path.dirname(w.binLink), mode);
  });
}

function activateFixture(w) {
  const used = w.run('use', w.b.id, '--restart');
  assert.equal(used.status, 0, used.stderr);
  assert.equal(readlinkSync(w.binLink), path.join(w.b.dir, 'bin', 'ccmem'));
  const receipt = JSON.parse(readFileSync(w.state, 'utf8'));
  assert.equal(receipt.schema, 'ccmem-release-state-v1');
  return receipt;
}

// Each alteration leaves the v1 receipt intact unless the receipt itself is the bad input.
// Skipping one guard either writes through another route or loses the only usable rollback record.
for (const [label, alter, reason, skip] of [
  ['missing restore parent', w => {
    const parent = path.dirname(w.binLink);
    renameSync(parent, `${parent}-displaced`);
  }, /release-parent-missing/],
  ['regular file at link destination', w => {
    unlinkSync(w.binLink);
    writeFileSync(w.binLink, 'keep this file', { mode: 0o600 });
  }, /release-link-not-symlink/],
  ['symlink at plist destination', w => {
    renameSync(w.plist, `${w.plist}-displaced`);
    symlinkSync(`${w.plist}-displaced`, w.plist);
  }, /release-plist-symlink/],
  ['non-regular plist destination', w => {
    renameSync(w.plist, `${w.plist}-displaced`);
    mkdirSync(w.plist, { mode: 0o700 });
  }, /release-plist-not-regular/],
  ['non-writable existing plist', w => chmodSync(w.plist, 0o400), /release-plist-not-writable/, requiresNonRoot],
  ['symlink backup leaf', (w, state) => {
    const backup = state.previous.plist.backup;
    renameSync(backup, `${backup}-displaced`);
    symlinkSync(`${backup}-displaced`, backup);
  }, /release-backup-not-regular/],
  ['hard-linked backup leaf', (w, state) => {
    linkSync(state.previous.plist.backup, path.join(w.root, 'second-backup-name'));
  }, /release-backup-not-regular/],
  ['symlink backup root', w => {
    renameSync(w.backups, `${w.backups}-displaced`);
    symlinkSync(`${w.backups}-displaced`, w.backups);
  }, /release-backup-root-not-directory/],
  ['validated backup missing', (w, state) => unlinkSync(state.previous.plist.backup), /release-backup-missing/],
  ['noncanonical v1 time', (w, state) => {
    state.at = state.at.replace(/Z$/, '+00:00');
    writeFileSync(w.state, JSON.stringify(state));
  }, /release-rollback-backup-mismatch/],
  ['valid file with the wrong backup name', (w, state) => {
    const backup = state.previous.plist.backup;
    const other = path.join(w.backups, 'unbound.plist');
    writeFileSync(other, readFileSync(backup), { mode: 0o600 });
    state.previous.plist.backup = other;
    writeFileSync(w.state, JSON.stringify(state));
  }, /release-rollback-backup-mismatch/]
]) {
  test(`rollback preflight: ${label}`, { skip }, async () => {
    const w = await preflightWorld();
    const receipt = activateFixture(w);
    alter(w, receipt);
    assertPreflightRefused(w, ['rollback'], reason);
  });
}

test('rollback preflight: non-readable backup leaf', { skip: requiresNonRoot }, async () => {
  const w = await preflightWorld();
  const receipt = activateFixture(w);
  assertRestrictedPreflight(w, ['rollback'], /release-backup-not-readable/, receipt.previous.plist.backup, 0o200);
});

test('rollback preflight: mismatched route wins over a missing backup and does not echo the receipt', async () => {
  const w = await preflightWorld();
  const receipt = activateFixture(w);
  // Private, independently seeded other route. The requested data root is still w.root.
  const other = world(w.root);
  receipt.previous.plugin.path = other.pluginLink;
  receipt.previous.bin.path = other.binLink;
  receipt.previous.plist.path = other.plist;
  const secret = 'receipt-only-private-path';
  receipt.previous.plist.backup = path.join(w.root, secret);
  writeFileSync(w.state, JSON.stringify(receipt));
  assertPreflightRefused(w, ['rollback'], /release-rollback-route-mismatch/, { secret });
});

test('use preflight: a relative destination is refused before any write', async () => {
  const w = await preflightWorld();
  w.env.CCMEM_BIN_LINK = path.relative(w.root, w.binLink);
  assertPreflightRefused(w, ['use', w.b.id], /release-route-not-absolute/);
});

test('use preflight: missing link with a trailing slash is not a link destination', async () => {
  const w = await preflightWorld();
  unlinkSync(w.binLink);
  w.env.CCMEM_BIN_LINK = `${w.binLink}${path.sep}`;
  assertPreflightRefused(w, ['use', w.b.id], /release-link-not-symlink/);
});

test('use preflight: a missing plist is not eligible for a new deployment', async () => {
  const w = await preflightWorld();
  unlinkSync(w.plist);
  assertPreflightRefused(w, ['use', w.b.id], /release-plist-missing/);
});

test('use preflight: an unreadable plist refuses before publishing', { skip: requiresNonRoot }, async () => {
  const w = await preflightWorld();
  assertRestrictedPreflight(w, ['use', w.b.id], /release-plist-not-readable/, w.plist, 0o200);
});

test('use replaces a readable, read-only plist without changing its mode', async () => {
  const w = await preflightWorld();
  chmodSync(w.plist, 0o400);
  const used = w.run('use', w.b.id);
  assert.equal(used.status, 0, used.stderr);
  assert.equal(lstatSync(w.plist).mode & 0o777, 0o400);
  assert.ok(readFileSync(w.plist, 'utf8').includes(`${w.b.dir}/scripts/daemon/main.mjs`));
  assert.equal(existsSync(w.log), false);
});

test('rollback refuses a missing previous target without echoing the receipt value', async () => {
  const w = await preflightWorld();
  const receipt = activateFixture(w);
  const secret = 'previous-target-from-receipt';
  receipt.previous.bin.target = path.join(w.root, secret);
  writeFileSync(w.state, JSON.stringify(receipt));
  assertPreflightRefused(w, ['rollback'], /release-target-missing/, { secret });
});

test('v1 rollback re-creates a missing plist and preserves a relative and an absent link', async () => {
  const w = await preflightWorld();
  const previousPlist = readFileSync(w.plist);
  // Use kernel path resolution (not lexically folding a symlink followed by '..').
  const markers = path.join(w.checkout, 'markers');
  mkdirSync(markers, { mode: 0o700 });
  const pluginParent = path.dirname(w.pluginLink);
  symlinkSync(markers, path.join(pluginParent, 'alias'));
  const relative = 'alias/../bin'; // checkout/bin exists, but pluginParent/bin (the lexical fold) does not.
  unlinkSync(w.pluginLink);
  symlinkSync(relative, w.pluginLink);
  unlinkSync(w.binLink);
  const v1 = activateFixture(w);
  unlinkSync(w.plist);
  const result = w.run('rollback', '--restart');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(w.pluginLink), relative);
  assert.throws(() => lstatSync(w.binLink), { code: 'ENOENT' });
  assert.deepEqual(readFileSync(w.plist), previousPlist);
  assert.equal(existsSync(w.state), false);
  assert.equal(existsSync(v1.previous.plist.backup), true);
});