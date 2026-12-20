import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #686 (spec 2026-12-18-current-link-install-design.md): installers write <dataRoot>/current, never a code root, and
// create that link (dev mode: -> this checkout) when it is absent. Temp HOME and data roots only.
const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'ccmem-install-current-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = path.join(scratch, 'default-root');
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { ensureCurrentLink, swapLink } = await import('../../scripts/lib/install/current.mjs');
const { renderPlist } = await import('../../scripts/lib/admin/daemon.mjs');
const { startupCodeStamp, liveCodeRoot } = await import('../../scripts/daemon/self-restart.mjs');

let caseNo = 0;
function fresh() {
  caseNo += 1;
  const base = path.join(scratch, `case-${caseNo}`);
  const home = path.join(base, 'home');
  mkdirSync(path.join(home, 'bin'), { recursive: true });
  const dataRoot = path.join(base, 'data');
  const env = {
    ...process.env, HOME: home, CCMEM_DATA_ROOT: dataRoot,
    CCMEM_PLUGIN_LINK: path.join(home, '.claude', 'plugins', 'ccmem'), CCMEM_BIN_LINK: path.join(home, 'bin', 'ccmem'),
    CCMEM_OMP_AGENT_DIR: path.join(home, '.omp', 'agent')
  };
  const run = (args, { cli = CLI, extra = {} } = {}) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', cli, ...args],
    { cwd: base, env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 });
  return { base, home, dataRoot, env, run, current: path.join(dataRoot, 'current') };
}

test('install claude links the plugin and the CLI through a newly created current (dev mode), idempotently', () => {
  const c = fresh();
  const first = c.run(['install', 'claude']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readlinkSync(c.current), ROOT);
  assert.equal(readlinkSync(c.env.CCMEM_PLUGIN_LINK), c.current);
  assert.equal(readlinkSync(c.env.CCMEM_BIN_LINK), path.join(c.current, 'bin', 'ccmem'));
  assert.match(first.stdout, /code route .*current -> .* \(created\)/);
  const again = c.run(['install', 'claude']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /plugin .* \(unchanged\)/);
  assert.match(again.stdout, /bin .* \(unchanged\)/);
});

// #686 residue: ccmem installs as the plugin link, never through a marketplace, so a `ccmem` marketplace whose directory
// is gone only makes Claude Code name a dead checkout. install claude removes that entry -- and only that one.
test('install claude removes a stale ccmem marketplace entry, backed up, and leaves every other entry alone', () => {
  const c = fresh();
  const claudeDir = path.join(c.home, '.claude');
  mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  const gone = path.join(c.base, 'old-ccmem-checkout');
  const settings = path.join(claudeDir, 'settings.json');
  const known = path.join(claudeDir, 'plugins', 'known_marketplaces.json');
  const other = { source: { source: 'directory', path: c.base } };
  const settingsText = `${JSON.stringify({
    model: 'keep-me',
    extraKnownMarketplaces: { ccmem: { source: { source: 'directory', path: gone } }, other },
    enabledPlugins: { 'ccmem@ccmem': true, 'tool@other': true }
  }, null, 2)}\n`;
  const knownText = `${JSON.stringify({ ccmem: { source: { source: 'directory', path: gone }, installLocation: gone }, other }, null, 2)}\n`;
  writeFileSync(settings, settingsText, { mode: 0o644 });
  writeFileSync(known, knownText);

  const result = c.run(['install', 'claude']);
  assert.equal(result.status, 0, result.stderr);
  // mutation: skip the repair writes -> the ccmem entries remain, red
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), {
    model: 'keep-me', extraKnownMarketplaces: { other }, enabledPlugins: { 'tool@other': true }
  });
  assert.deepEqual(JSON.parse(readFileSync(known, 'utf8')), { other });
  assert.equal(statSync(settings).mode & 0o777, 0o644, 'an existing file keeps its mode');
  // mutation: drop backupFile -> no .bak, red
  const backups = readdirSync(claudeDir).filter((name) => name.startsWith('settings.json.bak.'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(path.join(claudeDir, backups[0]), 'utf8'), settingsText);
  assert.equal(readdirSync(path.join(claudeDir, 'plugins')).filter((name) => name.startsWith('known_marketplaces.json.bak.')).length, 1);
  assert.match(result.stdout, /removed marketplace ccmem, enabledPlugins ccmem@ccmem from .*settings\.json .*old-ccmem-checkout.*backed up/);

  // Idempotent: nothing stale is left, so a second run writes nothing.
  const again = c.run(['install', 'claude']);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readdirSync(claudeDir).filter((name) => name.startsWith('settings.json.bak.')).length, 1);
  assert.doesNotMatch(again.stdout, /removed marketplace/);
});

