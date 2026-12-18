import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `ccmem install pi` (#577) writes one file into the person's pi agent directory: extensions/ccmem.ts, which pi
// auto-loads. Every case runs on a temp CCMEM_PI_AGENT_DIR / data root / HOME; the real ~/.pi is never read or written.
// What these pin: the loader and its manifest appear and disappear together, the person's other extensions are never
// touched, a file that was there comes back byte for byte, and pi never shares omp's directory (both would own the
// same extensions/ccmem.ts).
process.env.CCMEM_TEST_MODE = '1';
const scratch = mkdtempSync(path.join(tmpdir(), 'ccmem-install-pi-'));
process.env.CCMEM_PI_AGENT_DIR = path.join(scratch, 'env-agent-dir-never-used');
process.env.CCMEM_DATA_ROOT = path.join(scratch, 'env-data-root');

const { getPiAgentDir, installPi, uninstallPi, piLoaderSource } = await import('../../scripts/lib/install/pi.mjs');

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const EXEC = '/opt/fake/bin/node';
const REPO = '/opt/fake/ccmem';
const LOADER = [
  '// Written by `ccmem install pi`; `ccmem uninstall pi` removes it.',
  "import { createCcmemPiExtension } from '/opt/fake/ccmem/integrations/pi/ccmem-extension.ts';",
  "export default createCcmemPiExtension({ node: '/opt/fake/bin/node', hookScript: '/opt/fake/ccmem/scripts/hook.mjs' });",
  ''
].join('\n');
const FOREIGN = "export default function (pi) { pi.on('session_start', () => {}); }\n";

let caseNo = 0;
function freshDirs() {
  caseNo += 1;
  const base = path.join(scratch, `case-${caseNo}`);
  mkdirSync(base);
  const agentDir = path.join(base, 'agent');
  return { base, agentDir, dataRoot: path.join(base, 'data'), target: path.join(agentDir, 'extensions', 'ccmem.ts') };
}

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const mode = (file) => statSync(file).mode & 0o777;
const manifestFile = (dirs) => path.join(dirs.dataRoot, 'installs', 'pi.json');

test('install pi writes the loader 0600 and its manifest, a re-run changes nothing, uninstall removes both; siblings untouched', () => {
  const dirs = freshDirs();
  const extensions = path.dirname(dirs.target);
  mkdirSync(extensions, { recursive: true });
  const siblings = ['orca-agent-status.ts', 'magpie.ts'].map((name) => path.join(extensions, name));
  for (const file of siblings) writeFileSync(file, `// ${path.basename(file)}\nexport default function () {}\n`);
  const before = siblings.map(sha);

  const first = installPi({ agentDir: dirs.agentDir, dataRoot: dirs.dataRoot, repoRoot: REPO, execPath: EXEC });
  assert.equal(first.changed, true);
  assert.equal(readFileSync(dirs.target, 'utf8'), LOADER);
  assert.equal(mode(dirs.target), 0o600);
  assert.equal(mode(manifestFile(dirs)), 0o600);
  assert.equal(JSON.parse(readFileSync(manifestFile(dirs), 'utf8')).target, dirs.target);

  const second = installPi({ agentDir: dirs.agentDir, dataRoot: dirs.dataRoot, repoRoot: REPO, execPath: EXEC });
  assert.deepEqual(second, { changed: false, diff: '', backup: null });

  const removed = uninstallPi({ agentDir: dirs.agentDir, dataRoot: dirs.dataRoot });
  assert.equal(removed.changed, true);
  assert.equal(existsSync(dirs.target), false);
  // mutation: skip the manifest removal on uninstall -> the manifest survives, red
  assert.equal(existsSync(manifestFile(dirs)), false);
  assert.deepEqual(siblings.map(sha), before);
  assert.deepEqual(readdirSync(extensions).sort(), ['magpie.ts', 'orca-agent-status.ts']);
});

test('a pre-existing ccmem.ts is backed up under a name pi does not load and restored byte for byte', () => {
  const dirs = freshDirs();
  mkdirSync(path.dirname(dirs.target), { recursive: true });
  writeFileSync(dirs.target, FOREIGN);
  const result = installPi({ agentDir: dirs.agentDir, dataRoot: dirs.dataRoot, repoRoot: REPO, execPath: EXEC });
  assert.match(path.basename(result.backup), /^ccmem\.ts\.bak\.\d+$/);
  uninstallPi({ agentDir: dirs.agentDir, dataRoot: dirs.dataRoot });
  assert.equal(readFileSync(dirs.target, 'utf8'), FOREIGN);
});

test('getPiAgentDir: CCMEM_PI_AGENT_DIR, then PI_CODING_AGENT_DIR, then ~/.pi/agent', () => {
  // mutation: swap the first two -> red
  assert.equal(getPiAgentDir({ CCMEM_PI_AGENT_DIR: '/c/agent', PI_CODING_AGENT_DIR: '/x/agent' }), '/c/agent');
  assert.equal(getPiAgentDir({ PI_CODING_AGENT_DIR: '/x/agent' }), '/x/agent');
  assert.equal(getPiAgentDir({}), path.join(os.homedir(), '.pi', 'agent'));
});

function cli(dirs, extraEnv) {
  const home = path.join(dirs.base, 'home');
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, CCMEM_DATA_ROOT: dirs.dataRoot, ...extraEnv };
  for (const name of ['CCMEM_PI_AGENT_DIR', 'CCMEM_OMP_AGENT_DIR', 'PI_CODING_AGENT_DIR', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR']) {
    if (!(name in extraEnv)) delete env[name];
  }
  return { home, run: (...args) => spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, ...args], { cwd: ROOT, encoding: 'utf8', env }) };
}

