import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getContextFilePath } from '../../scripts/lib/context-file.mjs';
import { GO_WAIT_MS, callHookService, lineReader } from '../../scripts/lib/hook-service.mjs';
import { isolatedEnv, metricsLines } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-09-warm-hook-service-design.md. Every prompt a person types waits on the prompt hook; the warm service
 * exists to make that wait short, and is only acceptable if the person cannot tell which process answered: the same
 * context file, the same stdout, the same rows. And a prompt must never be handled twice, whatever the service does.
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SESSION = '4a3f9e2c-1b7d-4c55-8f0a-6d2e9b1c7a40';
const WORDS = ['quokkaflux', 'marbleton', 'zinnober', 'plinth', 'ostrava', 'kelvinrig'];

/** A real store (schema from the real code), memories embedded with test-mode vectors under the real signature. */
function buildStore(t, code, { serviceOn }) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    embedding: { enabled: true, provider: 'transformers-local' },
    hook_service: { enabled: serviceOn }
  }));
  const built = spawnSync(process.execPath, ['--no-warnings', path.join(code, 'scripts', 'cli.mjs'), 'stats'], { encoding: 'utf8', env: isolatedEnv(root), timeout: 20_000 });
  assert.equal(built.status, 0, built.stderr);
  const seeded = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    const { openDb } = await import(${JSON.stringify(path.join(code, 'scripts', 'lib', 'db.mjs'))});
    const { getProvider } = await import(${JSON.stringify(path.join(code, 'scripts', 'lib', 'embedding', 'provider.mjs'))});
    const { currentEmbeddingSig } = await import(${JSON.stringify(path.join(code, 'scripts', 'lib', 'embedding', 'signature.mjs'))});
    const { loadConfig } = await import(${JSON.stringify(path.join(code, 'scripts', 'lib', 'config.mjs'))});
    const cfg = loadConfig();
    const provider = getProvider(cfg);
    await provider.load(cfg);
    const sig = currentEmbeddingSig(provider, cfg);
    const db = openDb();
    const words = ${JSON.stringify(WORDS)};
    let now = 1_800_000_000_000;
    for (let i = 0; i < 24; i += 1) {
      const content = words[i % words.length] + ' rule ' + i + ': deploys of ' + words[(i * 5) % words.length] + ' go through the blue pipeline';
      const [vec] = await provider.embed([content], cfg);
      now += 1;
      db.prepare(\`INSERT INTO memories (scope, project_key, type, content, source, decay_status, embedding, embedding_sig,
        last_touched_at, created_at, updated_at) VALUES ('global', NULL, 'fact', ?, 'user_explicit', 'active', ?, ?, ?, ?, ?)\`)
        .run(content, Buffer.from(Float32Array.from(vec).buffer), sig, now, now, now);
    }
    db.close();
  `], { encoding: 'utf8', env: isolatedEnv(root), timeout: 20_000 });
  assert.equal(seeded.status, 0, seeded.stderr);
  return root;
}

