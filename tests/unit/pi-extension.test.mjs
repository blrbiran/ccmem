import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

// The pi extension (#577) runs inside every pi session the person starts. What these pin: the read instruction reaches a
// session once, even across /reload (which re-fires session_start on the same session and rebuilds the extension, so an
// in-memory set is not enough); a user prompt runs prompt-submit and only a user prompt does; a settled run hands the
// session file to stop; print/json runs and ccmem's own children run nothing; and pi, which puts no timeout on handlers,
// is bounded by the shared runner's kill. Fakes only: no real pi, no real ~/.pi.
const scratch = mkdtempSync(path.join(tmpdir(), 'ccmem-pi-ext-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = path.join(scratch, 'data');
delete process.env.CCMEM_INTERNAL;

const { createCcmemPiExtension } = await import('../../integrations/pi/ccmem-extension.ts');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NODE = '/opt/fake/bin/node';
const HOOK = '/opt/fake/ccmem/scripts/hook.mjs';
const INSTRUCTION = 'Read .ccmem/s1.md now. After compaction, ALWAYS re-read it.';

// A pi session's active branch, shared by the runtime and every rebuilt extension instance (as pi's session file is).
function session(sessionId = 's1', file = '/pi/sessions/s1.jsonl') {
  return { sessionId, file, branch: [] };
}

function fakePi(sess) {
  const pi = {
    handlers: {},
    sent: [],
    on(event, handler) {
      pi.handlers[event] = handler;
    },
    sendMessage(message, options) {
      pi.sent.push({ message, options });
    },
    appendEntry(customType, data) {
      sess.branch.push({ type: 'custom', id: `c${sess.branch.length}`, customType, data });
    }
  };
  return pi;
}

function ctx(sess, { mode = 'tui', cwd = '/work/repo' } = {}) {
  return {
    cwd,
    mode,
    sessionManager: {
      getSessionId: () => sess.sessionId,
      getSessionFile: () => sess.file,
      getBranch: () => [...sess.branch]
    }
  };
}

function fakeChild(behaviour) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.killSignal = null;
  child.kill = (signal) => {
    child.killed = true;
    child.killSignal = signal;
    return true;
  };
  let stdin = '';
  child.stdin.on('data', (chunk) => {
    stdin += chunk;
  });
  child.stdinText = () => stdin;
  setImmediate(() => {
    if (behaviour.hang) return;
    child.stdout.end(behaviour.stdout ?? '');
    setImmediate(() => child.emit('close', behaviour.code ?? 0));
  });
  return child;
}

function fakeSpawn(behaviour) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = fakeChild(typeof behaviour === 'function' ? behaviour(args) : behaviour);
    calls.push({ command, args, options, child });
    return child;
  };
  return { spawnImpl, calls };
}

const hookOutput = (eventName, additionalContext) => JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } });
const userEvent = (prompt) => ({ type: 'before_agent_start', messageType: 'user', prompt, systemPrompt: 'SYSTEM', systemPromptOptions: {} });

function load(sess, spawnImpl, extra = {}) {
  const pi = fakePi(sess);
  createCcmemPiExtension({ node: NODE, hookScript: HOOK, spawnImpl, ...extra })(pi);
  return pi;
}

test('session_start sends the instruction once, hidden, next turn, and leaves a marker that survives /reload', async () => {
  const sess = session();
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION) });
  const pi = load(sess, spawnImpl);

  assert.equal(await pi.handlers.session_start({ type: 'session_start', reason: 'startup' }, ctx(sess)), undefined);
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'session-start', '--agent', 'pi']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), { session_id: 's1', cwd: '/work/repo', transcript_path: '/pi/sessions/s1.jsonl' });
  assert.deepEqual(pi.sent, [{ message: { customType: 'ccmem', content: INSTRUCTION, display: false }, options: { deliverAs: 'nextTurn' } }]);
  // The marker is a non-context custom entry with its own type, not the ccmem message type per-prompt injections use.
  assert.deepEqual(sess.branch.map((entry) => [entry.type, entry.customType]), [['custom', 'ccmem-instruction']]);

  // /reload rebuilds the extension (fresh closure) and re-fires session_start on the same session: nothing is sent,
  // and the instruction is still only queued (no custom_message on the branch yet) -- only the marker can tell.
  const reloaded = load(sess, spawnImpl);
  await reloaded.handlers.session_start({ type: 'session_start', reason: 'reload' }, ctx(sess));
  // mutation: drop the marker check -> the hook runs again and a second instruction is sent, red
  assert.equal(calls.length, 1);
  assert.deepEqual(reloaded.sent, []);

  // A new session (pi's /new: a new runtime on a new session file) gets its own instruction.
  const next = session('s2', '/pi/sessions/s2.jsonl');
  const fresh = load(next, spawnImpl);
  await fresh.handlers.session_start({ type: 'session_start', reason: 'new' }, ctx(next));
  assert.equal(calls.length, 2);
  assert.equal(fresh.sent.length, 1);
});

