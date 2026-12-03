import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #625 residual: an install writes an absolute node path into the agent's hooks. The pi install here recorded nvm's
// versioned node (v22.23.4); `nvm uninstall` of that version would make every pi hook fail with nothing saying so.
// Install now prefers an unversioned node that can run the hooks, and diagnose names a recorded node that is gone,
// with the command that fixes it. Temp dirs only: no real ~/.pi, ~/.omp, ~/.codex or ~/.claude/ccmem.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const NODE = process.execPath;
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-install-node-'));
test.after(() => rmSync(base, { recursive: true, force: true }));

const { resolveHookNodePath, installedNodePaths } = await import('../../scripts/lib/install/node-path.mjs');

// A stable-looking node that really runs (a symlink to this node), and one that exists but cannot start.
const stable = path.join(base, 'usr-local-bin', 'node');
mkdirSync(path.dirname(stable), { recursive: true });
symlinkSync(NODE, stable);
const broken = path.join(base, 'homebrew', 'node');
mkdirSync(path.dirname(broken), { recursive: true });
writeFileSync(broken, '#!/bin/sh\nexit 1\n');
chmodSync(broken, 0o755);
const nvm = '/home/x/.nvm/versions/node/v22.23.4/bin/node';

test('install records an unversioned node that can run the hooks, not the versioned one running the install (#625)', () => {
  // mutation: return execPath first -> the nvm path is recorded, red
  assert.equal(resolveHookNodePath({ env: {}, fallbacks: [stable], execPath: nvm }), stable);
  // A fallback that exists but cannot start is passed over (this machine's /opt/homebrew/bin/node).
  // mutation: drop the canRunHooks probe -> the broken node is recorded, red
  assert.equal(resolveHookNodePath({ env: {}, fallbacks: [broken, stable], execPath: nvm }), stable);
  assert.equal(resolveHookNodePath({ env: {}, fallbacks: [broken, path.join(base, 'missing')], execPath: nvm }), nvm, 'nothing better: the running node');
  assert.equal(resolveHookNodePath({ env: { CCMEM_INSTALL_NODE_PATH: stable }, fallbacks: [broken], execPath: nvm }), stable, 'the explicit override');
});

function cli(name) {
  const dirs = { dataRoot: path.join(base, name, 'data'), agentDir: path.join(base, name, 'pi-agent'), home: path.join(base, name, 'home') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  // The config's fallback list is the same one the daemon install uses.
  writeFileSync(path.join(dirs.dataRoot, 'config.json'), JSON.stringify({ daemon: { platform_install_fallback_node_paths: [broken, stable] } }));
  const env = { ...process.env, HOME: dirs.home, CCMEM_DATA_ROOT: dirs.dataRoot, CCMEM_PI_AGENT_DIR: dirs.agentDir, CCMEM_TEST_MODE: '1',
    CODEX_HOME: path.join(base, name, 'codex'), CCMEM_OMP_AGENT_DIR: path.join(base, name, 'omp-agent'), CCMEM_LAUNCHAGENT_DIR: path.join(base, name, 'la') };
  for (const key of ['CCMEM_CONFIG_PATH', 'CCMEM_INSTALL_NODE_PATH', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'CCMEM_INTERNAL']) delete env[key];
  const run = (...args) => spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, ...args], { cwd: ROOT, encoding: 'utf8', env });
  return { dirs, run };
}

test('ccmem install pi writes the resolved node into the loader and says which one (#625)', () => {
  const { dirs, run } = cli('install');
  const installed = run('install', 'pi');
  assert.equal(installed.status, 0, installed.stderr);
  // mutation: pass process.execPath to installPi again -> the loader names this node, not the stable one, red
  assert.match(readFileSync(path.join(dirs.agentDir, 'extensions', 'ccmem.ts'), 'utf8'), new RegExp(`node: '${stable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
  assert.ok(installed.stdout.includes(`ccmem: the hooks will run ${stable}\n`), installed.stdout);
  assert.deepEqual(installedNodePaths(dirs.dataRoot), [{ agent: 'pi', node: stable, exists: true }]);
});

test('diagnose fails on an install whose recorded node is gone and names the reinstall command (#625)', () => {
  const { dirs, run } = cli('gone');
  assert.equal(run('install', 'pi').status, 0);
  const healthy = run('admin', '--', 'diagnose');
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.doesNotMatch(healthy.stdout, /FAIL install/);

  // The node is removed, as `nvm uninstall` would.
  rmSync(stable);
  try {
    const result = run('admin', '--', 'diagnose');
    // mutation: drop the exitCode = 1 -> status 0, red
    assert.equal(result.status, 1, result.stdout);
    // mutation: drop the FAIL loop (or report exists: true) -> no line, red
    assert.match(result.stdout, new RegExp(`^ccmem: FAIL install pi: its hooks run ${stable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, which no longer exists, so every pi hook fails -- fix: ccmem uninstall pi && ccmem install pi$`, 'm'));
    const json = JSON.parse(run('admin', '--', 'diagnose', '--json').stdout);
    assert.deepEqual(json.install_node_paths, [{ agent: 'pi', node: stable, exists: false }]);
    // The printed fix works: uninstall, then install, which now resolves past the missing node.
    assert.equal(run('uninstall', 'pi').status, 0);
    const reinstalled = run('install', 'pi');
    assert.equal(reinstalled.status, 0, reinstalled.stderr);
    assert.ok(reinstalled.stdout.includes(`ccmem: the hooks will run ${NODE}\n`), reinstalled.stdout);
    assert.equal(run('admin', '--', 'diagnose').status, 0);
  } finally {
    symlinkSync(NODE, stable);
  }
});
