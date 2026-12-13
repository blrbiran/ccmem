import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #686 (spec docs/superpowers/specs/2026-12-12-release-inspection-design.md, plan docs/superpowers/plans/
// 2026-12-12-release-inspection.md): `admin release inspect` is a read-only report of one declared observation context.
// Every OS input is redirected into one private sandbox; the codex hook, bin and launchctl candidates write a marker
// if anything executes them. A criterion that reads or writes a real installation path fails the sandbox snapshot.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const FIXED_NOW = Date.parse('2027-02-01T00:00:00.000Z');
const FIXED_ID = '2027-02-01T00-00-00-000Z';
const OTHER_ID = '2027-01-01T00-00-00-000Z';
const NODE = process.execPath;
const EVENTS = [['SessionStart', 'session-start'], ['UserPromptSubmit', 'prompt-submit'], ['Stop', 'stop']];

const { cmdAdminReleaseBuild } = await import('../../scripts/lib/admin/release.mjs');
const { ompLoaderSource } = await import('../../scripts/lib/install/omp.mjs');
const { piLoaderSource } = await import('../../scripts/lib/install/pi.mjs');

const worlds = [];
test.after(() => { for (const dir of worlds) rmSync(dir, { recursive: true, force: true }); });

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function snapshot(dir) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at).sort()) {
      const file = path.join(at, name);
      const entry = lstatSync(file);
      const rel = path.relative(dir, file);
      if (entry.isSymbolicLink()) {
        out.push(`l ${rel} ${entry.mode & 0o777} ${readlinkSync(file)}`);
      } else if (entry.isDirectory()) {
        out.push(`d ${rel} ${entry.mode & 0o777}`);
        walk(file);
      } else {
        out.push(`f ${rel} ${entry.mode & 0o777} ${sha256(file)}`);
      }
    }
  };
  walk(dir);
  return out;
}

function sourceTree(markers) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-inspect-src-'));
  worlds.push(root);
  mkdirSync(path.join(root, 'scripts', 'daemon'), { recursive: true });
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'hooks'), { recursive: true });
  mkdirSync(path.join(root, 'commands'), { recursive: true });
  mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'cli.mjs'), '// cli\n');
  writeFileSync(path.join(root, 'scripts', 'hook.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markers.hook)}, 'executed');\n`);
  writeFileSync(path.join(root, 'scripts', 'daemon', 'main.mjs'), '// daemon\n');
  writeFileSync(path.join(root, 'bin', 'ccmem'), `#!/bin/sh\n: > ${JSON.stringify(markers.bin)}\n`, { mode: 0o755 });
  writeFileSync(path.join(root, 'hooks', 'hooks.json'), '{}\n');
  writeFileSync(path.join(root, 'commands', 'save.md'), '# save\n');
  writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'package.json'), '{"name":"ccmem"}\n');
  writeFileSync(path.join(root, 'package-lock.json'), '{}\n');
  writeFileSync(path.join(root, 'config.default.json'), '{}\n');
  return root;
}

function codexFile(root) {
  const entries = EVENTS.map(([event, mode]) => ({
    event,
    group: {
      hooks: [{
        type: 'command',
        command: `${NODE} --no-warnings --experimental-sqlite ${root}/scripts/hook.mjs ${mode} --agent codex`,
        timeout: 5
      }]
    }
  }));
  const hooks = {};
  for (const { event, group } of entries) (hooks[event] ??= []).push(group);
  return { text: `${JSON.stringify({ hooks }, null, 2)}\n`, entries };
}

function loaderReceipt(target, content) {
  return `${JSON.stringify({ target, createdFile: true, backup: null, content, installedAt: 1 }, null, 2)}\n`;
}