test('session_start leaves no marker when the hook has no instruction, so a later start can still send one', async () => {
  const sess = session();
  const pi = load(sess, fakeSpawn({ stdout: hookOutput('SessionStart', '') }).spawnImpl);
  await pi.handlers.session_start({ type: 'session_start', reason: 'startup' }, ctx(sess));
  assert.deepEqual(pi.sent, []);
  assert.deepEqual(sess.branch, []);
});

test('a user before_agent_start runs prompt-submit --agent pi and returns its context; a custom one runs nothing', async () => {
  const sess = session();
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('UserPromptSubmit', 'X') });
  const pi = load(sess, spawnImpl);

  const result = await pi.handlers.before_agent_start(userEvent('fix the flaky test'), ctx(sess));
  assert.deepEqual(result, { message: { customType: 'ccmem', content: 'X', display: false } });
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'prompt-submit', '--agent', 'pi']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), {
    session_id: 's1', cwd: '/work/repo', transcript_path: '/pi/sessions/s1.jsonl', prompt: 'fix the flaky test'
  });

  // A run started by an extension's own custom message (pi.sendMessage with triggerTurn) is not a person's prompt.
  const custom = { type: 'before_agent_start', messageType: 'custom', message: { role: 'custom', customType: 'other', content: 'x' }, systemPrompt: 'S' };
  // mutation: drop the messageType guard -> prompt-submit runs on it, red
  assert.equal(await pi.handlers.before_agent_start(custom, ctx(sess)), undefined);
  assert.equal(calls.length, 1);

  const empty = load(sess, fakeSpawn({ stdout: hookOutput('UserPromptSubmit', '') }).spawnImpl);
  assert.equal(await empty.handlers.before_agent_start(userEvent('p'), ctx(sess)), undefined);
});

test('agent_settled runs stop with the session file; session_shutdown runs nothing', async () => {
  const sess = session();
  const { spawnImpl, calls } = fakeSpawn({ stdout: '{}' });
  const pi = load(sess, spawnImpl);

  // mutation: map stop to session_shutdown instead -> no agent_settled handler, red
  assert.equal(await pi.handlers.agent_settled({ type: 'agent_settled', aborted: false }, ctx(sess)), undefined);
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'stop', '--agent', 'pi']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), { session_id: 's1', cwd: '/work/repo', transcript_path: '/pi/sessions/s1.jsonl' });
  assert.equal(pi.handlers.session_shutdown, undefined, 'the last run already settled; no second stop');
});

test('print and json runs and ccmem\'s own children run no hook; tui and rpc are served', async (t) => {
  const run = async (context) => {
    const sess = session();
    const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION) });
    const pi = load(sess, spawnImpl);
    await pi.handlers.session_start({ type: 'session_start', reason: 'startup' }, context(sess));
    await pi.handlers.before_agent_start(userEvent('p'), context(sess));
    await pi.handlers.agent_settled({ type: 'agent_settled', aborted: false }, context(sess));
    return { calls: calls.length, sent: pi.sent.length };
  };
  // mutation: drop the print skip (or the json skip) -> hooks run, red
  for (const mode of ['print', 'json']) assert.deepEqual(await run((sess) => ctx(sess, { mode })), { calls: 0, sent: 0 }, mode);
  for (const mode of ['tui', 'rpc']) assert.deepEqual(await run((sess) => ctx(sess, { mode })), { calls: 3, sent: 1 }, mode);
  process.env.CCMEM_INTERNAL = '1';
  t.after(() => delete process.env.CCMEM_INTERNAL);
  assert.deepEqual(await run((sess) => ctx(sess)), { calls: 0, sent: 0 }, 'CCMEM_INTERNAL=1');
});

