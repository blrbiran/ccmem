import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

// The OMP extension runs inside every oh-my-pi session the human starts. What
// these pin is what that session relies on: ccmem speaks at most once per
// session (a short read instruction, never the system prompt), it stays out of
// subagents and print runs, and a broken or hanging hook can neither throw into
// OMP nor hold a turn longer than the timeout.
const scratch = mkdtempSync(path.join(tmpdir(), 'ccmem-omp-ext-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = path.join(scratch, 'data');
delete process.env.CCMEM_INTERNAL;

const { createCcmemExtension } = await import('../../integrations/omp/ccmem-extension.ts');
const { contextFileName, getContextFilePath } = await import('../../scripts/lib/context-file.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NODE = '/opt/fake/bin/node';
const HOOK = '/opt/fake/ccmem/scripts/hook.mjs';

function fakePi() {
  const pi = {
    handlers: {},
    sent: [],
    on(event, handler) {
      pi.handlers[event] = handler;
    },
    sendMessage(message, options) {
      pi.sent.push({ message, options });
    }
  };
  return pi;
}

// A child process stand-in. `behaviour` decides what it does once spawned:
// { stdout, code } answers and exits, { error } fails to start, { hang: true }
// never exits.
function fakeChild(behaviour) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  let stdin = '';
  child.stdin.on('data', (chunk) => {
    stdin += chunk;
  });
  child.stdinText = () => stdin;
  setImmediate(() => {
    if (behaviour.error) {
      child.emit('error', behaviour.error);
      return;
    }
    if (behaviour.hang) {
      return;
    }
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

function hookOutput(eventName, additionalContext) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } });
}

function ctx({ sessionId = 's1', cwd = '/work/repo', file = '/omp/sessions/s1.jsonl', kind = 'main', mode = 'tui' } = {}) {
  return {
    cwd,
    mode,
    agent: { kind, id: 'Main', name: 'main', depth: 0 },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => file
    }
  };
}

function load(spawnImpl, extra = {}) {
  const pi = fakePi();
  createCcmemExtension({ node: NODE, hookScript: HOOK, spawnImpl, ...extra })(pi);
  return pi;
}

const INSTRUCTION = 'Read .ccmem/s1.md now. After compaction, ALWAYS re-read it.';

test('session_start sends the read instruction once per session, hidden, for the next turn', async () => {
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION) });
  const pi = load(spawnImpl);

  assert.equal(await pi.handlers.session_start({ type: 'session_start' }, ctx()), undefined);
  await pi.handlers.session_start({ type: 'session_start' }, ctx());

  assert.equal(calls.length, 1, 'the second session_start of the same session must not run the hook again');
  assert.equal(calls[0].command, NODE);
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'session-start', '--agent', 'omp']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), {
    session_id: 's1',
    cwd: '/work/repo',
    transcript_path: '/omp/sessions/s1.jsonl'
  });
  assert.deepEqual(pi.sent, [{
    message: { customType: 'ccmem', content: INSTRUCTION, display: false },
    options: { deliverAs: 'nextTurn' }
  }]);
});

test('session_switch (/new, /resume, fork) instructs the new session once; the old one is not repeated', async () => {
  // OMP emits session_start only when the runtime starts; switching sessions
  // emits session_switch, with ctx.sessionManager already on the new session.
  const { spawnImpl, calls } = fakeSpawn((args) => ({ stdout: hookOutput('SessionStart', `instruction for ${args.length}`) }));
  const pi = load(spawnImpl);
  await pi.handlers.session_start({ type: 'session_start' }, ctx());

  const switched = ctx({ sessionId: 's2', file: '/omp/sessions/s2.jsonl' });
  const event = { type: 'session_switch', reason: 'new', previousSessionFile: '/omp/sessions/s1.jsonl' };
  assert.equal(await pi.handlers.session_switch(event, switched), undefined);
  await pi.handlers.session_switch({ ...event, reason: 'resume' }, switched);
  // Resuming back into s1 within the same process: it already has the instruction.
  await pi.handlers.session_switch({ ...event, reason: 'resume' }, ctx());

  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].child.stdinText()), {
    session_id: 's2',
    cwd: '/work/repo',
    transcript_path: '/omp/sessions/s2.jsonl'
  });
  assert.equal(pi.sent.length, 2, 'one instruction for s1 at start, one for s2 at the switch');
  assert.deepEqual(pi.sent[1].options, { deliverAs: 'nextTurn' });
});