function world({ pathShadow = false, omitOptional = false, manifestFiles = 0 } = {}) {
  const sandbox = mkdtempSync(path.join(tmpdir(), 'ccmem-inspect-'));
  worlds.push(sandbox);
  const home = path.join(sandbox, 'home');
  const dataRoot = path.join(sandbox, 'data');
  const codexHome = path.join(sandbox, 'codex');
  const ompAgent = path.join(sandbox, 'omp-agent');
  const piAgent = path.join(sandbox, 'pi-agent');
  const launchAgentDir = path.join(sandbox, 'launchagents');
  const pathDir = path.join(sandbox, 'path-bin');
  const sentinel = path.join(sandbox, 'sentinel');
  for (const dir of [home, dataRoot, codexHome, ompAgent, piAgent, launchAgentDir, pathDir, sentinel,
    path.join(sandbox, 'tmp')]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const markers = {
    hook: path.join(sandbox, 'hook-executed'),
    bin: path.join(sandbox, 'bin-executed'),
    path: path.join(sandbox, 'path-executed'),
    launchctl: path.join(sandbox, 'launchctl-executed')
  };

  process.env.CCMEM_DATA_ROOT = dataRoot;
  delete process.env.CCMEM_CONFIG_PATH;
  writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));

  const repoRoot = sourceTree(markers);
  for (let i = 0; i < manifestFiles; i++) writeFileSync(path.join(repoRoot, 'commands', `${'x'.repeat(130)}-${i}.md`), '# sample\n');
  const releasePromise = cmdAdminReleaseBuild({ repoRoot, now: FIXED_NOW });

  const pluginLink = path.join(sandbox, 'plugins', 'ccmem');
  const binLink = path.join(sandbox, 'bin', 'ccmem');
  mkdirSync(path.dirname(pluginLink), { recursive: true });
  mkdirSync(path.dirname(binLink), { recursive: true });

  const run = (env, ...args) => spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'release', 'inspect', ...args], {
    cwd: sandbox, env, encoding: 'utf8'
  });

  const ready = releasePromise.then((release) => {
    symlinkSync(release.dir, pluginLink);
    symlinkSync(path.join(release.dir, 'bin', 'ccmem'), binLink);

    if (omitOptional) {
      unlinkSync(pluginLink);
      unlinkSync(binLink);
    } else {
      if (pathShadow) {
        writeFileSync(path.join(pathDir, 'ccmem'), `#!/bin/sh\n: > ${JSON.stringify(markers.path)}\n`, { mode: 0o755 });
      } else {
        symlinkSync(binLink, path.join(pathDir, 'ccmem'));
      }

      const plist = path.join(launchAgentDir, 'com.ccmem.daemon.plist');
      writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.ccmem.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE}</string>
    <string>--no-warnings</string>
    <string>--experimental-sqlite</string>
    <string>${release.dir}/scripts/daemon/main.mjs</string>
  </array>
</dict></plist>
`);

      const codex = codexFile(release.dir);
      writeFileSync(path.join(codexHome, 'hooks.json'), codex.text);
      mkdirSync(path.join(dataRoot, 'installs'), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dataRoot, 'installs', 'codex.json'), `${JSON.stringify({
        target: path.join(codexHome, 'hooks.json'), createdFile: true, backup: null, entries: codex.entries, installedAt: 1
      }, null, 2)}\n`);

      for (const [agent, agentDir, source] of [['omp', ompAgent, ompLoaderSource], ['pi', piAgent, piLoaderSource]]) {
        const content = source({ repoRoot: release.dir, execPath: NODE });
        const target = path.join(agentDir, 'extensions', 'ccmem.ts');
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
        writeFileSync(path.join(dataRoot, 'installs', `${agent}.json`), loaderReceipt(target, content));
      }
    }

    writeFileSync(path.join(dataRoot, 'release-state.json'), `${JSON.stringify({
      schema: 'ccmem-release-state-v1', at: '2027-02-01T00:00:00.000Z', current: release.id,
      previous: { plugin: { path: pluginLink, target: null }, bin: { path: binLink, target: null }, plist: { path: 'x', backup: 'y' } }
    }, null, 2)}\n`);
    return release;
  });

  // A fake launchctl that records any invocation: inspect must never call it.
  writeFileSync(path.join(sentinel, 'launchctl'), `#!/bin/sh\n: > ${JSON.stringify(markers.launchctl)}\n`, { mode: 0o755 });
  chmodSync(path.join(sentinel, 'launchctl'), 0o755);

  // A minimal environment: an inherited CCMEM_* or agent variable would select another path than the fixture's.
  const env = {
    HOME: home,
    TMPDIR: path.join(sandbox, 'tmp'),
    PATH: pathDir,
    CCMEM_TEST_MODE: '1',
    CCMEM_DATA_ROOT: dataRoot,
    CCMEM_PLUGIN_LINK: pluginLink,
    CCMEM_BIN_LINK: binLink,
    CCMEM_LAUNCHAGENT_DIR: launchAgentDir,
    CCMEM_LAUNCHCTL_BIN: path.join(sentinel, 'launchctl'),
    CODEX_HOME: codexHome,
    CCMEM_OMP_AGENT_DIR: ompAgent,
    CCMEM_PI_AGENT_DIR: piAgent
  };

  return ready.then((release) => ({
    sandbox, home, dataRoot, codexHome, ompAgent, piAgent, launchAgentDir, pathDir, sentinel, markers,
    pluginLink, binLink, release, env, run, files: () => snapshot(sandbox)
  }));
}

function routesOf(report) {
  return Object.fromEntries(report.routes.map((route) => [route.surface, route]));
}

function assertNoPaths(result, w) {
  for (const stream of [result.stdout, result.stderr]) {
    assert.equal(stream.includes(w.sandbox), false, 'the report names no local path');
    assert.equal(stream.includes(w.release.dir), false, 'the report names no local path');
  }
}

function assertNothingChanged(w, before) {
  assert.deepEqual(snapshot(w.sandbox), before, 'inspection left every fixture byte in place');
  for (const marker of [w.markers.hook, w.markers.bin, w.markers.path, w.markers.launchctl]) {
    assert.equal(existsSync(marker), false, 'inspection executed nothing it observed');
  }
  for (const name of readdirSync(w.dataRoot)) {
    assert.doesNotMatch(name, /^global\.db|\.db-(wal|shm)$/, 'inspection opened no database');
  }
}

test('inspect reports all declared surfaces, keeps runtime unknown, and writes or executes nothing', async () => {
  const w = await world();
  const before = w.files();
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr || JSON.stringify(result.stdout));
  assertNoPaths(result, w);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'ccmem-release-inspect-v1');
  assert.deepEqual(report.candidate, { id: FIXED_ID, integrity: 'verified', requiredMissing: [], mismatchCount: 0 });
  assert.deepEqual(report.recorded, { status: 'matches', current: FIXED_ID });
  const routes = routesOf(report);
  assert.deepEqual(Object.keys(routes), ['plugin', 'bin-link', 'path-cli', 'launchd-plist', 'codex-hook', 'omp-loader', 'pi-loader', 'marketplace']);
  assert.deepEqual(routes.plugin, { surface: 'plugin', status: 'matches', reason: 'route-matches', provenance: 'link' });
  assert.deepEqual(routes['bin-link'], { surface: 'bin-link', status: 'matches', reason: 'route-matches', provenance: 'link' });
  assert.deepEqual(routes['path-cli'], { surface: 'path-cli', status: 'matches', reason: 'route-matches', provenance: 'link' });
  assert.deepEqual(routes['launchd-plist'], { surface: 'launchd-plist', status: 'matches', reason: 'route-matches', provenance: 'unmanaged' });
  assert.deepEqual(routes['codex-hook'], { surface: 'codex-hook', status: 'matches', reason: 'route-matches', provenance: 'receipt' });
  // The verified artifact has no integrations/, so a loader that would load it lacks its extension closure.
  assert.deepEqual(routes['omp-loader'], { surface: 'omp-loader', status: 'incompatible', reason: 'route-candidate-missing-dependency', provenance: 'receipt' });
  assert.deepEqual(routes['pi-loader'], { surface: 'pi-loader', status: 'incompatible', reason: 'route-candidate-missing-dependency', provenance: 'receipt' });
  assert.deepEqual(routes.marketplace, { surface: 'marketplace', status: 'unknown', reason: 'route-marketplace-unknown', provenance: 'unknown' });
  assert.deepEqual(report.runtime, { loadedJob: 'unknown', runningBuild: 'unknown', legacyWriteExclusion: 'unknown' });
  assertNothingChanged(w, before);
});