test('install claude leaves a ccmem marketplace alone while its directory exists or its source is remote', () => {
  const c = fresh();
  const claudeDir = path.join(c.home, '.claude');
  mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  const settings = path.join(claudeDir, 'settings.json');
  const known = path.join(claudeDir, 'plugins', 'known_marketplaces.json');
  const settingsText = `${JSON.stringify({ extraKnownMarketplaces: { ccmem: { source: { source: 'directory', path: c.base } } }, enabledPlugins: { 'ccmem@ccmem': true } }, null, 2)}\n`;
  const knownText = `${JSON.stringify({ ccmem: { source: { source: 'github', repo: 'someone/ccmem' } } }, null, 2)}\n`;
  writeFileSync(settings, settingsText);
  writeFileSync(known, knownText);
  const result = c.run(['install', 'claude']);
  assert.equal(result.status, 0, result.stderr);
  // mutation: drop the existsSync check (any directory source is stale) -> settings.json rewritten, red
  assert.equal(readFileSync(settings, 'utf8'), settingsText);
  // mutation: treat a source without a directory as stale -> known_marketplaces.json rewritten, red
  assert.equal(readFileSync(known, 'utf8'), knownText);
  assert.deepEqual(readdirSync(claudeDir).filter((name) => name.includes('.bak.')), []);
});

