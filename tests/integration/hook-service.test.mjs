import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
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
function buildStore(t, code, { serviceOn, hookService = {} }) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-hs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    embedding: { enabled: true, provider: 'transformers-local' },
    hook_service: { enabled: serviceOn, ...hookService }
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

/**
 * The daemon's host, without the rest of the daemon: starts the service on `root` and stops it on SIGTERM, printing
 * how long the stop took (`stopped <ms>`) on stdout.
 */
function startService(t, code, root, extraEnv = {}) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
    const { startHookService } = await import(${JSON.stringify(path.join(code, 'scripts', 'daemon', 'hook-service-host.mjs'))});
    const host = startHookService({ root: process.env.CCMEM_DATA_ROOT, dbPath: process.env.CCMEM_DATA_ROOT + '/global.db' });
    const keep = setInterval(() => {}, 1000);
    // The socket file appears at bind, before listen: a connect in between is refused. Ready = a connect succeeded.
    const { connect } = await import('node:net');
    const { writeFileSync } = await import('node:fs');
    const sock = process.env.CCMEM_DATA_ROOT + '/hook.sock';
    for (;;) {
      const ok = await new Promise((resolve) => {
        const s = connect(sock);
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
      });
      if (ok) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    writeFileSync(process.env.CCMEM_DATA_ROOT + '/service.ready', '');
    process.on('SIGTERM', async () => {
      const started = performance.now();
      await host?.stop();
      process.stdout.write('stopped ' + (performance.now() - started) + '\\n');
      clearInterval(keep);
      process.exit(0);
    });
  `], { env: isolatedEnv(root, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  t.after(() => child.kill('SIGTERM'));
  const socket = path.join(root, 'hook.sock');
  const until = Date.now() + 10_000;
  while (!existsSync(path.join(root, 'service.ready'))) {
    assert.ok(Date.now() < until, `the service never listened: ${stderr}`);
    spawnSync('sleep', ['0.05']);
  }
  return { child, socketPath: socket, stderr: () => stderr, stdout: () => stdout };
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
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: extra.prompt ?? mode } })}\n`);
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
    assert.ok(line.service_queue_ms >= 0 && line.service_queue_ms <= line.service_ms, `${line.hook} queued ${line.service_queue_ms} ms`);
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
  socket.write(`${JSON.stringify({ v: 2, mode: 'session-start', argv: [], hookData: { session_id: SESSION, cwd: project }, env: isolatedEnv(root), root, deadlineMs: 1500 })}\n`);
  const started = Date.now();
  const outcome = await Promise.race([closed.then(() => 'closed'), new Promise((resolve) => setTimeout(() => resolve('still open'), GO_WAIT_MS + 3000))]);
  socket.destroy();
  assert.match(received, /"ready":true/);
  assert.equal(outcome, 'closed', `the worker closed the connection ${Date.now() - started} ms after the request`);
  // The next client is served: the worker is not stuck on the abandoned one.
  assert.equal(hook(REPO, root, 'prompt-submit', { session_id: SESSION, cwd: project, prompt: 'how do quokkaflux deploys run' }).status, 0);
  assert.equal(metricsLines(root).at(-1).hook_path, 'service');
});

// ---- Concurrency spec 2026-12-09-hook-service-concurrency-design.md §4: the acceptor ----------------------------------

const HOLD_MODULE = fileURLToPath(new URL('../helpers/hold-hook.mjs', import.meta.url));

