import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * docs/handoff/reference.md R6.3: `ccmem admin daemon status | head -1` crashed with Node's "Unhandled 'error' event
 * ... write EPIPE" stack and exit 1 once `head` had its line and closed the pipe. A reader that stops reading is how a
 * pipeline ends normally, so the person saw a crash report for a command that did what they asked. The CLI must end
 * quietly: no stack, nothing on stderr, and the verb's own exit status (0 here), so a `set -o pipefail` script that
 * pipes ccmem into head does not fail on it.
 *
 * The reader closes before the CLI writes anything, which makes the EPIPE certain on every write. A reader that closes
 * after one line only races the CLI's writes (they usually all land in the pipe buffer first), so it cannot fail reliably.
 * Rule 17: an isolated data root; nothing touches ~/.claude/ccmem.
 */

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/cli.mjs');
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-closed-stdout-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
const env = {
  ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1',
  CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
  CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
};
delete env.CCMEM_CONFIG_PATH;

function runWithClosed(name, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child[name].destroy();
    let stderr = '';
    if (name !== 'stderr') child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status, signal) => resolve({ status, signal, stderr }));
  });
}

test('setup: an isolated store answers normally', () => {
  const out = spawnSync(process.execPath, ['--no-warnings', CLI, 'stats'], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
});

for (const args of [['admin', 'daemon', 'status'], ['stats'], ['list']]) {
  test(`ccmem ${args.join(' ')} into a reader that has closed ends quietly with the verb's own status`, async () => {
    const result = await runWithClosed('stdout', args);
    assert.equal(result.stderr, '', 'nothing on stderr: no EPIPE, no stack');
    assert.equal(result.signal, null);
    assert.equal(result.status, 0);
  });
}

test('a message on stderr that nobody can read leaves the command its own status', async () => {
  // `ccmem ... 2>&1 | head` closes both streams.
  const result = await runWithClosed('stderr', ['no-such-command']);
  assert.deepEqual([result.status, result.signal], [64, null]);
});
