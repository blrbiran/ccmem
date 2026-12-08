import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_TIMEOUT_MS } from '../../scripts/lib/hook-service.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Spec 2026-12-09-warm-hook-service-design.md §9 item 6: the client waits for the service up to the harness's own kill
 * time minus 500 ms. A copy of hooks.json's timeouts that drifted upward would let the harness kill the hook before it
 * writes any answer; this pins the copy to the file.
 */
test('HARNESS_TIMEOUT_MS is hooks/hooks.json, in ms', () => {
  const hooks = JSON.parse(readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const seconds = (event) => hooks[event][0].hooks[0].timeout;
  assert.deepEqual(HARNESS_TIMEOUT_MS, {
    'session-start': seconds('SessionStart') * 1000,
    'prompt-submit': seconds('UserPromptSubmit') * 1000,
    stop: seconds('Stop') * 1000
  });
});

/** Static import/dynamic import specifiers of one module, resolved to files. */
function importsOf(file) {
  const text = readFileSync(file, 'utf8');
  const out = [];
  for (const match of text.matchAll(/(?:from\s+|import\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) out.push(path.resolve(path.dirname(file), match[1]));
  return out;
}

/**
 * §9 item 8: the service runs a hook with the client's environment but cannot take its working directory (a worker
 * thread cannot chdir). Every module the hook can reach must therefore use `hookData.cwd`, never `process.cwd()`.
 */
// Reached only through session-start's maybeRespawnContainerFallback, which returns at once while the daemon is alive --
// and the service runs only inside the live daemon. Its process.cwd() reads (planPlist, install paths) never run there.
const RUNS_ONLY_INLINE = new Set(['scripts/lib/admin/daemon.mjs']);

test('no module reachable from hook.mjs reads process.cwd()', () => {
  const seen = new Set();
  const stack = [path.join(REPO, 'scripts', 'hook.mjs')];
  const offenders = [];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const code = text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    if (/process\.(cwd|chdir)\s*\(/.test(code) && !RUNS_ONLY_INLINE.has(path.relative(REPO, file))) offenders.push(path.relative(REPO, file));
    stack.push(...importsOf(file));
  }
  assert.ok(seen.size > 30, `the walk reached the handlers' graph (${seen.size} files)`);
  assert.deepEqual(offenders, []);
});
