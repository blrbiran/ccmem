import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// #686 (spec 2026-12-18-current-link-install-design.md): every installed surface routes through <dataRoot>/current;
// `release use` / `rollback` move only that link (and the `previous` edge), then optionally reload the daemon and wait
// for it to report the new tree. Every path is a temp dir, launchctl is a fake, the store is a scratch SQLite file.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'ccmem-release-use-'));
process.env.CCMEM_TEST_MODE = '1';
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { cmdAdminReleaseBuild } = await import('../../scripts/lib/admin/release.mjs');

function tree(root, marker, migrations = 1) {
  const file = (name, content, mode = 0o600) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(root, name), content, { mode });
  };
  file('scripts/cli.mjs', `// cli ${marker}\n`);
  file('scripts/hook.mjs', `// hook ${marker}\n`);
  file('scripts/daemon/main.mjs', `// daemon ${marker}\n`);
  for (let n = 1; n <= migrations; n += 1) file(`scripts/migrations/${String(n).padStart(3, '0')}_m.sql`, '-- m\n');
  file('bin/ccmem', '#!/bin/sh\n', 0o700);
  file('hooks/hooks.json', '{}\n');
  file('commands/save.md', '# save\n');
  file('.claude-plugin/plugin.json', '{"name":"ccmem"}\n');
  file('integrations/omp/ccmem-extension.ts', `// omp ${marker}\n`);
  file('integrations/pi/ccmem-extension.ts', `// pi ${marker}\n`);
  file('package.json', '{"name":"ccmem"}\n');
  file('package-lock.json', '{}\n');
  file('config.default.json', '{}\n');
  return root;
}

function plistText(main) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>--no-warnings</string>
    <string>--experimental-sqlite</string>
    <string>${main}</string>
  </array>