test('inspect text output carries the same fixed facts and no local paths', async () => {
  const w = await world();
  const result = w.run(w.env, FIXED_ID);
  assert.equal(result.status, 0, result.stderr);
  assertNoPaths(result, w);
  assert.match(result.stdout, /^ccmem: release inspect 2027-02-01T00-00-00-000Z$/m);
  assert.match(result.stdout, /^candidate: verified$/m);
  assert.match(result.stdout, /^route plugin matches route-matches link$/m);
  assert.match(result.stdout, /^route path-cli matches route-matches link$/m);
  assert.match(result.stdout, /^route omp-loader incompatible route-candidate-missing-dependency receipt$/m);
  assert.match(result.stdout, /^runtime loaded-job=unknown running-build=unknown legacy-write-exclusion=unknown$/m);
});

test('an earlier PATH executable shadows the configured link', async () => {
  const w = await world({ pathShadow: true });
  const before = snapshot(w.sandbox);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const routes = routesOf(JSON.parse(result.stdout));
  assert.deepEqual(routes['path-cli'], { surface: 'path-cli', status: 'differs', reason: 'route-path-shadow', provenance: 'unmanaged' });
  // mutation: drop the comparison in the PATH observer -> this route reports matches, red
  assertNothingChanged(w, before);
});