/** A service whose compute thread runs tests/helpers/hold-hook.mjs instead of the real handlers. */
function holdService(t, hookService) {
  const root = buildStore(t, REPO, { serviceOn: true, hookService });
  const runsFile = path.join(root, 'runs.jsonl');
  const service = startService(t, REPO, root, { CCMEM_TEST_HOOK_MODULE: HOLD_MODULE });
  const runs = () => (existsSync(runsFile) ? readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const request = (id, extra = {}) => ({
    v: 2, mode: 'stop', argv: [], env: {}, root, deadlineMs: 60_000,
    ...extra,
    hookData: { id, runsFile, holdMs: 0, ...(extra.hookData ?? {}) }
  });
  return { root, service, runs, request };
}

async function until(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * A client that speaks the wire itself, so a test can withhold `go`, send it late, or drop the connection. Every event
 * gets a wall-clock time (Date.now(): the same clock the hold handler records its start with).
 */
function rawClient(socketPath, request, { goAfterMs = 0, sendGo = true, dropAfterGoMs = null, dropBeforeGo = false } = {}) {
  const log = { ready: false, refused: null, done: false, closed: false, sentGoAt: null, droppedAt: null, readyAt: null, closedAt: null, startedAt: Date.now() };
  const socket = createConnection(socketPath);
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  const closed = new Promise((resolve) => socket.on('close', () => {
    log.closed = true;
    log.closedAt = Date.now();
    resolve(log);
  }));
  const drop = () => {
    if (log.droppedAt === null && !log.closed) log.droppedAt = Date.now();
    socket.destroy();
  };
  socket.on('data', lineReader((message) => {
    if (message.refused) log.refused = message.refused;
    if (message.done) log.done = true;
    if (message.ready === true) {
      log.ready = true;
      log.readyAt = Date.now();
      if (dropBeforeGo) {
        drop();
        return;
      }
      if (!sendGo) return;
      setTimeout(() => {
        if (socket.destroyed) return;
        log.sentGoAt = Date.now();
        socket.write(`${JSON.stringify({ go: true })}\n`);
        if (dropAfterGoMs !== null) setTimeout(drop, dropAfterGoMs);
      }, goAfterMs);
    }
  }, () => {}));
  socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  return { log, closed, socket };
}

test('A1: while the compute thread is held in a handler, the next client still gets `ready` at once and is served after it', async (t) => {
  // The serial worker sent `ready` only from its drain loop: a hook arriving behind an 800 ms handler waited past the
  // 100 ms window and ran inline. The acceptor answers from its own thread.
  const { service, runs, request } = holdService(t, { max_queue_wait_ms: 5000 });
  const first = callHookService({ socketPath: service.socketPath, request: request(1, { mode: 'prompt-submit', hookData: { holdMs: 800 } }), deadlineMs: 4000 });
  await until(() => runs().length === 1, 'the first handler to start');
  const timing = {};
  const second = await callHookService({ socketPath: service.socketPath, request: request(2, { mode: 'prompt-submit' }), deadlineMs: 4000, timing });
  assert.equal(second.status, 'ok', JSON.stringify(second));
  assert.ok(timing.waitMs < 50, `the second client waited ${timing.waitMs} ms for ready`);
  assert.equal((await first).status, 'ok');
  assert.deepEqual(runs().map((run) => run.id), [1, 2], 'served in arrival order, each once');
  assert.ok(second.queueMs >= 500, `the second request queued ${second.queueMs} ms behind the first`);
});

test('A2: an idle service admits a tight session_start; behind a long request the next client is refused `busy` at once', async (t) => {
  const { service, runs, request } = holdService(t, {});
  // Idle: a session_start with 1,500 ms left (prior p90 1,450 ms) is admitted. The first draft refused it forever.
  const idle = await callHookService({ socketPath: service.socketPath, request: request(1, { mode: 'session-start', deadlineMs: 1500 }), deadlineMs: 1500 });
  assert.equal(idle.status, 'ok', JSON.stringify(idle));
  // In flight: a prompt (prior p90 1,700 ms > max_queue_wait_ms 250). Waiting behind it is slower than running inline.
  const long = callHookService({ socketPath: service.socketPath, request: request(2, { mode: 'prompt-submit', hookData: { holdMs: 1500 } }), deadlineMs: 4000 });
  await until(() => runs().length === 2, 'the long handler to start');
  const timing = {};
  const busy = await callHookService({ socketPath: service.socketPath, request: request(3, { mode: 'prompt-submit' }), deadlineMs: 4000, timing });
  assert.deepEqual(busy, { status: 'refused', reason: 'busy' }, 'refused: the caller runs inline');
  assert.ok(timing.waitMs < 50, `refused after ${timing.waitMs} ms`);
  assert.equal((await long).status, 'ok');
  assert.deepEqual(runs().map((run) => run.id), [1, 2], 'the busy client never ran in the service');
});

test('A3: 200 clients in simultaneous bursts, dropping, late and early: a handler runs exactly for the clients that committed and are still there', async (t) => {
  const { service, runs, request } = holdService(t, { max_queue_wait_ms: 100_000 });
  // (iii) Admission counts a `ready` whose `go` has not come: ten clients arriving at once at an idle service, none
  // sending `go` yet, are four admitted and six refused -- not ten queued behind each other.
  const burst = Array.from({ length: 10 }, (_, i) => rawClient(service.socketPath, request(`b${i}`), { sendGo: false }));
  await Promise.all(burst.map(({ log }) => until(() => log.ready || log.refused || log.closed, 'a verdict')));
  await Promise.all(burst.map(({ closed }) => closed));
  assert.deepEqual(runs(), [], 'no `go`, no run');
  assert.equal(burst.filter(({ log }) => log.ready).length, 4, 'four pending at most');
  assert.ok(burst.filter(({ log }) => !log.ready).every(({ log }) => log.refused === 'busy'), JSON.stringify(burst.map(({ log }) => log)));

  // A seeded generator, so a red run can be replayed.
  let seed = 20261210;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const clients = [];
  for (let wave = 0; wave < 20; wave += 1) {
    const wave_ = [];
    for (let i = 0; i < 10; i += 1) {
      const id = `w${wave}-${i}`;
      const kind = ['go', 'go', 'go', 'nogo', 'dropBeforeGo', 'dropAfterGo', 'lateGo', 'tight'][Math.floor(random() * 8)];
      const options = {
        go: {},
        nogo: { sendGo: false },
        dropBeforeGo: { dropBeforeGo: true },
        dropAfterGo: { dropAfterGoMs: Math.floor(random() * 300) },
        lateGo: { goAfterMs: 200 + Math.floor(random() * 1200) },
        tight: {}
      }[kind];
      const deadlineMs = kind === 'tight' ? 50 + Math.floor(random() * 400) : 60_000;
      const holdMs = 50 + Math.floor(random() * 150);
      wave_.push({ id, kind, deadlineMs, ...rawClient(service.socketPath, request(id, { deadlineMs, hookData: { holdMs } }), options) });
    }
    // The nogo clients hang up after a while, as a client whose window expired does.
    setTimeout(() => wave_.filter((c) => c.kind === 'nogo').forEach((c) => c.socket.destroy()), 300);
    clients.push(...wave_);
    await new Promise((resolve) => setTimeout(resolve, Math.floor(random() * 400)));
  }
  await Promise.all(clients.map(({ closed }) => closed));
  const ran = runs();
  const ranIds = ran.map((run) => run.id).filter((id) => String(id).startsWith('w'));
  const byId = new Map(clients.map((c) => [c.id, c]));
  assert.equal(new Set(ranIds).size, ranIds.length, 'no request ran twice');
  const SLACK_MS = 250;
  for (const run of ran.filter((r) => String(r.id).startsWith('w'))) {
    const { log, kind, deadlineMs } = byId.get(run.id);
    assert.ok(log.sentGoAt !== null && log.sentGoAt <= run.at, `${run.id} (${kind}) ran without having sent go`);
    if (log.droppedAt !== null) assert.ok(run.at - log.droppedAt < SLACK_MS, `${run.id} (${kind}) ran ${run.at - log.droppedAt} ms after its client left`);
    assert.ok(run.at - (log.startedAt + deadlineMs) < SLACK_MS, `${run.id} (${kind}) ran ${run.at - log.startedAt} ms after arrival, past its ${deadlineMs} ms deadline`);
  }
  for (const c of clients) {
    // Inline runs = the clients that did not commit: every one of them is free to run the hook itself, and none ran here.
    if (c.log.sentGoAt === null) assert.ok(!ranIds.includes(c.id), `${c.id} (${c.kind}) never sent go but ran`);
    // A committed client that stayed, with time to spare, is served exactly once.
    if (c.kind === 'go' && c.log.ready) assert.ok(c.log.done && ranIds.includes(c.id), `${c.id} committed and stayed but was not served`);
  }
  const committed = clients.filter((c) => c.log.sentGoAt !== null).length;
  const servedGo = clients.filter((c) => c.kind === 'go' && c.log.done).length;
  assert.ok(servedGo > 20 && committed > servedGo / 2, `the run exercised the queue (${servedGo} served, ${committed} committed, ${ranIds.length} ran)`);
  assert.ok(clients.some((c) => c.log.refused === 'busy'), 'admission refused some');
});

test('A9: on stop the request in flight finishes, the queued ones are closed at once, and stop does not wait for them', async (t) => {
  const { service, runs, request } = holdService(t, { max_queue_wait_ms: 100_000 });
  const first = rawClient(service.socketPath, request('in-flight', { hookData: { holdMs: 1500 } }));
  await until(() => runs().length === 1, 'the first handler to start');
  const queued = [rawClient(service.socketPath, request('queued-1')), rawClient(service.socketPath, request('queued-2'))];
  await until(() => queued.every(({ log }) => log.sentGoAt !== null), 'both queued clients to commit');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const stopAt = Date.now();
  service.child.kill('SIGTERM');
  const [one, two] = await Promise.all(queued.map(({ closed }) => closed));
  for (const log of [one, two]) {
    assert.equal(log.done, false, 'a queued request did not run');
    assert.ok(log.closedAt - stopAt < 100, `a queued client read lost ${log.closedAt - stopAt} ms after the stop`);
  }
  const inFlight = await first.closed;
  assert.equal(inFlight.done, true, 'the request in flight finished and answered');
  await until(() => /stopped /.test(service.stdout()), 'the stop to resolve');
  const stopMs = Number(service.stdout().match(/stopped ([\d.]+)/)[1]);
  assert.ok(stopMs < 3000, `stop took ${stopMs} ms`);
  assert.deepEqual(runs().map((run) => run.id), ['in-flight']);
});