/** The daemon's host, without the rest of the daemon: starts the worker on `root` and stops it on SIGTERM. */
function startService(t, code, root) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    const { startHookService } = await import(${JSON.stringify(path.join(code, 'scripts', 'daemon', 'hook-service-host.mjs'))});
    const host = startHookService({ root: process.env.CCMEM_DATA_ROOT, dbPath: process.env.CCMEM_DATA_ROOT + '/global.db' });
    const keep = setInterval(() => {}, 1000);
    process.on('SIGTERM', async () => { await host?.stop(); clearInterval(keep); process.exit(0); });
  `], { env: isolatedEnv(root), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => child.kill('SIGTERM'));
  const socket = path.join(root, 'hook.sock');
  const until = Date.now() + 10_000;
  while (!existsSync(socket)) {
    assert.ok(Date.now() < until, `the service never listened: ${stderr}`);
    spawnSync('sleep', ['0.05']);
  }
  return { child, stderr: () => stderr };
}

function hook(code, root, mode, input) {
  return spawnSync(process.execPath, ['--no-warnings', path.join(code, 'scripts', 'hook.mjs'), mode], {
    encoding: 'utf8', env: isolatedEnv(root), timeout: 30_000, input: JSON.stringify(input)
  });
}

function rowsOf(root) {
  const db = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
  try {
    return {
      injections: db.prepare('SELECT session_id, prompt_idx, inject_source, mem_ids FROM recent_injections ORDER BY id').all(),
      feedback: db.prepare('SELECT session_id, injection_source, injected_ids, outcome, agent FROM memory_feedback ORDER BY id').all(),
      sessions: db.prepare('SELECT session_id, project_key, agent FROM session_context ORDER BY session_id').all()
    };
  } finally {
    db.close();
  }
}

const SCRIPT = [
  ['session-start', {}],
  ['prompt-submit', { prompt: 'how do quokkaflux deploys run' }],
  ['prompt-submit', { prompt: 'wrong, marbleton deploys go where' }],
  ['prompt-submit', { prompt: 'zinnober plinth pipeline ostrava' }],
  ['stop', {}]
];

test('the service answers every hook exactly as the inline hook does, and the client says which one ran (spec §7)', (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const inlineRoot = buildStore(t, REPO, { serviceOn: false });
  const serviceRoot = buildStore(t, REPO, { serviceOn: true });
  const service = startService(t, REPO, serviceRoot);
  const transcript = path.join(project, 'transcript.jsonl');
  writeFileSync(transcript, '');

  for (const [mode, extra] of SCRIPT) {
    const input = { session_id: SESSION, cwd: project, transcript_path: transcript, ...extra };
    const context = getContextFilePath(project, SESSION);
    const inline = hook(REPO, inlineRoot, mode, input);
    const inlineContext = existsSync(context) ? readFileSync(context, 'utf8') : null;
    rmSync(context, { force: true });
    const served = hook(REPO, serviceRoot, mode, input);
    const servedContext = existsSync(context) ? readFileSync(context, 'utf8') : null;
    rmSync(context, { force: true });
    assert.equal(inline.status, 0, inline.stderr);
    assert.equal(served.status, 0, `${served.stderr}\n${service.stderr()}`);
    assert.equal(served.stdout, inline.stdout, `${mode} stdout`);
    assert.equal(servedContext, inlineContext, `${mode} context file`);
    // The handler's own stderr reaches the person's terminal, not the daemon's log (review finding 7).
    assert.equal(served.stderr, inline.stderr, `${mode} stderr`);
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: extra.prompt ?? mode } })}\n`);
  }

  assert.deepEqual(rowsOf(serviceRoot), rowsOf(inlineRoot), 'the same rows, in the same order');
  const inlineLines = metricsLines(inlineRoot);
  const servedLines = metricsLines(serviceRoot);
  assert.deepEqual(servedLines.map((line) => line.hook_path), SCRIPT.map(() => 'service'), 'every hook was served');
  assert.deepEqual(inlineLines.map((line) => line.hook_path), SCRIPT.map(() => 'inline'));
  const strip = (line) => Object.fromEntries(Object.entries(line).filter(([key]) => !/^(ts|ms_|retrieval_.*_ms|hook_path|service_|load1$)/.test(key) && !key.endsWith('_ms')));
  // Concurrency spec §4.5: a hook that tried the service says how long it waited for the verdict and how loaded the
  // machine was, so the next refusal pattern can be attributed (round eight could not: the line had neither).
  for (const line of servedLines) {
    assert.equal(typeof line.service_wait_ms, 'number', `${line.hook} service_wait_ms`);
    assert.ok(line.service_wait_ms >= 0 && line.service_wait_ms <= line.service_ms, `${line.hook} waited ${line.service_wait_ms} of ${line.service_ms} ms`);
    assert.equal(typeof line.load1, 'number', `${line.hook} load1`);
  }
  assert.ok(inlineLines.every((line) => !('load1' in line) && !('service_wait_ms' in line)), 'a hook that never tried the service adds neither');
  assert.deepEqual(servedLines.map(strip), inlineLines.map(strip), 'metrics lines equal apart from timings and the path');
  assert.ok(servedLines.filter((line) => line.hook === 'prompt_submit').every((line) => line.matched > 0), 'the prompts did retrieve memories');
});