test('a stale install receipt is unknown, never matches', async () => {
  const w = await world();
  writeFileSync(path.join(w.dataRoot, 'installs', 'codex.json'), `${JSON.stringify({
    target: path.join(w.sandbox, 'elsewhere', 'hooks.json'), createdFile: true, backup: null, entries: [], installedAt: 1
  }, null, 2)}\n`);
  const before = snapshot(w.sandbox);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const route = routesOf(JSON.parse(result.stdout))['codex-hook'];
  // mutation: skip the receipt comparison -> the file alone reports matches, red
  assert.deepEqual(route, { surface: 'codex-hook', status: 'unknown', reason: 'route-receipt-stale', provenance: 'unknown' });
  assertNothingChanged(w, before);
});

test('a selected-release record naming another ID differs', async () => {
  const w = await world();
  writeFileSync(path.join(w.dataRoot, 'release-state.json'), `${JSON.stringify({
    schema: 'ccmem-release-state-v1', at: '2027-02-01T00:00:00.000Z', current: OTHER_ID,
    previous: { plugin: { path: 'x', target: null } }
  }, null, 2)}\n`);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.recorded, { status: 'differs', current: OTHER_ID });
  assertNoPaths(result, w);
});

test('omp and pi resolving to one physical loader are unknown and flagged shared', async () => {
  const w = await world();
  // Both agents point at the same extensions/ccmem.ts; the inspector must not attribute it to either.
  rmSync(path.join(w.sandbox, 'pi-agent'), { recursive: true, force: true });
  symlinkSync(w.ompAgent, path.join(w.sandbox, 'pi-agent'));
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const routes = routesOf(JSON.parse(result.stdout));
  // mutation: drop the physical-alias dedupe -> both loaders report matches/incompatible, red
  assert.deepEqual(routes['omp-loader'], { surface: 'omp-loader', status: 'unknown', reason: 'route-shared-loader', provenance: 'unknown' });
  assert.deepEqual(routes['pi-loader'], { surface: 'pi-loader', status: 'unknown', reason: 'route-shared-loader', provenance: 'unknown' });
});

test('malformed, symlinked and oversize configuration is unknown with a fixed reason', async () => {
  const w = await world();
  writeFileSync(path.join(w.codexHome, 'hooks.json'), '{ not json\n');
  const plist = path.join(w.launchAgentDir, 'com.ccmem.daemon.plist');
  const elsewhere = path.join(w.sandbox, 'plist-target');
  writeFileSync(elsewhere, readFileSync(plist));
  rmSync(plist);
  symlinkSync(elsewhere, plist);
  writeFileSync(path.join(w.ompAgent, 'extensions', 'ccmem.ts'), 'x'.repeat(256 * 1024 + 1));
  const before = snapshot(w.sandbox);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assertNoPaths(result, w);
  const routes = routesOf(JSON.parse(result.stdout));
  assert.deepEqual(routes['codex-hook'], { surface: 'codex-hook', status: 'unknown', reason: 'route-malformed', provenance: 'unknown' });
  // A symlinked plist leaf is outside the supported observation; mutation: remove O_NOFOLLOW/lstat check -> read and
  // compared, red.
  assert.deepEqual(routes['launchd-plist'], { surface: 'launchd-plist', status: 'unknown', reason: 'route-unsupported', provenance: 'unknown' });
  assert.deepEqual(routes['omp-loader'], { surface: 'omp-loader', status: 'unknown', reason: 'route-oversize', provenance: 'unknown' });
  assertNothingChanged(w, before);
});

test('an uninstalled optional surface is absent, not unknown', async () => {
  const w = await world({ omitOptional: true });
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const routes = routesOf(JSON.parse(result.stdout));
  for (const surface of ['plugin', 'bin-link', 'path-cli', 'launchd-plist', 'codex-hook', 'omp-loader', 'pi-loader']) {
    assert.deepEqual(routes[surface], { surface, status: 'absent', reason: 'route-absent', provenance: 'absent' });
  }
  assert.deepEqual(routes.marketplace, { surface: 'marketplace', status: 'unknown', reason: 'route-marketplace-unknown', provenance: 'unknown' });
});

