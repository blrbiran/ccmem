import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCommand } from '../../scripts/lib/cli/registry.mjs';

/**
 * Tester #615: `ccmem install pi --help` installed the extension into the user's agent directory, because only some
 * verbs had a help special case and the rest ran with the flag ignored (`admin daemon stop --help` read the same way).
 * Reading help must never write. Every write verb is run with a help flag against an isolated HOME, agent directories
 * and data root; each must print the usage, exit 0, and leave every byte of those directories as it was.
 * Rule 17 (Orca/ccmem): nothing here touches the real ~/.claude/ccmem, ~/.codex, ~/.omp or ~/.pi.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const home = mkdtempSync(path.join(tmpdir(), 'ccmem-help-home-'));
const dataRoot = path.join(home, 'data');

const env = {
  ...process.env,
  HOME: home,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot,
  CODEX_HOME: path.join(home, 'codex'),
  CCMEM_OMP_AGENT_DIR: path.join(home, 'omp-agent'),
  CCMEM_PI_AGENT_DIR: path.join(home, 'pi-agent')
};
delete env.CCMEM_CONFIG_PATH;

const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8' });

function snapshot(dir) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at).sort()) {
      const file = path.join(at, name);
      const st = statSync(file);
      if (st.isDirectory()) { out.push(`${path.relative(dir, file)}/`); walk(file); }
      else out.push(`${path.relative(dir, file)}:${createHash('sha256').update(readFileSync(file)).digest('hex')}`);
    }
  };
  walk(dir);
  return out;
}

test.after(() => rmSync(home, { recursive: true, force: true }));

// The data root exists first (a real user has one), so "nothing written" is measured against a real store.
assert.equal(cli('mode', 'active').status, 0);

const CASES = [
  ['install', 'pi', '--help'],
  ['install', 'codex', '--help'],
  ['install', 'omp', '-h'],
  ['uninstall', 'pi', '--help'],
  ['admin', 'daemon', 'stop', '--help'],
  ['admin', 'daemon', 'restart', '--help'],
  ['admin', 'daemon', 'start', '--help'],
  ['save', 'a note that must not be saved', '--help'],
  ['forget', '1', '--help'],
  ['pin', '1', '--help'],
  ['mode', 'off', '--help'],
  ['promote', '1', '--help'],
  ['resurrect', '--all', '--help'],
  ['admin', 'tasks-prune', '--apply', '--help'],
  ['admin', 'llm', 'use', 'codex', '--help']
];

for (const args of CASES) {
  test(`#615: ccmem ${args.join(' ')} prints the usage and writes nothing`, () => {
    const before = snapshot(home);
    const result = cli(...args);
    // mutation: drop the help branch of main() in scripts/cli.mjs -> install pi writes pi-agent/, red
    assert.equal(result.status, 0, result.stderr);
    const path = findCommand(args).path.join(' ');
    assert.ok(result.stdout.startsWith(`Usage: ccmem ${path}`), result.stdout);
    assert.deepEqual(snapshot(home), before);
  });
}