</dict></plist>
`;
}

let worldNo = 0;
/** A store installed in dev mode: current -> checkout, every surface written through current, as install leaves it. */
function world({ schema = 1, storeDb = true } = {}) {
  worldNo += 1;
  const store = path.join(scratch, `w${worldNo}`);
  mkdirSync(store, { recursive: true });
  const checkout = tree(path.join(store, 'checkout'), 'dev');
  const current = path.join(store, 'current');
  symlinkSync(checkout, current);
  const home = path.join(store, 'home');
  const codexHome = path.join(home, '.codex');
  const ompDir = path.join(home, '.omp', 'agent');
  const piDir = path.join(home, '.pi', 'agent');
  const laDir = path.join(home, 'LaunchAgents');
  for (const dir of [codexHome, path.join(ompDir, 'extensions'), path.join(piDir, 'extensions'), laDir, path.join(home, 'bin'), path.join(home, 'plugins')]) {
    mkdirSync(dir, { recursive: true });
  }
  const surfaces = {
    plugin: path.join(home, 'plugins', 'ccmem'),
    bin: path.join(home, 'bin', 'ccmem'),
    plist: path.join(laDir, 'com.ccmem.daemon.plist'),
    codex: path.join(codexHome, 'hooks.json'),
    omp: path.join(ompDir, 'extensions', 'ccmem.ts'),
    pi: path.join(piDir, 'extensions', 'ccmem.ts')
  };
  symlinkSync(current, surfaces.plugin);
  symlinkSync(path.join(current, 'bin', 'ccmem'), surfaces.bin);
  writeFileSync(surfaces.plist, plistText(path.join(current, 'scripts', 'daemon', 'main.mjs')));
  const command = mode => `/usr/local/bin/node --no-warnings --experimental-sqlite ${current}/scripts/hook.mjs ${mode} --agent codex`;
  writeFileSync(surfaces.codex, `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: command('stop'), timeout: 5 }] }] } }, null, 2)}\n`);
  writeFileSync(surfaces.omp, `import { createCcmemExtension } from '${current}/integrations/omp/ccmem-extension.ts';\n`);
  writeFileSync(surfaces.pi, `import { createCcmemPiExtension } from '${current}/integrations/pi/ccmem-extension.ts';\n`);

  if (storeDb) {
    const db = new DatabaseSync(path.join(store, 'global.db'));
    db.exec('CREATE TABLE schema_meta (version INTEGER); CREATE TABLE config_kv (key TEXT PRIMARY KEY, value TEXT, set_at INTEGER);');
    db.prepare('INSERT INTO schema_meta (version) VALUES (?)').run(schema);
    db.close();
  }
  // Records its argv; on a reload, "starts" a daemon by writing the startup rows a real one writes.
  const log = path.join(store, 'launchctl.log');
  const fakeCtl = path.join(store, 'fake-launchctl');
  writeFileSync(fakeCtl, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
const mode = process.env.FAKE_LAUNCHCTL ?? 'ok';
if (args[0] === 'kickstart' && mode === 'kickstart-fails') process.exit(113);
if (mode === 'all-fail') process.exit(5);
if (mode === 'silent') process.exit(0);
const root = mode === 'wrong-root' ? '/elsewhere' : fs.realpathSync(${JSON.stringify(current)});
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(path.join(store, 'global.db'))});
const put = db.prepare('INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at');
put.run('daemon_startup_code_stamp', JSON.stringify({ root, via_current: true }), Date.now());
put.run('daemon_startup_pid', String(40000 + Math.floor(Math.random() * 1000)), Date.now());
`, { mode: 0o700 });

  const env = {
    ...process.env,
    HOME: home,
    CCMEM_TEST_MODE: '1',
    CCMEM_DATA_ROOT: store,
    CCMEM_PLUGIN_LINK: surfaces.plugin,
    CCMEM_BIN_LINK: surfaces.bin,
    CCMEM_LAUNCHAGENT_DIR: laDir,
    CCMEM_LAUNCHCTL_BIN: fakeCtl,
    CODEX_HOME: codexHome,
    CCMEM_OMP_AGENT_DIR: ompDir,
    CCMEM_PI_AGENT_DIR: piDir,
    CCMEM_RELEASE_VERIFY_TIMEOUT_MS: '1500',
    // The PATH's first ccmem is a code-loading place (spec 2026-12-20 R2); the host's must never be this world's.
    PATH: [path.join(home, 'bin'), '/usr/bin', '/bin'].join(path.delimiter)
  };
  const run = (extraEnv, ...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', ...args],
    { cwd: store, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20_000 });
  const surfaceBytes = () => Object.fromEntries(Object.entries(surfaces).map(([name, file]) =>
    [name, name === 'plugin' || name === 'bin' ? readlinkSync(file) : readFileSync(file, 'utf8')]));
  const build = async (marker, migrations = 1) => {
    process.env.CCMEM_DATA_ROOT = store;
    return cmdAdminReleaseBuild({ repoRoot: tree(mkdtempSync(path.join(store, `src-${marker}-`)), marker, migrations), now: 1_900_000_000_000 + worldNo * 10_000 + marker.charCodeAt(0), label: marker });
  };
  return { store, checkout, current, previous: path.join(store, 'previous'), surfaces, log, env, run: (...args) => run({}, ...args), runWith: run, surfaceBytes, build };
}

const real = file => realpathSync(file);
const launchctlLines = w => existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n') : [];

