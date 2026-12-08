import { chmodSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

import { GO_WAIT_MS, PROTOCOL_VERSION, lineReader } from '../lib/hook-service.mjs';

/**
 * The warm hook service (spec 2026-12-09-warm-hook-service-design.md): a worker thread of the daemon that runs the same
 * hookOutcome the inline hook runs, one request at a time, with the vectors resident. Started by daemon/main.mjs.
 *
 * workerData: { root, socketPath, dbPath }
 * messages to the parent: { type: 'listening' } | { type: 'error', message } | { type: 'stopped' }
 * messages from the parent: { type: 'stop' }
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAMP_DIRS = ['scripts', 'hooks'];
const STAMP_RECHECK_MS = 1000;

/** The code this thread runs from (review finding 2): every file under scripts/ and hooks/, not only the daemon's own. */
export function codeTreeStamp(root = REPO_ROOT) {
  let mtimeMs = 0;
  let size = 0;
  let files = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          const stat = statSync(full);
          mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
          size += stat.size;
          files += 1;
        } catch {}
      }
    }
  };
  for (const dir of STAMP_DIRS) walk(path.join(root, dir));
  return `${mtimeMs}:${size}:${files}`;
}

async function main() {
  const { root, socketPath, dbPath } = workerData;
  // Load every module a request can reach before taking the stamp, so the stamp describes the code in memory.
  let loadedStamp;
  let hookOutcome;
  for (let attempt = 0; ; attempt += 1) {
    const before = codeTreeStamp();
    ({ hookOutcome } = await import('../lib/hook-run.mjs'));
    await Promise.all([
      import('../handlers/session-start.mjs'), import('../handlers/prompt-submit.mjs'), import('../handlers/stop.mjs')
    ]);
    if (codeTreeStamp() === before || attempt >= 2) {
      loadedStamp = before;
      break;
    }
  }
  const { createVectorIndex } = await import('../lib/vector-index.mjs');
  const vectorIndex = createVectorIndex({
    open: () => {
      const conn = new DatabaseSync(dbPath, { readOnly: true });
      conn.exec('PRAGMA busy_timeout = 5000;');
      return conn;
    }
  });
  // Spec §11 A1: build the resident vectors before listening. Until the socket exists every hook runs inline, so the
  // first prompt served no longer reads every vector (2.7 s measured on the real store). The signature is the one the
  // first request computes before its provider loads; if a request's differs, its query rebuilds as it always did.
  try {
    const { loadConfig } = await import('../lib/config.mjs');
    const { getProvider } = await import('../lib/embedding/provider.mjs');
    const { currentEmbeddingSig } = await import('../lib/embedding/signature.mjs');
    const config = loadConfig();
    const provider = getProvider(config);
    const sig = provider ? currentEmbeddingSig(provider, config) : null;
    if (sig) vectorIndex.warm(sig);
  } catch (error) {
    process.stderr.write(`ccmem: hook service did not pre-build the vector index (${error?.message ?? error})\n`);
  }

  let stampCheckedAt = 0;
  let stampNow = loadedStamp;
  const codeMoved = () => {
    if (Date.now() - stampCheckedAt >= STAMP_RECHECK_MS) {
      stampNow = codeTreeStamp();
      stampCheckedAt = Date.now();
    }
    return stampNow !== loadedStamp;
  };

  const queue = [];
  let running = false;
  let stopping = false;
  let inFlight = null;

  const refusalOf = (request) => {
    if (request?.v !== PROTOCOL_VERSION) return 'protocol';
    if (request.root !== root) return 'root';
    if (codeMoved()) return 'code-changed';
    if (request.hookData?.cwd) {
      // A launchd agent can be denied a folder the person's terminal reads (macOS privacy): the context file must land
      // where the inline hook would put it, so a cwd this process cannot list is the client's to handle.
      try {
        readdirSync(request.hookData.cwd);
      } catch (error) {
        return `cwd:${error.code ?? 'unreadable'}`;
      }
    }
    return null;
  };

  const send = (socket, message) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  };

  const waitForGo = (socket, lines) => new Promise((resolve) => {
    if (lines.length) {
      resolve(lines.shift()?.go === true);
      return;
    }
    // Same rule as the client's window (spec §11 A4): a `go` already readable when this thread wakes late is taken.
    const timer = setTimeout(() => setImmediate(() => done(false)), GO_WAIT_MS);
    const done = (value) => {
      clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('line', onLine);
      resolve(value);
    };
    const onClose = () => done(false);
    const onLine = () => done(lines.shift()?.go === true);
    socket.on('close', onClose);
    socket.on('line', onLine);
  });

  async function handle({ socket, request, lines }) {
    if (socket.destroyed) return;
    const refused = stopping ? 'stopping' : refusalOf(request);
    if (refused) {
      send(socket, { refused });
      socket.end();
      return;
    }
    send(socket, { ready: true });
    if (!(await waitForGo(socket, lines))) {
      // No `go`: close, so a client that sends one late learns at once that nothing ran (`lost`), not at its deadline.
      socket.destroy();
      return;
    }

    // The request runs as the client's process would: its environment (PATH/HOME for the project-key git spawn,
    // provider keys, CCMEM_*), and its stderr returned rather than written to the daemon's log (review findings 7, 8).
    const savedEnv = { ...process.env };
    const stderr = [];
    const writeStderr = process.stderr.write;
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, request.env ?? {});
    process.stderr.write = (chunk, ...rest) => {
      stderr.push(String(chunk));
      const callback = rest.find((arg) => typeof arg === 'function');
      callback?.();
      return true;
    };
    let outcome;
    const rowsReadBefore = vectorIndex.rowsRead();
    try {
      outcome = await hookOutcome(request.mode, request.argv ?? [], request.hookData ?? {}, { vectorIndex });
    } catch (error) {
      outcome = { kind: 'error', message: String(error?.stack ?? error) };
    } finally {
      process.stderr.write = writeStderr;
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    }
    send(socket, { done: outcome, stderr, indexRowsRead: vectorIndex.rowsRead() - rowsReadBefore });
    socket.end();
  }

  async function drain() {
    if (running) return;
    running = true;
    while (queue.length) {
      inFlight = queue.shift();
      try {
        await handle(inFlight);
      } catch (error) {
        process.stderr.write(`ccmem: hook service request failed (${error?.message ?? error})\n`);
        inFlight.socket.destroy();
      }
      inFlight = null;
    }
    running = false;
    if (stopping) finishStop();
  }

  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    const lines = [];
    let request = null;
    socket.on('error', () => {});
    socket.on('data', lineReader((message) => {
      if (request === null) {
        request = message;
        queue.push({ socket, request, lines });
        drain();
      } else {
        lines.push(message);
        socket.emit('line');
      }
    }, () => socket.destroy()));
  });

  let socketIno = null;
  let stopped = false;
  function finishStop() {
    if (stopped) return;
    stopped = true;
    // Unlink only the socket this thread created: after a lock takeover the path may be a successor's (finding 10a).
    try {
      if (socketIno !== null && statSync(socketPath).ino === socketIno) unlinkSync(socketPath);
    } catch {}
    vectorIndex.close();
    parentPort.postMessage({ type: 'stopped' });
  }

  parentPort.on('message', (message) => {
    if (message?.type !== 'stop') return;
    stopping = true;
    server.close();
    for (const waiting of queue.splice(0)) {
      send(waiting.socket, { refused: 'stopping' });
      waiting.socket.end();
    }
    if (!running) finishStop();
  });

  server.on('error', (error) => parentPort.postMessage({ type: 'error', message: `${error.code ?? ''} ${error.message}`.trim() }));
  // The daemon holds the store's lock, so no other live owner can be listening here: a leftover file is a dead one's.
  try {
    unlinkSync(socketPath);
  } catch {}
  server.listen(socketPath, () => {
    try {
      chmodSync(socketPath, 0o600);
      socketIno = statSync(socketPath).ino;
    } catch {}
    parentPort.postMessage({ type: 'listening' });
  });
}

if (parentPort && workerData?.socketPath) {
  main().catch((error) => parentPort.postMessage({ type: 'error', message: String(error?.stack ?? error) }));
}