test('an aborted session_stop kills the hook and resolves at once', { timeout: 10_000 }, async () => {
  const { spawnImpl, calls } = fakeSpawn({ hang: true });
  const pi = load(spawnImpl, { timeoutMs: 5000 });
  const controller = new AbortController();
  const event = { type: 'session_stop', messages: [], session_id: 's1', session_file: '/f.jsonl', signal: controller.signal };

  const started = Date.now();
  const pending = pi.handlers.session_stop(event, ctx());
  setTimeout(() => controller.abort(), 50);
  assert.equal(await pending, undefined);
  assert.ok(Date.now() - started < 1000, 'abort must not wait for the 5 s timeout');
  assert.equal(calls[0].child.killed, true);

  // Already aborted before the hook starts: killed straight away.
  const before = Date.now();
  await pi.handlers.session_stop({ ...event, signal: AbortSignal.abort() }, ctx());
  assert.ok(Date.now() - before < 1000);
  assert.equal(calls[1].child.killed, true);
});

test('session_start sends nothing when the hook returns no instruction', async () => {
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('SessionStart', '') });
  const pi = load(spawnImpl);
  await pi.handlers.session_start({ type: 'session_start' }, ctx());
  assert.equal(calls.length, 1);
  assert.deepEqual(pi.sent, []);
});

test('before_agent_start returns the prompt-submit context as a hidden ccmem message, never the system prompt (#579)', async () => {
  // With injection.inline_bounded on (or file_based off) prompt-submit's additionalContext is the injection; omp used to
  // drop it. It now goes back as the handler's `message`, persisted as a custom_message the transcript reader skips.
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('UserPromptSubmit', 'X') });
  const pi = load(spawnImpl);
  const event = { type: 'before_agent_start', prompt: 'fix the flaky test', images: [], systemPrompt: ['SYSTEM'] };

  const result = await pi.handlers.before_agent_start(event, ctx());

  // mutation: restore `return undefined` after the await -> red
  assert.deepEqual(result, { message: { customType: 'ccmem', content: 'X', display: false } });
  assert.deepEqual(event.systemPrompt, ['SYSTEM']);
  assert.deepEqual(pi.sent, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'prompt-submit', '--agent', 'omp']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), {
    session_id: 's1',
    cwd: '/work/repo',
    transcript_path: '/omp/sessions/s1.jsonl',
    prompt: 'fix the flaky test'
  });
});

test('before_agent_start returns undefined when prompt-submit has no context (the file-based default)', async () => {
  const { spawnImpl } = fakeSpawn({ stdout: hookOutput('UserPromptSubmit', '') });
  const pi = load(spawnImpl);
  // mutation: drop the empty check -> an empty message is returned, red
  assert.equal(await pi.handlers.before_agent_start({ type: 'before_agent_start', prompt: 'p', systemPrompt: [] }, ctx()), undefined);
});

// #579: on this machine every omp session is a cafe barista. Each of its runs starts from a cafe order that the cafe
// extension sends as a custom message with triggerTurn, and omp 19.4.1 fires before_agent_start only for a person's
// prompt (or a user-attributed custom message), never for such a run -- so omp had 9 session starts and zero
// prompt_submit in 14 days of metrics.jsonl: no session ever got per-prompt retrieval. Measured against the real omp
// 19.4.1 (local stub provider, no model call): such a run fires agent_start, then the awaited `context` event whose last
// message is the order, before the model request; a typed prompt fires before_agent_start first.
const order = (text, timestamp = 1000) => ({ role: 'custom', customType: 'cafe-order', content: text, display: true, attribution: 'agent', timestamp });
const contextEvent = (messages) => ({ type: 'context', messages });