test('ccmem install pi prints the directory and the diff; uninstall undoes it', () => {
  const dirs = freshDirs();
  const { home, run } = cli(dirs, { CCMEM_PI_AGENT_DIR: dirs.agentDir });
  const installed = run('install', 'pi');
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(installed.stdout.includes(`pi agent directory ${dirs.agentDir} `), installed.stdout);
  assert.match(installed.stdout, /^\+ export default createCcmemPiExtension/m);
  assert.equal(readFileSync(dirs.target, 'utf8'), piLoaderSource({ repoRoot: path.join(dirs.dataRoot, 'current'), execPath: NODE }));
  assert.match(run('install', 'pi').stdout, /already installed; nothing changed/);
  const removed = run('uninstall', 'pi');
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(dirs.target), false);
  assert.deepEqual(readdirSync(home), [], 'nothing may be written under HOME');
});

test('ccmem install pi refuses when its extensions directory is omp\'s (PI_CODING_AGENT_DIR shared by both)', () => {
  const dirs = freshDirs();
  for (const extraEnv of [{ PI_CODING_AGENT_DIR: dirs.agentDir }, { CCMEM_PI_AGENT_DIR: dirs.agentDir, CCMEM_OMP_AGENT_DIR: dirs.agentDir }]) {
    const { run } = cli(dirs, extraEnv);
    const result = run('install', 'pi');
    // mutation: drop the shared-directory check -> exit 0 and a loader written, red
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /is also omp's extension loader \(its agent directory resolves there\)/);
    assert.equal(existsSync(dirs.target), false);
    assert.equal(existsSync(manifestFile(dirs)), false);
  }
});

test('ccmem install pi refuses where omp is installed, even when omp\'s current env points elsewhere (review)', () => {
  const dirs = freshDirs();
  const omp = cli(dirs, { CCMEM_OMP_AGENT_DIR: dirs.agentDir });
  assert.equal(omp.run('install', 'omp').status, 0);
  const ompLoader = readFileSync(dirs.target, 'utf8');
  const { run } = cli(dirs, { CCMEM_PI_AGENT_DIR: dirs.agentDir, CCMEM_OMP_AGENT_DIR: path.join(dirs.base, 'elsewhere') });
  const result = run('install', 'pi');
  // mutation: compare only against omp's env-resolved directory -> pi overwrites omp's loader, red
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /is also omp's extension loader \(installed there\)/);
  assert.equal(readFileSync(dirs.target, 'utf8'), ompLoader);
  assert.equal(existsSync(manifestFile(dirs)), false);
});

test('ccmem install omp refuses where pi is installed or explicitly pointed (review)', () => {
  const dirs = freshDirs();
  const pi = cli(dirs, { CCMEM_PI_AGENT_DIR: dirs.agentDir, CCMEM_OMP_AGENT_DIR: path.join(dirs.base, 'omp-elsewhere') });
  assert.equal(pi.run('install', 'pi').status, 0);
  const piLoader = readFileSync(dirs.target, 'utf8');
  const ompManifest = path.join(dirs.dataRoot, 'installs', 'omp.json');

  // pi installed there, its env now elsewhere: refused through pi's install record.
  const byManifest = cli(dirs, { CCMEM_OMP_AGENT_DIR: dirs.agentDir, CCMEM_PI_AGENT_DIR: path.join(dirs.base, 'pi-elsewhere') }).run('install', 'omp');
  // mutation: no shared-directory check on install omp -> exit 0 and pi's loader replaced, red
  assert.equal(byManifest.status, 1, byManifest.stdout);
  assert.match(byManifest.stderr, /is also pi's extension loader \(installed there\)/);

  // pi explicitly pointed at the same directory.
  const otherDirs = freshDirs();
  const byEnv = cli(otherDirs, { CCMEM_OMP_AGENT_DIR: otherDirs.agentDir, CCMEM_PI_AGENT_DIR: otherDirs.agentDir }).run('install', 'omp');
  assert.equal(byEnv.status, 1, byEnv.stdout);
  assert.match(byEnv.stderr, /is also pi's extension loader \(its agent directory resolves there\)/);
  assert.equal(existsSync(otherDirs.target), false);

  assert.equal(readFileSync(dirs.target, 'utf8'), piLoader);
  assert.equal(existsSync(ompManifest), false);
});