test('use switches only current and previous; every surface then resolves into the release (A->B->A)', async () => {
  const w = world();
  const a = await w.build('A');
  const b = await w.build('B');
  const before = w.surfaceBytes();

  const usedA = w.run('use', a.id);
  assert.equal(usedA.status, 0, usedA.stderr);
  assert.equal(real(w.current), real(a.dir));
  assert.equal(real(w.previous), real(w.checkout));
  // Release mode stores a relative target, so the data root can move without relinking (review finding 11).
  assert.equal(readlinkSync(w.current), path.join('releases', a.id));
  assert.deepEqual(w.surfaceBytes(), before, 'no surface file or link changes on a switch');
  for (const file of [w.surfaces.plugin, path.join(w.surfaces.plugin, 'scripts', 'hook.mjs'), w.surfaces.bin]) {
    assert.ok(real(file).startsWith(real(a.dir)), file);
  }

  const usedB = w.run('use', b.id);
  assert.equal(usedB.status, 0, usedB.stderr);
  assert.equal(real(w.current), real(b.dir));
  // mutation: skip the `previous` swap in switchTo -> previous still names the checkout, red
  assert.equal(real(w.previous), real(a.dir));

  const rolled = w.run('rollback');
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(real(w.current), real(a.dir));
  assert.equal(real(w.previous), real(b.dir), 'rollback is a toggle');
  const again = w.run('rollback');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(real(w.current), real(b.dir));
  assert.deepEqual(w.surfaceBytes(), before);
  assert.deepEqual(launchctlLines(w), [], 'no reload without --restart');
  assert.match(usedB.stdout, /restarts onto it by itself/);
  // A release a running process loaded is never deleted by a switch.
  assert.equal(readFileSync(path.join(a.dir, 'scripts', 'daemon', 'main.mjs'), 'utf8'), '// daemon A\n');
});

test('use of the release already current keeps the rollback edge (review finding 6)', async () => {
  const w = world();
  const b = await w.build('B');
  assert.equal(w.run('use', b.id).status, 0);
  const repeat = w.run('use', b.id);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /already current/);
  // mutation: drop the fromRoot === toRoot shortcut -> previous becomes B and the checkout edge is lost, red
  assert.equal(real(w.previous), real(w.checkout));
});

test('rollback refuses when there is no distinct previous tree (crash between the renames leaves previous == current)', async () => {
  const w = world();
  const none = w.run('rollback');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /release-no-previous/);
  // The state a crash between `previous` and `current` leaves in use: both name the same tree.
  symlinkSync(w.checkout, w.previous);
  const same = w.run('rollback');
  // mutation: drop `toRoot === fromRoot` in cmdAdminReleaseRollback -> exit 0, a silent no-op "rollback", red
  assert.equal(same.status, 1);
  assert.match(same.stderr, /release-no-previous/);
  assert.equal(real(w.current), real(w.checkout));
});

test('use refuses an invalid release, and an uninstalled store, before any change', async () => {
  const w = world();
  const b = await w.build('B');
  writeFileSync(path.join(b.dir, 'scripts', 'cli.mjs'), '// tampered\n');
  const tampered = w.run('use', b.id);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /release-invalid/);
  assert.equal(readlinkSync(w.current), w.checkout);
  assert.equal(existsSync(w.previous), false);

  const c = await w.build('C');
  unlinkSync(w.current);
  const uninstalled = w.run('use', c.id);
  assert.equal(uninstalled.status, 1);
  assert.match(uninstalled.stderr, /release-not-installed/);
  assert.equal(existsSync(w.current), false);
});