test('an invalid candidate exits 1 and reports only bounded facts', async () => {
  const w = await world();
  writeFileSync(path.join(w.release.dir, 'scripts', 'cli.mjs'), '// tampered\n');
  const before = snapshot(w.sandbox);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  assertNoPaths(result, w);
  const report = JSON.parse(result.stdout);
  assert.equal(report.candidate.id, FIXED_ID);
  assert.equal(report.candidate.integrity, 'invalid');
  assert.equal(report.candidate.mismatchCount, 1);
  assert.deepEqual(report.runtime, { loadedJob: 'unknown', runningBuild: 'unknown', legacyWriteExclusion: 'unknown' });
  assertNothingChanged(w, before);
});

test('malformed candidate metadata exits 1 without echoing the metadata', async () => {
  const w = await world();
  writeFileSync(path.join(w.release.dir, 'build-info.json'), '{ broken\n');
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  assertNoPaths(result, w);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.candidate, { id: FIXED_ID, integrity: 'invalid', requiredMissing: [], mismatchCount: null });
  assert.equal(report.routes.every((route) => route.status === 'unknown' && route.reason === 'route-invalid-candidate'), true);
});

test('bad arguments exit 64 and name no local path', async () => {
  const w = await world();
  const before = snapshot(w.sandbox);
  for (const args of [[], [FIXED_ID, 'extra'], [FIXED_ID, '--bogus'], ['../outside'], ['--json']]) {
    const result = w.run(w.env, ...args);
    assert.equal(result.status, 64, `inspect ${args.join(' ')} is an input error`);
    assertNoPaths(result, w);
  }
  assertNothingChanged(w, before);
});

test('an unrecognized ccmem-looking Codex hook is unknown, never absent or matches', async () => {
  const w = await world();
  const hooksFile = path.join(w.codexHome, 'hooks.json');
  const parsed = JSON.parse(readFileSync(hooksFile, 'utf8'));
  parsed.hooks.Stop[0].hooks[0].command = parsed.hooks.Stop[0].hooks[0].command.replace('--agent codex', '--agent codex --custom');
  writeFileSync(hooksFile, `${JSON.stringify(parsed, null, 2)}\n`);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  // mutation: treat a non-generated command as absent -> this route reports matches, red
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['codex-hook'],
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unowned', provenance: 'unknown' });
  assertNoPaths(result, w);
});

test('short bytes shaped like ccmem without an install record are unowned, not matches', async () => {
  const w = await world();
  rmSync(path.join(w.dataRoot, 'installs', 'codex.json'));
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['codex-hook'],
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unowned', provenance: 'unknown' });
});

test('a plist with an ambiguous main or no Label is unknown', async () => {
  const w = await world();
  const plist = path.join(w.launchAgentDir, 'com.ccmem.daemon.plist');
  const text = readFileSync(plist, 'utf8');
  writeFileSync(plist, text.replace('</array>', `    <string>${w.release.dir}/scripts/daemon/main.mjs</string>\n  </array>`));
  const ambiguous = w.run(w.env, FIXED_ID, '--json');
  assert.equal(ambiguous.status, 0, ambiguous.stderr);
  assert.deepEqual(routesOf(JSON.parse(ambiguous.stdout))['launchd-plist'],
    { surface: 'launchd-plist', status: 'unknown', reason: 'route-ambiguous', provenance: 'unknown' });

  writeFileSync(plist, text.replace(/<key>Label<\/key><string>[^<]*<\/string>/, ''));
  const unlabeled = w.run(w.env, FIXED_ID, '--json');
  assert.equal(unlabeled.status, 0, unlabeled.stderr);
  assert.deepEqual(routesOf(JSON.parse(unlabeled.stdout))['launchd-plist'],
    { surface: 'launchd-plist', status: 'unknown', reason: 'route-ambiguous', provenance: 'unknown' });
});

test('a loader whose receipt content or target is stale is unknown', async () => {
  const w = await world();
  const receiptFile = path.join(w.dataRoot, 'installs', 'omp.json');
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  writeFileSync(receiptFile, `${JSON.stringify({ ...receipt, content: `${receipt.content}// edited\n` }, null, 2)}\n`);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  // mutation: compare only the target -> the edited loader reports incompatible/matches, red
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['omp-loader'],
    { surface: 'omp-loader', status: 'unknown', reason: 'route-receipt-stale', provenance: 'unknown' });
});

