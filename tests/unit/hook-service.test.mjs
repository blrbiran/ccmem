import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventEmitter } from 'node:events';

import { createAcceptor } from '../../scripts/daemon/hook-acceptor-core.mjs';
import { HARNESS_TIMEOUT_MS, PROTOCOL_VERSION } from '../../scripts/lib/hook-service.mjs';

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

/** A socket stand-in that records what the acceptor writes. */
function fakeSocket() {
  const socket = new EventEmitter();
  socket.written = [];
  socket.destroyed = false;
  socket.write = (line) => socket.written.push(JSON.parse(line));
  socket.end = () => { socket.destroyed = true; };
  socket.destroy = () => { socket.destroyed = true; };
  return socket;
}

/**
 * Concurrency spec §4.1, criterion A8: protocol 2 carries the client's `deadlineMs`, which admission and the dequeue
 * skip need. A v1 client (another checkout, an older plugin) must be refused -- it then runs inline -- not served
 * with no deadline, where a queued request would wait as long as the queue does.
 */
test('the wire is version 2, and a v1 request or a v2 request without deadlineMs is refused `protocol`', async () => {
  assert.equal(PROTOCOL_VERSION, 2);
  const runs = [];
  const acceptor = createAcceptor({ root: '/r', loadedStamp: 's', readStamp: () => 's', maxQueueWaitMs: 250, postRun: (run) => runs.push(run), onStopped: () => {} });
  const ask = async (request) => {
    const socket = fakeSocket();
    acceptor.onConnection(socket);
    socket.emit('data', `${JSON.stringify(request)}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    return socket.written;
  };
  assert.deepEqual(await ask({ v: 1, mode: 'stop', root: '/r', hookData: {} }), [{ refused: 'protocol' }]);
  assert.deepEqual(await ask({ v: 2, mode: 'stop', root: '/r', hookData: {} }), [{ refused: 'protocol' }]);
  assert.deepEqual(await ask({ v: 2, mode: 'stop', root: '/r', hookData: {}, deadlineMs: 2000 }), [{ ready: true }]);
  assert.deepEqual(runs, [], 'nothing runs before go');
});

/**
 * Criterion A4: the refusals the single worker made keep their meaning in the acceptor, each before `ready`, so the
 * client runs inline knowing nothing ran: another store (`root`), code on disk newer than the code in memory
 * (`code-changed`), a cwd this process cannot list (`cwd:<code>`, macOS privacy for a launchd agent), and `stopping`.
 */
test('the acceptor refuses root, code-changed, an unlistable cwd and stopping before ready, and runs nothing', async () => {
  let stamp = 's';
  const runs = [];
  const acceptor = createAcceptor({ root: '/r', loadedStamp: 's', readStamp: () => stamp, maxQueueWaitMs: 250, postRun: (run) => runs.push(run), onStopped: () => {} });
  const ask = async (extra) => {
    const socket = fakeSocket();
    acceptor.onConnection(socket);
    socket.emit('data', `${JSON.stringify({ v: 2, mode: 'stop', root: '/r', hookData: {}, deadlineMs: 2000, ...extra })}\n`);
    for (let i = 0; i < 20 && socket.written.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return socket.written;
  };
  assert.deepEqual(await ask({ root: '/elsewhere' }), [{ refused: 'root' }]);
  assert.deepEqual(await ask({ hookData: { cwd: path.join(REPO, 'no-such-dir-for-the-acceptor') } }), [{ refused: 'cwd:ENOENT' }]);
  stamp = 'moved';
  assert.deepEqual(await ask({}), [{ refused: 'code-changed' }]);
  stamp = 's';
  acceptor.stop();
  assert.deepEqual(await ask({}), [{ refused: 'stopping' }]);
  assert.deepEqual(runs, []);
});
