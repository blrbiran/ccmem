import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(path.join(tmpdir(), `ccmem-release-src-${marker}-`));
  mkdirSync(path.join(root, 'scripts', 'daemon'), { recursive: true });
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'hooks'), { recursive: true });
  mkdirSync(path.join(root, 'commands'), { recursive: true });
  mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'cli.mjs'), `// cli ${marker}\n`);
  writeFileSync(path.join(root, 'scripts', 'hook.mjs'), `// hook ${marker}\n`);
  writeFileSync(path.join(root, 'scripts', 'daemon', 'main.mjs'), `// daemon ${marker}\n`);
  writeFileSync(path.join(root, 'bin', 'ccmem'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(path.join(root, 'hooks', 'hooks.json'), '{}\n');
  writeFileSync(path.join(root, 'commands', 'save.md'), '# save\n');
  writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'package.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'package-lock.json'), '{}\n');
  writeFileSync(path.join(root, 'config.default.json'), '{}\n');
  return root;
}

function plistText(mainPath) {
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
    <key>CCMEM_DATA_ROOT</key><string>${dataRoot}</string>
  </dict>
</dict></plist>
`;
}

function world() {
  const checkout = mkdtempSync(path.join(tmpdir(), 'ccmem-checkout-'));
  mkdirSync(path.join(checkout, 'bin'), { recursive: true });
  writeFileSync(path.join(checkout, 'bin', 'ccmem'), '#!/bin/sh\n');
  mkdirSync(path.join(checkout, 'scripts', 'daemon'), { recursive: true });
  writeFileSync(path.join(checkout, 'scripts', 'daemon', 'main.mjs'), '// checkout\n');

  const pluginDir = mkdtempSync(path.join(tmpdir(), 'ccmem-plugin-'));
  const pluginLink = path.join(pluginDir, 'ccmem');
  symlinkSync(checkout, pluginLink);
  const binDir = mkdtempSync(path.join(tmpdir(), 'ccmem-bin-'));
  const binLink = path.join(binDir, 'ccmem');
  symlinkSync(path.join(checkout, 'bin', 'ccmem'), binLink);
  const laDir = mkdtempSync(path.join(tmpdir(), 'ccmem-la-'));
  const plist = path.join(laDir, 'com.ccmem.daemon.plist');
  writeFileSync(plist, plistText(path.join(checkout, 'scripts', 'daemon', 'main.mjs')));

  const log = path.join(laDir, 'launchctl.log');
  const fakeCtl = path.join(dataRoot, 'fake-launchctl');
  writeFileSync(fakeCtl, `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  chmodSync(fakeCtl, 0o755);

  const env = {
    ...process.env,
    CCMEM_TEST_MODE: '1',
    CCMEM_DATA_ROOT: dataRoot,
    CCMEM_PLUGIN_LINK: pluginLink,
    CCMEM_BIN_LINK: binLink,
    CCMEM_LAUNCHAGENT_DIR: laDir,
    CCMEM_LAUNCHCTL_BIN: fakeCtl
  };
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', ...args], { cwd: dataRoot, env, encoding: 'utf8' });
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