test('a run started by another extension\'s message (a cafe order) runs prompt-submit from the context event (#579)', async () => {
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('UserPromptSubmit', 'X') });
  const pi = load(spawnImpl);
  const first = order('Order 7: fix the flaky test');

  await pi.handlers.agent_start({ type: 'agent_start' }, ctx());
  const result = await pi.handlers.context(contextEvent([first]), ctx());

  // mutation: drop the context handler's hook call -> no spawn, red
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'prompt-submit', '--agent', 'omp']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), {
    session_id: 's1', cwd: '/work/repo', transcript_path: '/omp/sessions/s1.jsonl', prompt: 'Order 7: fix the flaky test'
  });
  // The context goes in right after the order, hidden, as before_agent_start's message would.
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages[0], first);
  assert.deepEqual({ ...result.messages[1], timestamp: 0 }, { role: 'custom', customType: 'ccmem', content: 'X', display: false, attribution: 'agent', timestamp: 0 });

  // omp's context result lives for one model call only. The next call of the same run (after a tool result, with a
  // message another extension steered in last) is no run start: it runs no hook, but still carries the context after
  // its order, as a persisted before_agent_start message would be.
  const later = [first, { role: 'assistant', content: [] }, { role: 'toolResult', content: [] }, order('steered note', 2000)];
  const again = await pi.handlers.context(contextEvent(later), ctx());
  // mutation: arm on every context call instead of once per agent_start -> a second spawn, red
  assert.equal(calls.length, 1);
  // mutation: drop the re-insertion -> undefined, red
  assert.deepEqual(again.messages.map((m) => m.content), [first.content, 'X', [], [], 'steered note']);
});

test('the context event runs prompt-submit only at the start of a run nothing else covered (#579)', async () => {
  const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('UserPromptSubmit', '') });
  const pi = load(spawnImpl);

  // A message steered into a running run: no agent_start before it, so it is not a run start. No hook.
  assert.equal(await pi.handlers.context(contextEvent([order('steered')]), ctx()), undefined);
  assert.equal(calls.length, 0);

  // A typed prompt runs prompt-submit at before_agent_start; the context call of that run must not run it again, even
  // when another extension's before_agent_start message ends the list.
  await pi.handlers.before_agent_start({ type: 'before_agent_start', prompt: 'p', systemPrompt: [] }, ctx());
  await pi.handlers.agent_start({ type: 'agent_start' }, ctx());
  // mutation: drop the before_agent_start disarm -> a second spawn, red
  await pi.handlers.context(contextEvent([{ role: 'user', content: 'p' }, order('other extension note', 2)]), ctx());
  assert.equal(calls.length, 1);

  // Block content: the text blocks, joined; images carry no query.
  await pi.handlers.agent_start({ type: 'agent_start' }, ctx());
  await pi.handlers.context(contextEvent([{ ...order(''), content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }] }]), ctx());
  // mutation: take only the first block -> prompt 'a', red
  assert.equal(JSON.parse(calls[1].child.stdinText()).prompt, 'a\nb');

  // Nothing to retrieve for: ccmem's own message, an image-only message, a user message, an empty list. None spawns.
  // mutation: drop the customType === 'ccmem' exclusion -> a spawn, red
  for (const messages of [
    [{ role: 'custom', customType: 'ccmem', content: 'injected memories', timestamp: 5 }],
    [{ ...order(''), content: [{ type: 'image', data: 'x' }] }],
    [{ role: 'user', content: 'typed' }],
    []
  ]) {
    await pi.handlers.agent_start({ type: 'agent_start' }, ctx());
    assert.equal(await pi.handlers.context(contextEvent(messages), ctx()), undefined);
  }
  assert.equal(calls.length, 2);
});

