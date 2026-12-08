import { Worker } from 'node:worker_threads';

import { socketPathFor } from '../lib/hook-service.mjs';

/** How long a stopping daemon waits for the request in flight (spec 2026-12-09 §9 item 1). */
export const STOP_DRAIN_MS = 3000;

/**
 * Starts the warm hook service's worker thread (spec 2026-12-09-warm-hook-service-design.md). A worker that fails --
 * listen error, crash, load error -- is logged once and stays off for this process; the daemon's own work is not
 * affected (review finding 10c), and every hook runs inline. Returns null when there is nothing to start.
 */
export function startHookService({ root, dbPath, log = (line) => process.stderr.write(line) }) {
  const socketPath = socketPathFor(root);
  if (socketPath === null) {
    log(`ccmem: hook service off -- socket path under ${root} is too long\n`);
    return null;
  }
  // Only the runtime flags a request needs: the daemon's own argv may carry flags a worker rejects (e.g. --input-type).
  const execArgv = process.execArgv.filter((arg) => arg === '--no-warnings' || arg === '--experimental-sqlite');
  const worker = new Worker(new URL('./hook-worker.mjs', import.meta.url), { workerData: { root, socketPath, dbPath }, execArgv });
  let alive = true;
  let onStopped = null;
  const fail = (message) => {
    if (!alive) return;
    alive = false;
    log(`ccmem: hook service off -- ${message}\n`);
    worker.terminate().catch(() => {});
    onStopped?.();
  };
  worker.on('message', (message) => {
    if (message?.type === 'error') fail(message.message);
    if (message?.type === 'stopped') onStopped?.();
  });
  worker.on('error', (error) => fail(error?.message ?? String(error)));
  worker.on('exit', () => {
    alive = false;
    onStopped?.();
  });
  worker.unref();

  return {
    socketPath,
    /** Stop accepting, wait (bounded) for the request in flight, then end the thread. */
    stop(timeoutMs = STOP_DRAIN_MS) {
      if (!alive) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(done, timeoutMs);
        function done() {
          clearTimeout(timer);
          onStopped = null;
          alive = false;
          worker.terminate().catch(() => {}).finally(resolve);
        }
        onStopped = done;
        worker.postMessage({ type: 'stop' });
      });
    }
  };
}