test('changed code on disk: the service refuses before running anything, the hook runs inline once (review finding 2)', (t) => {
  const code = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-code-'));
  t.after(() => rmSync(code, { recursive: true, force: true }));
  for (const dir of ['scripts', 'hooks']) cpSync(path.join(REPO, dir), path.join(code, dir), { recursive: true });
  cpSync(path.join(REPO, 'config.default.json'), path.join(code, 'config.default.json'));
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const root = buildStore(t, code, { serviceOn: true });
  startService(t, code, root);
  const input = { session_id: SESSION, cwd: project, prompt: 'how do quokkaflux deploys run' };
  assert.equal(hook(code, root, 'prompt-submit', input).status, 0);
  // A handler edit: outside the daemon's own stamped dirs, which is exactly what review finding 2 caught.
  appendFileSync(path.join(code, 'scripts', 'handlers', 'prompt-submit.mjs'), '\n// edited\n');
  spawnSync('sleep', ['1.1']);
  const after = hook(code, root, 'prompt-submit', input);
  assert.equal(after.status, 0, after.stderr);
  const lines = metricsLines(root).filter((line) => line.hook === 'prompt_submit');
  assert.deepEqual(lines.map((line) => line.hook_path), ['service', 'inline']);
  assert.equal(lines[1].service_refused, 'refused:code-changed');
  assert.equal(typeof lines[1].service_wait_ms, 'number', 'a refused hook records its wait for the verdict too');
  assert.equal(typeof lines[1].load1, 'number');
  assert.equal(rowsOf(root).injections.length, 2, 'two prompts, two injections: nothing ran twice');
});

function fakeService(t, behave) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-fake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'hook.sock');
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', lineReader((message) => behave(socket, message), () => {}));
  });
  t.after(() => server.close());
  return new Promise((resolve) => server.listen(socketPath, () => resolve(socketPath)));
}

test('client: nothing listening, a refusal, or no ready inside the window -> the caller may run inline', async (t) => {
  const missing = path.join(mkdtempSync(path.join(tmpdir(), 'ccmem-hs-none-')), 'hook.sock');
  assert.equal((await callHookService({ socketPath: missing, request: {}, deadlineMs: 1000 })).status, 'absent');
  const refusing = await fakeService(t, (socket) => socket.write(`${JSON.stringify({ refused: 'code-changed' })}\n`));
  assert.deepEqual(await callHookService({ socketPath: refusing, request: {}, deadlineMs: 1000 }), { status: 'refused', reason: 'code-changed' });
  // A worker stuck in synchronous work answers nothing: after the window the client gives up without having sent `go`.
  let sawGo = false;
  const silent = await fakeService(t, (_socket, message) => { if (message.go) sawGo = true; });
  const started = Date.now();
  assert.equal((await callHookService({ socketPath: silent, request: {}, deadlineMs: 5000, windowMs: 100 })).status, 'window');
  assert.ok(Date.now() - started < 1000, 'the window, not the deadline, bounds the wait');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sawGo, false, 'the worker was never told to run');
});

test('client: once `go` is sent, a lost connection or a deadline is never a reason to run inline (review finding 1)', async (t) => {
  const dropping = await fakeService(t, (socket, message) => {
    if (message.go) socket.destroy();
    else socket.write(`${JSON.stringify({ ready: true })}\n`);
  });
  assert.equal((await callHookService({ socketPath: dropping, request: {}, deadlineMs: 1000 })).status, 'lost');
  const slow = await fakeService(t, (socket, message) => {
    if (!message.go) socket.write(`${JSON.stringify({ ready: true })}\n`);
  });
  assert.equal((await callHookService({ socketPath: slow, request: {}, deadlineMs: 150 })).status, 'timeout');
});

test('client: a connection error after `go` is lost, not a reason to run inline (the error path, not only close)', async () => {
  // A Unix socket cannot be reset from the other end on demand, so the socket is a stand-in that errors right after `go`.
  const { EventEmitter } = await import('node:events');
  const connect = () => {
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.destroy = () => {};
    socket.write = (line) => {
      const message = JSON.parse(line);
      if (message.go) setImmediate(() => socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })));
      else setImmediate(() => socket.emit('data', `${JSON.stringify({ ready: true })}\n`));
    };
    setImmediate(() => socket.emit('connect'));
    return socket;
  };
  assert.deepEqual(await callHookService({ socketPath: 'unused', request: {}, deadlineMs: 1000, connect }), { status: 'lost', reason: 'ECONNRESET' });
});