test('session_stop runs stop with the session file from the event and returns undefined', async () => {
  const { spawnImpl, calls } = fakeSpawn({ stdout: '{}' });
  const pi = load(spawnImpl);
  const event = {
    type: 'session_stop',
    messages: [],
    turn_id: 3,
    session_id: 'from-event',
    session_file: '/omp/sessions/from-event.jsonl',
    stop_hook_active: false,
    signal: new AbortController().signal
  };

  const result = await pi.handlers.session_stop(event, ctx({ sessionId: 'from-ctx', file: '/omp/other.jsonl' }));

  assert.equal(result, undefined, 'a result would ask OMP to continue the turn');
  assert.deepEqual(calls[0].args, ['--no-warnings', '--experimental-sqlite', HOOK, 'stop', '--agent', 'omp']);
  assert.deepEqual(JSON.parse(calls[0].child.stdinText()), {
    session_id: 'from-event',
    cwd: '/work/repo',
    transcript_path: '/omp/sessions/from-event.jsonl'
  });
});

test('subagents, print runs and ccmem\'s own summarizer children run no hook at all', async (t) => {
  const stopEvent = { type: 'session_stop', messages: [], session_id: 's1', session_file: '/f.jsonl' };
  const promptEvent = { type: 'before_agent_start', prompt: 'p', systemPrompt: [] };
  const cases = [
    ['subagent', ctx({ kind: 'sub' }), () => {}],
    ['print mode', ctx({ mode: 'print' }), () => {}],
    ['CCMEM_INTERNAL=1', ctx(), () => {
      process.env.CCMEM_INTERNAL = '1';
      t.after(() => delete process.env.CCMEM_INTERNAL);
    }]
  ];

  for (const [label, context, arrange] of cases) {
    arrange();
    const { spawnImpl, calls } = fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION) });
    const pi = load(spawnImpl);
    await pi.handlers.session_start({ type: 'session_start' }, context);
    assert.equal(await pi.handlers.before_agent_start(promptEvent, context), undefined);
    await pi.handlers.agent_start({ type: 'agent_start' }, context);
    assert.equal(await pi.handlers.context({ type: 'context', messages: [order('Order 1')] }, context), undefined);
    assert.equal(await pi.handlers.session_stop(stopEvent, context), undefined);
    assert.equal(calls.length, 0, `${label}: no hook may run`);
    assert.deepEqual(pi.sent, [], `${label}: nothing may be sent`);
  }
});

test('extension swallows hook failure and timeout', { timeout: 10_000 }, async () => {
  const timeoutMs = 300;
  const startEvent = { type: 'session_start' };
  const promptEvent = { type: 'before_agent_start', prompt: 'p', systemPrompt: [] };
  const stopEvent = { type: 'session_stop', messages: [], session_id: 's1', session_file: '/f.jsonl' };
  const ctxEvent = { type: 'context', messages: [order('Order 1')] };
  // context runs the hook only in a run agent_start began without a typed prompt, so it goes before before_agent_start.
  const handlers = [['session_start', startEvent], ['context', ctxEvent], ['before_agent_start', promptEvent], ['session_stop', stopEvent]];
  const arm = (pi, name) => name === 'context' && pi.handlers.agent_start({ type: 'agent_start' }, ctx());

  const failures = {
    'spawn emits error': () => fakeSpawn({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }).spawnImpl,
    'spawn throws': () => () => {
      throw new Error('EAGAIN');
    },
    'hook exits non-zero': () => fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION), code: 1 }).spawnImpl,
    'hook prints garbage': () => fakeSpawn({ stdout: 'not json' }).spawnImpl
  };

  for (const [label, makeSpawn] of Object.entries(failures)) {
    const pi = load(makeSpawn(), { timeoutMs });
    for (const [name, event] of handlers) {
      await arm(pi, name);
      const started = Date.now();
      assert.equal(await pi.handlers[name](event, ctx()), undefined, `${label}: ${name}`);
      assert.ok(Date.now() - started < timeoutMs, `${label}: ${name} must not wait for the timeout`);
    }
    assert.deepEqual(pi.sent, [], `${label}: nothing may be sent`);
  }

  // A hook that never exits: each handler gives up at the timeout and kills it.
  const { spawnImpl, calls } = fakeSpawn({ hang: true });
  const pi = load(spawnImpl, { timeoutMs });
  for (const [name, event] of handlers) {
    await arm(pi, name);
    const started = Date.now();
    assert.equal(await pi.handlers[name](event, ctx()), undefined, `hang: ${name}`);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= timeoutMs - 20 && elapsed < timeoutMs + 200, `hang: ${name} took ${elapsed} ms`);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.child.killed), 'a timed-out hook is killed, not left running');
  assert.deepEqual(pi.sent, []);
});