test('install claude writes the plugin link when the bin directory is unwritable, reports the bin with the sudo command, and exits 1', { skip: process.getuid?.() === 0 }, () => {
  // Spec 2026-12-21 D3 (correcting the 12-18 spec's "nothing written"): the links are independent.
  const c = fresh();
  const locked = path.join(c.home, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0o555);
  try {
    const result = c.run(['install', 'claude', '--bin-link', path.join(locked, 'ccmem')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /bin .*locked\/ccmem: install-link-parent-not-writable/);
    assert.match(result.stderr, /sudo ln -sfn .*current\/bin\/ccmem .*locked\/ccmem/);
    // mutation: restore the all-before-any check -> the plugin link and current are absent, red
    assert.equal(readlinkSync(c.env.CCMEM_PLUGIN_LINK), c.current);
    assert.equal(readlinkSync(c.current), ROOT);
    // A link already right needs no write: `sudo ln` by hand, then install, succeeds.
    chmodSync(locked, 0o755);
    symlinkSync(path.join(c.current, 'bin', 'ccmem'), path.join(locked, 'ccmem'));
    chmodSync(locked, 0o555);
    const after = c.run(['install', 'claude', '--bin-link', path.join(locked, 'ccmem')]);
    assert.equal(after.status, 0, after.stderr);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('install claude leaves an unwritable bin link alone when it ends at a launcher that follows current (no sudo)', { skip: process.getuid?.() === 0 }, () => {
  // Spec 2026-12-21 D1-D3: this checkout's bin/ccmem follows current, so a root-owned link to it needs no rewrite.
  const c = fresh();
  mkdirSync(c.dataRoot, { recursive: true });
  symlinkSync(ROOT, c.current);
  const locked = path.join(c.home, 'locked');
  mkdirSync(locked);
  symlinkSync(path.join(ROOT, 'bin', 'ccmem'), path.join(locked, 'ccmem'));
  chmodSync(locked, 0o555);
  try {
    const result = c.run(['install', 'claude', '--bin-link', path.join(locked, 'ccmem')]);
    // mutation: drop the launcher check in installClaude -> the bin is "changed", the write fails, exit 1, red
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /bin .*locked\/ccmem -> .*\/bin\/ccmem \(unchanged; its launcher follows current\)/);
    assert.equal(readlinkSync(path.join(locked, 'ccmem')), path.join(ROOT, 'bin', 'ccmem'));
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('install claude reports a plugin directory that is not a link (a clone in place) and still writes the bin link', () => {
  const c = fresh();
  mkdirSync(c.env.CCMEM_PLUGIN_LINK, { recursive: true });
  const result = c.run(['install', 'claude']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plugin .*: install-link-not-symlink/);
  assert.equal(readlinkSync(c.env.CCMEM_BIN_LINK), path.join(c.current, 'bin', 'ccmem'));
});

test('installers write <dataRoot>/current even when the CLI itself runs from a tree reached through current (C1)', () => {
  const c = fresh();
  mkdirSync(c.dataRoot, { recursive: true });
  symlinkSync(ROOT, c.current);
  // Node resolves the entry to its real path; the written route must still be the link, not ROOT.
  const result = c.run(['install', 'omp'], { cli: path.join(c.current, 'scripts', 'cli.mjs') });
  assert.equal(result.status, 0, result.stderr);
  const loader = readFileSync(path.join(c.env.CCMEM_OMP_AGENT_DIR, 'extensions', 'ccmem.ts'), 'utf8');
  assert.ok(loader.includes(`'${c.current}/integrations/omp/ccmem-extension.ts'`), loader);
  assert.equal(loader.includes(`'${ROOT}/`), false);
});

test('ensureCurrentLink keeps an existing link, refuses a non-link and a v1 selection, and refuses an unredirected test run', () => {
  const c = fresh();
  mkdirSync(c.dataRoot, { recursive: true });
  symlinkSync('/somewhere/else', c.current);
  assert.deepEqual(ensureCurrentLink({ dataRoot: c.dataRoot }), { link: c.current, created: false, target: '/somewhere/else' });

  const d = fresh();
  mkdirSync(d.current, { recursive: true });
  assert.throws(() => ensureCurrentLink({ dataRoot: d.dataRoot }), /current-link-not-symlink/);

  const e = fresh();
  mkdirSync(e.dataRoot, { recursive: true });
  writeFileSync(path.join(e.dataRoot, 'release-state.json'), '{}\n');
  // mutation: drop the release-state.json check -> current is created over a v1 selection, red
  assert.throws(() => ensureCurrentLink({ dataRoot: e.dataRoot }), /current-link-legacy-selection/);
  assert.equal(existsSync(e.current), false);

  const saved = process.env.CCMEM_DATA_ROOT;
  delete process.env.CCMEM_DATA_ROOT;
  try {
    // mutation: drop the test-mode guard -> the real ~/.claude/ccmem/current would be created, red
    assert.throws(() => ensureCurrentLink(), /current-link-real-path-refused/);
  } finally {
    process.env.CCMEM_DATA_ROOT = saved;
  }
});

test('swapLink replaces a link in one rename and leaves no temp entry', () => {
  const c = fresh();
  mkdirSync(c.dataRoot, { recursive: true });
  swapLink(c.current, '/a');
  swapLink(c.current, '/b');
  assert.equal(readlinkSync(c.current), '/b');
  assert.deepEqual(spawnSync('ls', ['-A', c.dataRoot], { encoding: 'utf8' }).stdout.trim().split('\n'), ['current']);
});

test('the daemon plist names <dataRoot>/current once it exists, the real main before (C1)', () => {
  const c = fresh();
  process.env.CCMEM_DATA_ROOT = c.dataRoot;
  mkdirSync(c.dataRoot, { recursive: true });
  writeFileSync(path.join(c.dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  assert.match(renderPlist(), new RegExp(`<string>${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/scripts/daemon/main\\.mjs</string>`));
  symlinkSync(ROOT, c.current);
  // mutation: keep DAEMON_MAIN in buildLaunchdProgramArguments -> the plist names the checkout, red
  assert.match(renderPlist(), new RegExp(`<string>${c.current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/scripts/daemon/main\\.mjs</string>`));
});

test('the startup stamp records the loaded root and whether the entry came through current', () => {
  const c = fresh();
  process.env.CCMEM_DATA_ROOT = c.dataRoot;
  const viaLink = startupCodeStamp(path.join(c.current, 'scripts', 'daemon', 'main.mjs'));
  assert.equal(viaLink.root, ROOT);
  assert.equal(viaLink.via_current, true);
  assert.equal(startupCodeStamp(path.join(ROOT, 'scripts', 'daemon', 'main.mjs')).via_current, false);
  // Started through current: the live root follows current; dangling current is "unresolvable", never the old root.
  assert.equal(liveCodeRoot(viaLink), null);
  mkdirSync(c.dataRoot, { recursive: true });
  symlinkSync(ROOT, c.current);
  assert.equal(liveCodeRoot(viaLink), ROOT);
  // Not started through current: a current pointing elsewhere is ignored (no restart loop for a legacy plist).
  assert.equal(liveCodeRoot({ ...viaLink, via_current: false, root: '/legacy/checkout' }), '/legacy/checkout');
});