test("the service runs a hook with the client's environment: its PATH decides the project key (review finding 8)", (t) => {
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-project-'));
  const bin = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-bin-'));
  t.after(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });
  // A git only the client can see: the service process was started without it on PATH.
  writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho https://github.com/acme/only-on-client-path.git\n', { mode: 0o755 });
  const root = buildStore(t, REPO, { serviceOn: true });
  startService(t, REPO, root);
  const out = spawnSync(process.execPath, ['--no-warnings', path.join(REPO, 'scripts', 'hook.mjs'), 'prompt-submit'], {
    encoding: 'utf8',
    env: isolatedEnv(root, { PATH: `${bin}:${process.env.PATH}` }),
    timeout: 30_000,
    input: JSON.stringify({ session_id: SESSION, cwd: project, prompt: 'how do quokkaflux deploys run' })
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(metricsLines(root).at(-1).hook_path, 'service');
  assert.deepEqual(rowsOf(root).sessions.map((row) => row.project_key), ['github.com/acme/only-on-client-path']);
});

test('the service builds the resident vectors before it listens: the first prompt it serves reads none (spec §11 A1)', (t) => {
  // Measured live: the first prompt after a daemon start waited 2.7 s while the service read every vector of the store.
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const root = buildStore(t, REPO, { serviceOn: true });
  startService(t, REPO, root);
  const input = { session_id: SESSION, cwd: project, prompt: 'how do quokkaflux deploys run' };
  const first = hook(REPO, root, 'prompt-submit', input);
  assert.equal(first.status, 0, first.stderr);
  const served = metricsLines(root).at(-1);
  assert.equal(served.hook_path, 'service');
  assert.equal(served.retrieval_path, 'A', 'the prompt took the vector path, so it asked the index');
  assert.equal(served.service_index_rows_read, 0, 'the first request served read no vector from the store');

  // The counter is live: a vector written after the start is read by the next request, and only that one.
  const db = new DatabaseSync(path.join(root, 'global.db'));
  try {
    db.prepare(`INSERT INTO memories (scope, project_key, type, content, source, decay_status, embedding, embedding_sig,
      last_touched_at, created_at, updated_at)
      SELECT scope, project_key, type, 'kelvinrig late rule', source, decay_status, embedding, embedding_sig,
      last_touched_at + 1000, created_at + 1000, updated_at + 1000 FROM memories ORDER BY id DESC LIMIT 1`).run();
  } finally {
    db.close();
  }
  assert.equal(hook(REPO, root, 'prompt-submit', input).status, 0);
  assert.equal(metricsLines(root).at(-1).service_index_rows_read, 1, 'one new vector, one read');
});

test('client: a `ready` that arrived while the client was not running is taken, not read as the window (spec §11 A4)', async (t) => {
  // Live, a third of the hooks ran inline after "no ready within the pre-accept window" with no other request in the
  // worker, on a machine at load 100-190 over 10 cores. A process descheduled past the window wakes with the window
  // timer due AND the worker's answer readable; Node runs timers before I/O, so the answer used to lose. Here the
  // client's thread is held for 300 ms while the worker's `ready` (sent 50 ms after the request) lands.
  const child = spawn(process.execPath, ['-e', `
    const { createServer } = require('node:net');
    const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ccmem-hs-sched-'));
    const socketPath = require('node:path').join(dir, 'hook.sock');
    createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        for (let at; (at = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(at + 1)) {
          const message = JSON.parse(buffer.slice(0, at));
          if (message.go) socket.end(JSON.stringify({ done: { kind: 'none' }, stderr: [] }) + '\\n');
          else { process.stdout.write('got\\n'); setTimeout(() => socket.write(JSON.stringify({ ready: true }) + '\\n'), 50); }
        }
      });
    }).listen(socketPath, () => process.stdout.write(socketPath + '\\n'));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  child.stdout.setEncoding('utf8');
  const lines = [];
  const next = () => new Promise((resolve) => {
    if (lines.length) return resolve(lines.shift());
    child.stdout.once('data', (chunk) => {
      lines.push(...chunk.split('\n').filter(Boolean));
      resolve(lines.shift());
    });
  });
  const socketPath = await next();
  const answer = callHookService({ socketPath, request: { v: 1 }, deadlineMs: 5000, windowMs: 100 });
  assert.equal(await next(), 'got');
  const until = Date.now() + 300;
  while (Date.now() < until);
  assert.equal((await answer).status, 'ok');
});

/** A worker in another process that answers like hook-worker.mjs: `ready` 50 ms after the request, then waits GO_WAIT_MS for `go` and closes. */
async function fakeWorkerProcess(t) {
  const child = spawn(process.execPath, ['-e', `
    const { createServer } = require('node:net');
    const path = require('node:path');
    const dir = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'ccmem-hs-gone-'));
    const socketPath = path.join(dir, 'hook.sock');
    createServer((socket) => {
      let buffer = '';
      let gaveUp = null;
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        buffer += chunk;
        for (let at; (at = buffer.indexOf('\\n')) !== -1; buffer = buffer.slice(at + 1)) {
          const message = JSON.parse(buffer.slice(0, at));
          if (message.go) {
            clearTimeout(gaveUp);
            process.stdout.write('go\\n');
            socket.end(JSON.stringify({ done: { kind: 'none' }, stderr: [] }) + '\\n');
          } else {
            process.stdout.write('got\\n');
            setTimeout(() => {
              socket.write(JSON.stringify({ ready: true }) + '\\n');
              gaveUp = setTimeout(() => { process.stdout.write('gave up\\n'); socket.destroy(); }, ${GO_WAIT_MS});
            }, 50);
          }
        }
      });
    }).listen(socketPath, () => process.stdout.write(socketPath + '\\n'));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  child.stdout.setEncoding('utf8');
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const seen = (word) => new Promise((resolve) => {
    const check = () => (out.split('\n').includes(word) ? resolve() : setTimeout(check, 5));
    check();
  });
  while (!out.includes('\n')) await new Promise((resolve) => setTimeout(resolve, 5));
  return { socketPath: out.split('\n')[0], seen, said: () => out.split('\n').slice(1).filter(Boolean) };
}

