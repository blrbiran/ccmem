import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { demotedSpawn } from '../../scripts/daemon/claude-p.mjs';

/**
 * Concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.7, criterion P1. The daemon now runs at launchd
 * ProcessType Interactive so its hook socket answers inside the 100 ms window. Its `claude -p` children inherit the
 * class unless demoted, and they are long background LLM jobs: at Interactive they would compete with the person's
 * foreground work. This measures the scheduling priority the child actually gets, not the argv it was given.
 */
const priorityOf = ([command, args]) => Number(spawnSync(command, args, { encoding: 'utf8' }).stdout.trim());

test('a claude -p child runs under the utility clamp, below this process', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const probe = ['/bin/sh', ['-c', 'ps -o pri= -p $$']];
  const plain = priorityOf(probe);
  const demoted = priorityOf(demotedSpawn(...probe));
  assert.ok(demoted < plain, `demoted child PRI ${demoted}, plain child PRI ${plain}`);
  assert.equal(demoted, 20, 'the utility clamp: the PRI the whole daemon had before');
});

test('a command that cannot be run is spawned as is, so the spawn itself fails as a backend failure (#445)', () => {
  const missing = '/nonexistent/claude';
  assert.deepEqual(demotedSpawn(missing, ['-p'], { platform: 'darwin', taskpolicy: '/usr/sbin/taskpolicy' }), [missing, ['-p']]);
  assert.deepEqual(demotedSpawn('no-such-claude-binary', ['-p'], { platform: 'darwin', taskpolicy: '/usr/sbin/taskpolicy', env: { PATH: '/usr/bin:/bin' } }), ['no-such-claude-binary', ['-p']]);
  assert.deepEqual(demotedSpawn('sh', ['-c', 'true'], { platform: 'linux', taskpolicy: '/usr/sbin/taskpolicy', env: { PATH: '/bin' } }), ['sh', ['-c', 'true']], 'elsewhere: unchanged');
  assert.deepEqual(demotedSpawn('sh', ['-c', 'true'], { platform: 'darwin', taskpolicy: '/usr/sbin/taskpolicy', env: { PATH: '/bin' } }), ['/usr/sbin/taskpolicy', ['-c', 'utility', '/bin/sh', '-c', 'true']]);
});