// Tester #458: the timeout timer was unref'd, so in a process where nothing else held the event loop (OMP exiting, or a
// test with a stand-in child that holds no handle) a hanging hook's promise was never settled: the loop emptied first
// and the handler never returned. The in-runner row above passes only while the runner keeps the loop alive, so this row
// runs the hang in a child process that holds nothing else. Node exits 13 ("unsettled top-level await") when the loop
// empties with the await pending.
test('a hanging hook resolves at the timeout even when nothing else keeps the event loop alive', { timeout: 20_000 }, async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-omp-hang-'));
  const script = path.join(dir, 'hang.mjs');
  writeFileSync(script, `
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
const { createCcmemExtension } = await import(${JSON.stringify(path.join(ROOT, 'integrations/omp/ccmem-extension.ts'))});
const spawnImpl = () => { const c = new EventEmitter(); c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.kill = () => true; return c; };
const handlers = {};
createCcmemExtension({ node: process.execPath, hookScript: '/nonexistent', timeoutMs: 200, spawnImpl })({ on: (n, h) => { handlers[n] = h; }, sendMessage() {} });
const ctx = { cwd: '/w', mode: 'tui', agent: { kind: 'main', id: 'Main', name: 'main', depth: 0 }, sessionManager: { getSessionId: () => 's1', getSessionFile: () => '/f.jsonl' } };
await handlers.before_agent_start({ type: 'before_agent_start', prompt: 'p', systemPrompt: [] }, ctx);
console.log('resolved');
`);
  const r = spawnSync(process.execPath, ['--no-warnings', script], { encoding: 'utf8', timeout: 15_000 });
  // mutation: restore timer.unref() -> the child exits 13 without printing "resolved", red
  assert.equal(r.stdout.trim(), 'resolved', `exit ${r.status}; stderr: ${r.stderr}`);
  assert.equal(r.status, 0);
});

test('a sendMessage that throws does not escape session_start', async () => {
  const { spawnImpl } = fakeSpawn({ stdout: hookOutput('SessionStart', INSTRUCTION) });
  const pi = load(spawnImpl);
  pi.sendMessage = () => {
    throw new Error('Extension runtime not initialized');
  };
  assert.equal(await pi.handlers.session_start({ type: 'session_start' }, ctx()), undefined);
});