test('a loader that is not ccmem-generated, or lacks its record, is unknown', async () => {
  const w = await world();
  const loader = path.join(w.piAgent, 'extensions', 'ccmem.ts');
  writeFileSync(loader, 'export default 1;\n');
  const edited = w.run(w.env, FIXED_ID, '--json');
  assert.equal(edited.status, 0, edited.stderr);
  assert.deepEqual(routesOf(JSON.parse(edited.stdout))['pi-loader'],
    { surface: 'pi-loader', status: 'unknown', reason: 'route-malformed', provenance: 'unknown' });

  rmSync(path.join(w.dataRoot, 'installs', 'omp.json'));
  const unrecorded = w.run(w.env, FIXED_ID, '--json');
  assert.equal(unrecorded.status, 0, unrecorded.stderr);
  assert.deepEqual(routesOf(JSON.parse(unrecorded.stdout))['omp-loader'],
    { surface: 'omp-loader', status: 'unknown', reason: 'route-unowned', provenance: 'unknown' });
});

test('a legacy release root that #685 still accepts is inspected, not repaired or chmodded', async () => {
  const w = await world();
  // Reading a legacy 0755 root is allowed by #685 (it refuses 0770 for new publication); inspect must not change modes.
  chmodSync(path.join(w.dataRoot, 'releases'), 0o755);
  const before = w.files();
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).candidate.integrity, 'verified');
  assert.deepEqual(w.files(), before);
});


test('Codex hook definitions in config.toml make the JSON route unprovable, even when hooks.json matches', async () => {
  const w = await world();
  writeFileSync(path.join(w.codexHome, 'config.toml'), '[hooks.Stop]\ncommand = "true"\n');
  const before = w.files();
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['codex-hook'],
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unsupported', provenance: 'unknown' });
  assertNothingChanged(w, before);
});

test('an inspected-but-malformed Codex hooks file stays unknown while the loader route still reports', async () => {
  const w = await world();
  writeFileSync(path.join(w.codexHome, 'hooks.json'), '{"hooks":{"Stop":"not an array"}}\n');
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  const routes = routesOf(JSON.parse(result.stdout));
  assert.equal(routes['codex-hook'].reason, 'route-malformed');
  assert.equal(routes['omp-loader'].reason, 'route-candidate-missing-dependency');
});

test('a loader naming an unverified root remains unknown even when its bytes are ccmem-generated', async () => {
  const w = await world();
  const target = path.join(w.ompAgent, 'extensions', 'ccmem.ts');
  const other = path.join(w.sandbox, 'other-release');
  const content = ompLoaderSource({ repoRoot: other, execPath: NODE });
  writeFileSync(target, content);
  writeFileSync(path.join(w.dataRoot, 'installs', 'omp.json'), loaderReceipt(target, content));
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['omp-loader'],
    { surface: 'omp-loader', status: 'unknown', reason: 'route-unverified-target', provenance: 'receipt' });
});

test('an extension file merely present on disk is not verified closure, so the loader stays incompatible', async () => {
  const w = await world();
  // #685 publishes no integrations/ payload. A file dropped in afterwards is outside the verified manifest, and the
  // inspector must require the *verified* closure, not the presence of a path it can see.
  const ext = path.join(w.release.dir, 'integrations', 'omp');
  mkdirSync(ext, { recursive: true });
  mkdirSync(path.join(w.release.dir, 'integrations', 'shared'), { recursive: true });
  writeFileSync(path.join(ext, 'ccmem-extension.ts'), '// extension\n');
  writeFileSync(path.join(w.release.dir, 'integrations', 'shared', 'hook-runner.ts'), '// runner\n');
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.candidate.integrity, 'invalid');
  assert.equal(report.routes.every((entry) => entry.reason === 'route-invalid-candidate'), true);
  assertNoPaths(result, w);
});