test('use --restart kickstarts the job and returns once the daemon reports loading the new tree', async () => {
  const w = world();
  const b = await w.build('B');
  const used = w.run('use', b.id, '--restart');
  assert.equal(used.status, 0, used.stderr);
  assert.match(used.stdout, /daemon pid \d+ loaded it/);
  // The plist is unchanged, so kickstart -k (not bootout + bootstrap) restarts the job onto current.
  assert.deepEqual(launchctlLines(w).map(line => line.replace(/\/\d+\//, '/UID/')), ['kickstart -k gui/UID/com.ccmem.daemon']);
});

test('use --restart falls back to bootstrap when the job is not loaded', async () => {
  const w = world();
  const b = await w.build('B');
  const used = w.runWith({ FAKE_LAUNCHCTL: 'kickstart-fails' }, 'use', b.id, '--restart');
  assert.equal(used.status, 0, used.stderr);
  const lines = launchctlLines(w);
  assert.equal(lines.length, 2);
  assert.match(lines[1], new RegExp(`^bootstrap gui/\\d+ ${w.surfaces.plist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
});

test('use --restart fails loudly when no daemon reports the new tree; the disk selection stays (I4)', async () => {
  for (const mode of ['wrong-root', 'silent']) {
    const w = world();
    const b = await w.build('B');
    const used = w.runWith({ FAKE_LAUNCHCTL: mode }, 'use', b.id, '--restart');
    // mutation: drop the stamp.root === target check in reloadAndVerify -> 'wrong-root' exits 0, red
    assert.equal(used.status, 1, `${mode}: ${used.stdout}`);
    assert.match(used.stderr, /release-reload-unverified/);
    assert.match(used.stderr, /release rollback --restart/);
    assert.equal(real(w.current), real(b.dir), 'not rolled back automatically');
  }
  const w = world();
  const b = await w.build('B');
  const failed = w.runWith({ FAKE_LAUNCHCTL: 'all-fail' }, 'use', b.id, '--restart');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /release-reload-failed/);
});

// Criterion rewritten 2026-12-20 (human authorisation; spec 2026-12-20-daemon-applies-migrations C7): a target one
// migration ahead is no longer refused with --restart -- the restarted daemon applies the migration at start.
test('migrations: a target behind the store is refused; one ahead switches, with or without --restart (review finding 1)', async () => {
  const behind = world({ schema: 3 });
  const old = await behind.build('O', 1);
  const refused = behind.run('use', old.id);
  // mutation: drop the gap < 0 refusal -> old code is selected over a newer schema, red
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /release-schema-ahead/);
  assert.equal(readlinkSync(behind.current), behind.checkout);

  const ahead = world({ schema: 1 });
  const next = await ahead.build('N', 2);
  const plain = ahead.run('use', next.id);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /needs 1 migration\(s\); the ccmem daemon applies it when it moves onto the new code/);
  assert.equal(real(ahead.current), real(next.dir));
  const again = world({ schema: 1 });
  const target = await again.build('N', 2);
  const restart = again.run('use', target.id, '--restart');
  // mutation: reinstate the release-migration-pending refusal -> exit 1, red
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(real(again.current), real(target.dir));
  assert.match(launchctlLines(again).join('\n'), /kickstart/);
});

// Spec 2026-12-20-daemon-applies-migrations §3.5: the verify budget covers a start, not a migration's backup; while the
// restarted daemon's marker says it is migrating, the switch keeps waiting, and times out only after the marker goes.
test('release use --restart keeps waiting while the new daemon is migrating', async () => {
  const w = world({ schema: 1 });
  const b = await w.build('M', 2);
  const marker = path.join(w.store, 'daemon-migration.json');
  writeFileSync(marker, JSON.stringify({ state: 'running', pid: process.pid, hostname: hostname(), from: 1, to: 2, code: null, started_at: Date.now() }));
  const started = Date.now();
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', 'use', b.id, '--restart'],
    { cwd: w.store, env: { ...w.env, FAKE_LAUNCHCTL: 'silent', CCMEM_RELEASE_VERIFY_TIMEOUT_MS: '300' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  setTimeout(() => rmSync(marker, { force: true }), 2000);
  const code = await exited;
  assert.equal(code, 1, stderr);
  assert.match(stderr, /release-reload-unverified/);
  // mutation: ignore the marker in reloadAndVerify -> it gives up after 300 ms, red
  assert.ok(Date.now() - started >= 1900, `waited ${Date.now() - started} ms while the marker said migrating`);
});

test('status reports every surface route, the current tree and v1 residue (review finding 2)', async () => {
  const w = world();
  const b = await w.build('B');
  assert.equal(w.run('use', b.id).status, 0);
  writeFileSync(w.surfaces.plist, plistText(path.join(w.checkout, 'scripts', 'daemon', 'main.mjs')));
  writeFileSync(path.join(w.store, 'release-state.json'), '{}\n');
  const status = w.run('status', '--json');
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.equal(report.current.kind, 'release');
  assert.equal(report.current.id, b.id);
  assert.equal(report.previous.kind, 'dev');
  const routes = Object.fromEntries(report.surfaces.map(row => [row.name, row.route]));
  // mutation: make routeOfPath report every written path as through-current -> 'plist' reads through-current, red
  assert.deepEqual(routes, { plugin: 'through-current', bin: 'through-current', plist: 'direct', codex: 'through-current', omp: 'through-current', pi: 'through-current', marketplace: 'absent' });
  assert.deepEqual(report.legacy, [path.join(w.store, 'release-state.json')]);
  const text = w.run('status');
  assert.match(text.stdout, /not through current: plist/);
});

// #686 residue: a Claude Code marketplace named ccmem whose directory is gone keeps naming a dead checkout. Status reads
// it without writing; the fix is `ccmem install claude` (tests/integration/install-current.test.mjs).
test('status reports a stale ccmem marketplace read-only and names the fix', () => {
  const w = world();
  const home = path.dirname(path.dirname(w.surfaces.plugin));
  const gone = path.join(w.store, 'moved-away-checkout');
  const settings = path.join(home, 'settings.json');
  const known = path.join(home, 'plugins', 'known_marketplaces.json');
  const settingsText = `${JSON.stringify({ extraKnownMarketplaces: { ccmem: { source: { source: 'directory', path: gone } } } }, null, 2)}\n`;
  const knownText = `${JSON.stringify({ ccmem: { source: { source: 'directory', path: gone }, installLocation: gone } }, null, 2)}\n`;
  writeFileSync(settings, settingsText);
  writeFileSync(known, knownText);
  const status = w.run('status', '--json');
  assert.equal(status.status, 0, status.stderr);
  const row = JSON.parse(status.stdout).surfaces.find(entry => entry.name === 'marketplace');
  // mutation: drop the existsSync check (stale = has a directory) -> still 'stale' here, but the live-directory case in
  // install-current goes red; mutation: drop the marketplace row -> row undefined, red
  assert.equal(row.route, 'stale');
  assert.equal(row.points, gone);
  const text = w.run('status');
  assert.match(text.stdout, /stale marketplace: .*settings\.json names ccmem at .*moved-away-checkout.*run `ccmem install` to remove it/);
  assert.doesNotMatch(text.stdout, /not through current/);
  // Read-only: both files keep their bytes and no backup appears.
  assert.equal(readFileSync(settings, 'utf8'), settingsText);
  assert.equal(readFileSync(known, 'utf8'), knownText);
  assert.deepEqual(readdirSync(home).filter(name => name.includes('.bak.')), []);
});

// Spec 2026-12-20-release-surfaces-and-backup-retention R2/R2b/R3: a switch refuses only what would leave code running
// outside its target; status names the exact commands.
const codexHooks = root => `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `/usr/local/bin/node --no-warnings --experimental-sqlite ${root}/scripts/hook.mjs stop --agent codex`, timeout: 5 }] }] } }, null, 2)}\n`;

test('I1: use refuses while a surface still names the tree it is leaving; nothing changes', async () => {
  const w = world();
  const b = await w.build('B');
  writeFileSync(w.surfaces.codex, codexHooks(w.checkout));
  const before = w.surfaceBytes();
  const used = w.run('use', b.id);
  // mutation: drop assertSwitchFollowed from switchTo -> exit 0 and current moves to B while codex runs the checkout, red
  assert.equal(used.status, 1, used.stdout);
  assert.match(used.stderr, /release-surfaces-outside-target: after this switch codex would still load .*checkout\/scripts\/hook\.mjs/);
  assert.match(used.stderr, /run: ccmem install \(Codex then asks you to approve the changed hooks/);
  assert.equal(real(w.current), real(w.checkout));
  assert.equal(existsSync(w.previous), false);
  assert.deepEqual(w.surfaceBytes(), before);
});

test('I2/I3: rollback onto the tree a direct surface names is allowed; rolling away from it is refused', async () => {
  const w = world();
  const b = await w.build('B');
  assert.equal(w.run('use', b.id).status, 0);
  writeFileSync(w.surfaces.codex, codexHooks(w.checkout));
  const back = w.run('rollback');
  // mutation: refuse any direct surface whatever the target (rev1 R2) -> this healing rollback is refused, red
  assert.equal(back.status, 0, back.stderr);
  assert.equal(real(w.current), real(w.checkout));
  const away = w.run('rollback');
  assert.equal(away.status, 1, away.stdout);
  assert.match(away.stderr, /release-surfaces-outside-target: after this switch codex would still load/);
  assert.equal(real(w.current), real(w.checkout));
});

test('I5: absent codex hooks, an unconfigured bin and a loader naming a gone tree do not refuse', async () => {
  const w = world();
  const b = await w.build('B');
  unlinkSync(w.surfaces.codex);
  writeFileSync(w.surfaces.omp, `import { createCcmemExtension } from '${path.join(w.store, 'gone')}/integrations/omp/ccmem-extension.ts';\n`);
  const used = w.runWith({ CCMEM_BIN_LINK: '' }, 'use', b.id);
  // mutation: count a direct place whose path is gone as outside -> omp refuses, red
  assert.equal(used.status, 0, used.stderr);
  assert.equal(real(w.current), real(b.dir));
});

test('I6: a daemon that did not start through current refuses a switch without --restart', async () => {
  const w = world();
  const b = await w.build('B');
  const db = new DatabaseSync(path.join(w.store, 'global.db'));
  db.prepare('INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)').run('daemon_startup_code_stamp', JSON.stringify({ root: real(w.checkout), via_current: false }), Date.now());
  db.close();
  const plain = w.run('use', b.id);
  // mutation: drop the via_current check -> exit 0 and the old daemon keeps the checkout, red
  assert.equal(plain.status, 1, plain.stdout);
  assert.match(plain.stderr, /release-daemon-not-via-current: .*--restart/);
  assert.equal(real(w.current), real(w.checkout));
  const restarted = w.run('use', b.id, '--restart');
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(real(w.current), real(b.dir));
});

test('I7: status names each direct surface and the de-duplicated commands that move them', () => {
  const w = world();
  for (const link of [w.surfaces.plugin, w.surfaces.bin]) unlinkSync(link);
  symlinkSync(w.checkout, w.surfaces.plugin);
  symlinkSync(path.join(w.checkout, 'bin', 'ccmem'), w.surfaces.bin);
  writeFileSync(w.surfaces.plist, plistText(path.join(w.checkout, 'scripts', 'daemon', 'main.mjs')));
  const text = w.run('status');
  assert.equal(text.status, 0, text.stderr);
  // mutation: drop the Set in remedyLine -> "ccmem install && ccmem install && ...", red
  assert.match(text.stdout, /not through current: plugin, bin, plist -- run: ccmem install\n/);
});

// #686: one command moves every installed place onto current; places that are absent stay absent.
const installAll = (w, extraEnv = {}) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'install'],
  { cwd: w.store, env: { ...w.env, ...extraEnv }, encoding: 'utf8', timeout: 60_000 });

test('install with no target runs exactly the installs the direct places need, in order, then status is clean', () => {
  const w = world();
  for (const link of [w.surfaces.plugin, w.surfaces.bin]) unlinkSync(link);
  symlinkSync(w.checkout, w.surfaces.plugin);
  symlinkSync(path.join(w.checkout, 'bin', 'ccmem'), w.surfaces.bin);
  // (codex is left through current: its installer rewrites only hooks it has an install record for, which this world lacks)
  writeFileSync(w.surfaces.omp, `import { createCcmemExtension } from '${w.checkout}/integrations/omp/ccmem-extension.ts';\n`);
  unlinkSync(w.surfaces.pi);
  const plistBefore = readFileSync(w.surfaces.plist, 'utf8');
  const before = w.run('status');
  assert.match(before.stdout, /not through current: plugin, bin, omp -- run: ccmem install \(/);

  const ran = installAll(w);
  assert.equal(ran.status, 0, ran.stderr);
  // mutation: map every place to its own install (no de-duplication) -> "install claude" twice, red
  assert.deepEqual(ran.stdout.match(/^ccmem install: .*$/gm), ['ccmem install: ccmem install claude', 'ccmem install: ccmem install omp']);
  const after = w.run('status');
  assert.equal(after.status, 0, after.stderr);
  assert.doesNotMatch(after.stdout, /not through current/);
  // pi was absent and stays absent; the plist already routed through current and is not rewritten.
  assert.equal(existsSync(w.surfaces.pi), false);
  assert.equal(readFileSync(w.surfaces.plist, 'utf8'), plistBefore);

  const again = installAll(w);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /every installed place already loads ccmem through current; nothing to do/);
});

test('install with no target runs every planned install when one fails, then names the failures', () => {
  // Spec 2026-12-21 D4: the places are independent; one failing install no longer hides the others.
  const w = world();
  unlinkSync(w.surfaces.bin);
  symlinkSync(path.join(w.checkout, 'bin', 'ccmem'), w.surfaces.bin);
  writeFileSync(w.surfaces.codex, codexHooks(w.checkout));
  const binDir = path.dirname(w.surfaces.bin);
  chmodSync(binDir, 0o555);
  try {
    const ran = installAll(w);
    assert.equal(ran.status, 1, ran.stdout);
    assert.match(ran.stderr, /install-link-parent-not-writable/);
    // mutation: stop at the first failure -> codex never runs, red
    assert.match(ran.stdout, /^ccmem install: ccmem install codex$/m);
    assert.match(ran.stderr, /install: failed: ccmem install claude \(exit 1\); the others ran/);
  } finally {
    chmodSync(binDir, 0o755);
  }
});


test('invalid release use and rollback arguments leave both links and launchctl untouched', async () => {
  const w = world();
  const a = await w.build('A');
  const b = await w.build('B');
  const selected = w.run('use', a.id);
  assert.equal(selected.status, 0, selected.stderr);
  const links = [readlinkSync(w.current), readlinkSync(w.previous)];
  for (const [args, name] of [
    [['use', b.id, '--unknown'], /--unknown/],
    [['use', b.id, 'surplus'], /surplus/],
    [['rollback', 'surplus'], /surplus/]
  ]) {
    const out = w.run(...args);
    assert.equal(out.status, 64, out.stderr);
    assert.match(out.stderr, name);
    assert.equal(out.stdout, '');
    assert.deepEqual([readlinkSync(w.current), readlinkSync(w.previous)], links);
    assert.deepEqual(launchctlLines(w), []);
  }
});

// Tester #774: a script that moves the code route needs the same answer shape as `release show/list/status --json`.
test('release use and rollback answer --json with one document, failures included', async () => {
  const w = world();
  const a = await w.build('A');
  const use = w.run('use', a.id, '--json');
  assert.equal(use.status, 0, use.stderr);
  const used = JSON.parse(use.stdout);
  assert.deepEqual([used.id, used.alreadySelected, used.restarted, used.migrationPending, used.previous], [a.id, false, false, 0, realpathSync(w.checkout)]);
  assert.equal(JSON.parse(w.run('use', a.id, '--json').stdout).alreadySelected, true);

  const back = JSON.parse(w.run('rollback', '--json').stdout);
  assert.deepEqual([back.restored, back.current, back.previous], [realpathSync(w.checkout), w.current, realpathSync(a.dir)]);

  const missing = w.run('use', '20200101T000000000Z-none', '--json');
  assert.equal(missing.status, 1);
  const { status, error } = JSON.parse(missing.stdout);
  assert.equal(status, 'failed');
  assert.ok(missing.stderr.includes(error));
  unlinkSync(w.previous);
  const none = w.run('rollback', '--json');
  assert.equal(none.status, 1);
  assert.deepEqual(JSON.parse(none.stdout), { status: 'failed', error: 'release-no-previous' });
});