test('client: a `ready` read after the worker may have given up on `go` is the window, not a go into the void (review of §11 A4)', async (t) => {
  // The client is held 1.3 s right after its request: the worker's `ready` lands at 50 ms and it gives up at ~1.05 s.
  // A `go` sent then would wait out the whole deadline (~4.4 s live) for an empty answer; before the window fix the
  // same timing ran the hook inline. Nothing has run, so inline is right.
  const worker = await fakeWorkerProcess(t);
  const started = Date.now();
  const answer = callHookService({ socketPath: worker.socketPath, request: { v: 1 }, deadlineMs: 4000, windowMs: 100 });
  await worker.seen('got');
  const until = Date.now() + 1300;
  while (Date.now() < until);
  const result = await answer;
  assert.deepEqual(result, { status: 'window', reason: 'ready too late to send go' });
  assert.ok(Date.now() - started < 2500, `answered in ${Date.now() - started} ms`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!worker.said().includes('go'), 'no go was sent');
});

test('the worker closes a connection whose `go` never came, and serves the next request (review of §11 A4)', async (t) => {
  const root = buildStore(t, REPO, { serviceOn: true });
  startService(t, REPO, root);
  const socketPath = path.join(root, 'hook.sock');
  const { createConnection } = await import('node:net');
  const socket = createConnection(socketPath);
  socket.setEncoding('utf8');
  let received = '';
  socket.on('data', (chunk) => { received += chunk; });
  const closed = new Promise((resolve) => socket.on('close', resolve));
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  socket.write(`${JSON.stringify({ v: 1, mode: 'session-start', argv: [], hookData: { session_id: SESSION, cwd: project }, env: isolatedEnv(root), root })}\n`);
  const started = Date.now();
  const outcome = await Promise.race([closed.then(() => 'closed'), new Promise((resolve) => setTimeout(() => resolve('still open'), GO_WAIT_MS + 3000))]);
  socket.destroy();
  assert.match(received, /"ready":true/);
  assert.equal(outcome, 'closed', `the worker closed the connection ${Date.now() - started} ms after the request`);
  // The next client is served: the worker is not stuck on the abandoned one.
  assert.equal(hook(REPO, root, 'prompt-submit', { session_id: SESSION, cwd: project, prompt: 'how do quokkaflux deploys run' }).status, 0);
  assert.equal(metricsLines(root).at(-1).hook_path, 'service');
});
