import { chmodSync, statSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';

import { codeTreeStamp } from './code-stamp.mjs';
import { createAcceptor } from './hook-acceptor-core.mjs';

/**
 * The hook service's acceptor thread (concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.1). It holds
 * no large heap and runs no SQLite: it listens on hook.sock, answers `ready` or a refusal, and passes committed
 * requests to the compute thread (hook-worker.mjs) over a MessagePort. It listens only once the compute thread is warm.
 *
 * workerData: { socketPath, root, port }   port: the MessagePort to the compute thread
 * to the parent:   { type: 'listening' } | { type: 'error', message } | { type: 'stopped' }
 * from the parent: { type: 'stop' } | { type: 'stop', computeDead: true }
 */
const STAMP_RECHECK_MS = 1000;

function main() {
  const { socketPath, root, port } = workerData;
  let acceptor = null;
  let server = null;
  let socketIno = null;
  let stampTimer = null;
  let stopRequest = null;
  let stopped = false;

  const finishStop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(stampTimer);
    // Unlink only the socket this thread created: after a lock takeover the path may be a successor's (finding 10a).
    try {
      if (socketIno !== null && statSync(socketPath).ino === socketIno) unlinkSync(socketPath);
    } catch {}
    parentPort.postMessage({ type: 'stopped' });
  };

  const stop = (request) => {
    server?.close();
    if (acceptor) acceptor.stop(request);
    else finishStop();
  };

  port.on('message', (message) => {
    if (message?.type === 'done') {
      acceptor?.onDone(message);
      return;
    }
    if (message?.type !== 'warm' || acceptor !== null || stopRequest !== null) return;
    // The stamp walk is synchronous (p50 1.35 ms, max 7.92 ms measured, spec §1.1), so it runs on this timer, never on a
    // request: a request reads the cached value, at most one recheck interval old, as the single-thread worker's was.
    let stampNow = message.loadedStamp;
    stampTimer = setInterval(() => {
      stampNow = codeTreeStamp();
    }, STAMP_RECHECK_MS);
    acceptor = createAcceptor({
      root,
      loadedStamp: message.loadedStamp,
      readStamp: () => stampNow,
      maxQueueWaitMs: message.maxQueueWaitMs,
      postRun: ({ id, request }) => port.postMessage({ type: 'run', id, request }),
      onStopped: finishStop
    });
    server = createServer((socket) => {
      socket.setEncoding('utf8');
      acceptor.onConnection(socket);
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
      if (stopRequest !== null) return;
      parentPort.postMessage({ type: 'listening' });
    });
  });

  parentPort.on('message', (message) => {
    if (message?.type !== 'stop') return;
    stopRequest = { computeDead: message.computeDead === true };
    stop(stopRequest);
  });
}

if (parentPort && workerData?.port) main();