test('against the real hook: session_start sends the short omp instruction and prompt-submit writes the context file', { timeout: 30_000 }, async () => {
  // One pinned global rule, so prompt-submit has a stable section to write.
  const db = openDb();
  try {
    const now = Date.now();
    db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES ('global', NULL, 'rule', 'omp extension seed rule', 'auto_inferred', 0.5, 1,
               'active', 'active', ?, ?, ?)`
    ).run(now, now, now);
    rebuildInjectionCache(db, null);
  } finally {
    db.close();
  }
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-omp-ext-cwd-'));
  const pi = fakePi();
  createCcmemExtension({ node: process.execPath, hookScript: path.join(ROOT, 'scripts/hook.mjs') })(pi);
  const context = ctx({ sessionId: 'omp-real-1', cwd, file: path.join(cwd, 'omp-real-1.jsonl') });

  await pi.handlers.session_start({ type: 'session_start' }, context);
  assert.equal(pi.sent.length, 1);
  const { content } = pi.sent[0].message;
  assert.ok(content.includes(`.ccmem/${contextFileName('omp-real-1')}`), content);
  assert.match(content, /After compaction/, 'the omp wording, not Claude\'s /compact');
  assert.ok(Buffer.byteLength(content) <= 1024, `instruction is ${Buffer.byteLength(content)} bytes`);

  const result = await pi.handlers.before_agent_start({ type: 'before_agent_start', prompt: 'hello', systemPrompt: [] }, context);
  assert.equal(result, undefined, 'file-based default: prompt-submit has no context to return');
  assert.match(readFileSync(getContextFilePath(cwd, 'omp-real-1'), 'utf8'), /omp extension seed rule/, 'prompt-submit writes the context file');
  assert.equal(pi.sent.length, 1, 'per turn nothing is sent into the conversation');
});

test('against the real hook with injection.inline_bounded on: the omp message carries prompt-submit\'s context (#579)', { timeout: 30_000 }, async (t) => {
  const { writeFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const configPath = path.join(scratch, 'inline-config.json');
  writeFileSync(configPath, JSON.stringify({ injection: { file_based: true, inline_bounded: true } }));
  process.env.CCMEM_CONFIG_PATH = configPath;
  t.after(() => delete process.env.CCMEM_CONFIG_PATH);
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-omp-inline-cwd-'));
  const word = `ompinline${Date.now()}`;
  const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
  const db = openDb();
  try {
    await insertMemory(db, { cwd, content: `${word} is the retrieval target`, scope: 'project', type: 'fact', tags: ['retrieval_only'], embedSync: false });
  } finally {
    db.close();
  }
  const pi = fakePi();
  createCcmemExtension({ node: process.execPath, hookScript: path.join(ROOT, 'scripts/hook.mjs') })(pi);
  const input = { session_id: 'omp-inline-1', cwd, transcript_path: path.join(cwd, 'omp-inline-1.jsonl'), prompt: `tell me about ${word}` };
  const result = await pi.handlers.before_agent_start({ type: 'before_agent_start', prompt: input.prompt, systemPrompt: [] },
    ctx({ sessionId: input.session_id, cwd, file: input.transcript_path }));
  // The same hook, called directly: what omp returns is exactly its additionalContext.
  const direct = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', path.join(ROOT, 'scripts/hook.mjs'), 'prompt-submit', '--agent', 'omp'],
    { input: JSON.stringify({ ...input, session_id: 'omp-inline-direct' }), encoding: 'utf8', env: { ...process.env } });
  const expected = JSON.parse(direct.stdout).hookSpecificOutput.additionalContext;
  assert.ok(expected.includes(word), expected);
  // mutation: make prompt-submit ignore inline_bounded -> its context is '' and the result undefined, red
  assert.deepEqual(result, { message: { customType: 'ccmem', content: expected, display: false } });
});

// #593: with a migration pending, the hook injects nothing and says why in a top-level systemMessage. OMP shows a hook's
// output to nobody, so the extension hands that line to ctx.ui.notify -- otherwise the session starts with memory
// silently off. A run without a UI notifies nothing (and must not throw).
test('session_start shows a pending-migration notice through ctx.ui.notify (#593)', async () => {
  const notice = 'ccmem: memory is off for this session -- schema migration required (24 → 25)';
  const { spawnImpl } = fakeSpawn({ stdout: JSON.stringify({ systemMessage: notice, ...JSON.parse(hookOutput('SessionStart', '')) }) });
  const pi = load(spawnImpl);
  const notified = [];
  const withUi = { ...ctx(), hasUI: true, ui: { notify: (message, type) => notified.push([message, type]) } };
  await pi.handlers.session_start({ type: 'session_start' }, withUi);
  // mutation: drop the notifySystemMessage call -> red
  assert.deepEqual(notified, [[notice, 'warning']]);
  assert.deepEqual(pi.sent, []);

  const headless = [];
  await load(spawnImpl).handlers.session_start({ type: 'session_start' }, { ...ctx(), hasUI: false, ui: { notify: (m) => headless.push(m) } });
  assert.deepEqual(headless, []);
});