test('an oversize candidate payload refuses the inspection with a fixed code and no path', async () => {
  const w = await world();
  // A published artifact larger than the inspection budget is a refusal, not a silent partial read.
  const big = path.join(w.release.dir, 'scripts', 'big.mjs');
  writeFileSync(big, 'x'.repeat(9 * 1024 * 1024));
  const info = JSON.parse(readFileSync(path.join(w.release.dir, 'build-info.json'), 'utf8'));
  info.files['scripts/big.mjs'] = sha256(big);
  writeFileSync(path.join(w.release.dir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
  const before = w.files();
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  assertNoPaths(result, w);
  assert.equal(result.stderr.trim(), 'ccmem: release-inspect-refused');
  assert.deepEqual(w.files(), before);
});

test('a required entrypoint absent from a verified-looking artifact is named, and routes stay unknown', async () => {
  const w = await world();
  rmSync(path.join(w.release.dir, 'scripts', 'hook.mjs'));
  const info = JSON.parse(readFileSync(path.join(w.release.dir, 'build-info.json'), 'utf8'));
  delete info.files['scripts/hook.mjs'];
  writeFileSync(path.join(w.release.dir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
  const result = w.run(w.env, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.candidate.requiredMissing, ['scripts/hook.mjs']);
  assert.equal(report.routes.every((entry) => entry.reason === 'route-invalid-candidate'), true);
  assertNoPaths(result, w);
});

function observedRoute(w, surface, env = w.env) {
  const result = w.run(env, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assertNoPaths(result, w);
  return routesOf(JSON.parse(result.stdout))[surface];
}

test('a leading empty PATH component examines the declared working directory first', async () => {
  const w = await world();
  writeFileSync(path.join(w.sandbox, 'ccmem'), `#!/bin/sh\n: > ${JSON.stringify(w.markers.path)}\n`, { mode: 0o755 });
  const before = w.files();
  assert.deepEqual(observedRoute(w, 'path-cli', { ...w.env, PATH: `${path.delimiter}${w.pathDir}` }),
    { surface: 'path-cli', status: 'differs', reason: 'route-path-shadow', provenance: 'unmanaged' });
  assertNothingChanged(w, before);
});

test('a TOML-only Codex hook is unprovable rather than absent', async () => {
  const w = await world({ omitOptional: true });
  writeFileSync(path.join(w.codexHome, 'config.toml'), '[hooks.Stop]\ncommand = "true"\n');
  const before = w.files();
  assert.deepEqual(observedRoute(w, 'codex-hook'),
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unsupported', provenance: 'unknown' });
  assertNothingChanged(w, before);
});

test('Codex JSON missing under a present receipt is stale', async () => {
  const w = await world();
  unlinkSync(path.join(w.codexHome, 'hooks.json'));
  assert.deepEqual(observedRoute(w, 'codex-hook'),
    { surface: 'codex-hook', status: 'unknown', reason: 'route-receipt-stale', provenance: 'unknown' });
});

test('a generated Codex Stop hook duplicated under the wrong event is not proven', async () => {
  const w = await world();
  const file = path.join(w.codexHome, 'hooks.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  parsed.hooks.SessionStart.push(parsed.hooks.Stop[0]);
  writeFileSync(file, JSON.stringify(parsed));
  assert.deepEqual(observedRoute(w, 'codex-hook'),
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unowned', provenance: 'unknown' });
});

for (const shape of ['nested arguments only', 'explicit Program override', 'commented-out arguments']) {
  test(`a plist with ${shape} does not prove the daemon route`, async () => {
    const w = await world();
    const file = path.join(w.launchAgentDir, 'com.ccmem.daemon.plist');
    const original = readFileSync(file, 'utf8');
    const text = shape === 'explicit Program override' ? original.replace('</dict>', '<key>Program</key><string>/unobserved/other</string></dict>')
      : original.replace(/<key>ProgramArguments<\/key>\s*<array>[\s\S]*?<\/array>/, args => shape === 'nested arguments only'
        ? `<key>Other</key><dict>${args}</dict>` : `<!-- ${args} -->`);
    assert.notEqual(text, original);
    writeFileSync(file, text);
    assert.deepEqual(observedRoute(w, 'launchd-plist'),
      { surface: 'launchd-plist', status: 'unknown', reason: 'route-ambiguous', provenance: 'unknown' });
  });
}

test('an unobserved plist target alias does not prove a different artifact', async () => {
  const w = await world();
  const alias = path.join(w.sandbox, 'release-alias');
  symlinkSync(w.release.dir, alias);
  const file = path.join(w.launchAgentDir, 'com.ccmem.daemon.plist');
  writeFileSync(file, readFileSync(file, 'utf8').replace(w.release.dir, alias));
  assert.deepEqual(observedRoute(w, 'launchd-plist'),
    { surface: 'launchd-plist', status: 'unknown', reason: 'route-unverified-target', provenance: 'unmanaged' });
});

test('the read-only witness detects a link retarget to identical bytes', async () => {
  const w = await world();
  const link = path.join(w.sandbox, 'witness');
  for (const name of ['left', 'right']) writeFileSync(path.join(w.sandbox, name), 'identical');
  symlinkSync('left', link);
  const before = w.files();
  unlinkSync(link);
  symlinkSync('right', link);
  assert.notDeepEqual(w.files(), before);
});

function guardedInspect(w, ...args) {
  return spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', '--permission',
    `--allow-fs-read=${ROOT}`, `--allow-fs-read=${w.sandbox}`, CLI, 'admin', 'release', 'inspect', ...args], {
    cwd: w.sandbox, env: w.env, encoding: 'utf8'
  });
}

test('inspection reports with writes and subprocesses denied', async () => {
  const w = await world();
  const before = w.files();
  const result = guardedInspect(w, FIXED_ID, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).candidate.integrity, 'verified');
  assert.deepEqual(routesOf(JSON.parse(result.stdout))['codex-hook'],
    { surface: 'codex-hook', status: 'matches', reason: 'route-matches', provenance: 'receipt' });
  assertNothingChanged(w, before);

  const invalid = guardedInspect(w, '../not-a-release', '--json');
  assert.equal(invalid.status, 64, invalid.stderr);
  assertNoPaths(invalid, w);
  assertNothingChanged(w, before);
});

test('a verified artifact exceeding the inspection manifest budget is a fixed refusal, not corrupt', async () => {
  const w = await world({ manifestFiles: 1400 });
  assert(readFileSync(path.join(w.release.dir, 'build-info.json')).length > 256 * 1024);
  const before = w.files();
  const result = guardedInspect(w, FIXED_ID, '--json');
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'ccmem: release-inspect-refused');
  assert.equal(result.stdout, '');
  assertNothingChanged(w, before);
});

test('link and PATH observation resolve parent traversal after a symlink', async () => {
  const w = await world();
  const alternate = path.join(w.sandbox, 'alternate');
  mkdirSync(path.join(alternate, 'work'), { recursive: true });
  symlinkSync(path.join(alternate, 'work'), path.join(w.sandbox, 'portal'));
  const relativeBin = path.relative(w.sandbox, path.join(w.release.dir, 'bin'));
  const elsewhere = path.join(alternate, relativeBin);
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(path.join(elsewhere, 'ccmem'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const traverse = `${w.sandbox}/portal/../${relativeBin}`;
  unlinkSync(w.binLink);
  symlinkSync(`${traverse}/ccmem`, w.binLink);
  assert.deepEqual(observedRoute(w, 'bin-link'),
    { surface: 'bin-link', status: 'differs', reason: 'route-differs', provenance: 'link' });
});

test('PATH consults the physical parent of a symlinked directory', async () => {
  const w = await world();
  const elsewhere = path.join(w.sandbox, 'alternate');
  mkdirSync(path.join(elsewhere, 'work'), { recursive: true });
  symlinkSync(path.join(elsewhere, 'work'), path.join(w.sandbox, 'portal'));
  mkdirSync(path.join(elsewhere, 'path-bin'));
  writeFileSync(path.join(elsewhere, 'path-bin', 'ccmem'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.deepEqual(observedRoute(w, 'path-cli', { ...w.env, PATH: `${w.sandbox}/portal/../path-bin` }),
    { surface: 'path-cli', status: 'differs', reason: 'route-path-shadow', provenance: 'unmanaged' });
});

test('a non-Node launchd command carrying the candidate script as text is unknown', async () => {
  const w = await world();
  const file = path.join(w.launchAgentDir, 'com.ccmem.daemon.plist');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace(/<string>[^<]*<\/string>\s*<string>--no-warnings<\/string>\s*<string>--experimental-sqlite<\/string>/, '<string>/usr/bin/echo</string>'));
  assert.deepEqual(observedRoute(w, 'launchd-plist'),
    { surface: 'launchd-plist', status: 'unknown', reason: 'route-ambiguous', provenance: 'unknown' });
});

test('the Codex route does not claim ownership of a command the installer refuses to generate', async () => {
  const w = await world();
  for (const file of [path.join(w.codexHome, 'hooks.json'), path.join(w.dataRoot, 'installs', 'codex.json')]) {
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replaceAll(`${NODE} --no-warnings`, `${w.sandbox}/node~wrapper --no-warnings`));
  }
  assert.deepEqual(observedRoute(w, 'codex-hook'),
    { surface: 'codex-hook', status: 'unknown', reason: 'route-unowned', provenance: 'unknown' });
});