test('a hook that never exits: every pi and omp handler resolves within timeoutMs + 500 ms and the child is SIGKILLed', { timeout: 20_000 }, async () => {
  const { createCcmemExtension } = await import('../../integrations/omp/ccmem-extension.ts');
  const timeoutMs = 300;
  const sess = session();
  const { spawnImpl, calls } = fakeSpawn({ hang: true });
  const pi = load(sess, spawnImpl, { timeoutMs });
  const omp = { handlers: {}, on(name, handler) { omp.handlers[name] = handler; }, sendMessage() {} };
  createCcmemExtension({ node: NODE, hookScript: HOOK, spawnImpl, timeoutMs })(omp);
  const ompCtx = { cwd: '/w', mode: 'tui', agent: { kind: 'main' }, sessionManager: { getSessionId: () => 'o1', getSessionFile: () => '/o.jsonl' } };
  const runs = [
    () => pi.handlers.session_start({ type: 'session_start', reason: 'startup' }, ctx(sess)),
    () => pi.handlers.before_agent_start(userEvent('p'), ctx(sess)),
    () => pi.handlers.agent_settled({ type: 'agent_settled', aborted: false }, ctx(sess)),
    () => omp.handlers.session_start({ type: 'session_start' }, ompCtx),
    () => omp.handlers.before_agent_start({ type: 'before_agent_start', prompt: 'p', systemPrompt: [] }, ompCtx),
    () => omp.handlers.session_stop({ type: 'session_stop', session_id: 'o1', session_file: '/o.jsonl' }, ompCtx)
  ];
  for (const [index, run] of runs.entries()) {
    const started = Date.now();
    // mutation: remove the timer -> the handler never resolves and the test deadline turns this red
    assert.equal(await run(), undefined, `handler ${index}`);
    assert.ok(Date.now() - started < timeoutMs + 500, `handler ${index} took ${Date.now() - started} ms`);
  }
  assert.equal(calls.length, runs.length);
  assert.ok(calls.every((call) => call.child.killSignal === 'SIGKILL'));
});

test('exactly one spawn call site exists under integrations/, in the shared hook runner', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|js|mjs)$/.test(name)) files.push(full);
    }
  };
  walk(path.join(ROOT, 'integrations'));
  const sites = files.flatMap((file) => {
    const matches = readFileSync(file, 'utf8').match(/\bspawn(?:Impl)?\s*\(|node:child_process/g) ?? [];
    return matches.map((match) => `${path.relative(ROOT, file)}: ${match}`);
  });
  // mutation: paste a copy of runHook into the pi adapter -> a second site, red
  assert.deepEqual(sites, [
    "integrations/shared/hook-runner.ts: node:child_process",
    'integrations/shared/hook-runner.ts: spawnImpl('
  ]);
});

// #593: the same notice reaches a pi session through ctx.ui.notify; pi renders no hook output of its own.
test('session_start shows a pending-migration notice through ctx.ui.notify (#593)', async () => {
  const sess = session();
  const notice = 'ccmem: memory is off for this session -- schema migration required (24 → 25)';
  const { spawnImpl } = fakeSpawn({ stdout: JSON.stringify({ systemMessage: notice, ...JSON.parse(hookOutput('SessionStart', '')) }) });
  const pi = load(sess, spawnImpl);
  const notified = [];
  await pi.handlers.session_start({ type: 'session_start', reason: 'startup' }, { ...ctx(sess), hasUI: true, ui: { notify: (message, type) => notified.push([message, type]) } });
  // mutation: drop the notifySystemMessage call -> red
  assert.deepEqual(notified, [[notice, 'warning']]);
  assert.deepEqual(pi.sent, []);
  assert.deepEqual(sess.branch, [], 'no marker: the instruction can still be sent once the store is migrated');
});
