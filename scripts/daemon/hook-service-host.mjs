import { MessageChannel, Worker } from 'node:worker_threads';

import { socketPathFor } from '../lib/hook-service.mjs';

/** How long a stopping daemon waits for the request in flight (spec 2026-12-09 §9 item 1). */
export const STOP_DRAIN_MS = 3000;

/**
 * Starts the warm hook service (warm-hook spec 2026-12-09-warm-hook-service-design.md; concurrency spec
 * 2026-12-09-hook-service-concurrency-design.md §4.1): an acceptor thread that owns the socket and answers at once, and
 * a compute thread that runs the handlers, joined by a MessageChannel. Either thread failing -- listen error, crash,
 * load error -- is logged once and the service stays off for this process: the acceptor refuses or closes what it
 * holds, and every hook runs inline. The daemon's own work is not affected (review finding 10c). Returns null when
 * there is nothing to start.
 */
export function startHookService({ root, dbPath, log = (line) => process.stderr.write(line) }) {
  const socketPath = socketPathFor(root);
  if (socketPath === null) {
    log(`ccmem: hook service off -- socket path under ${root} is too long\n`);
    return null;
  }
  // Only the runtime flags a request needs: the daemon's own argv may carry flags a worker rejects (e.g. --input-type).
  const execArgv = process.execArgv.filter((arg) => arg === '--no-warnings' || arg === '--experimental-sqlite');
  const { port1, port2 } = new MessageChannel();
  const compute = new Worker(new URL('./hook-worker.mjs', import.meta.url), { workerData: { dbPath, port: port1 }, transferList: [port1], execArgv });
  const acceptor = new Worker(new URL('./hook-acceptor.mjs', import.meta.url), { workerData: { root, socketPath, port: port2 }, transferList: [port2], execArgv });
  let alive = true;
  const waiters = { acceptor: [], compute: [] };
  const exited = { acceptor: false, compute: false };
  const settle = (name) => {
    for (const resolve of waiters[name].splice(0)) resolve();
  };
  /** Resolves when `worker` says `stopped` or exits, or after `ms`. */
  const stoppedOrAfter = (name, ms) => new Promise((resolve) => {
    if (exited[name]) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, Math.max(0, ms));
    waiters[name].push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  const terminateBoth = () => Promise.all([compute.terminate().catch(() => {}), acceptor.terminate().catch(() => {})]);

  const fail = (who, message) => {
    if (!alive) return;
    alive = false;
    log(`ccmem: hook service off -- ${who}: ${message}\n`);
    if (who === 'compute') {
      // Spec §4.3: the acceptor closes the committed (their clients read `lost`) and refuses the rest, then both end.
      if (!exited.acceptor) acceptor.postMessage({ type: 'stop', computeDead: true });
      stoppedOrAfter('acceptor', 500).then(terminateBoth);
    } else {
      // Spec §4.1, acceptor death: no socket answers any more, so every hook runs inline; the request in flight may
      // finish (bounded), and nothing is queued behind it because only the acceptor queues.
      if (!exited.compute) compute.postMessage({ type: 'stop' });
      stoppedOrAfter('compute', STOP_DRAIN_MS).then(terminateBoth);
    }
  };
  for (const [name, worker] of [['acceptor', acceptor], ['compute', compute]]) {
    worker.on('message', (message) => {
      if (message?.type === 'error') fail(name, message.message);
      if (message?.type === 'stopped') settle(name);
    });
    worker.on('error', (error) => fail(name, error?.message ?? String(error)));
    worker.on('exit', () => {
      exited[name] = true;
      settle(name);
      fail(name, 'thread exited');
    });
    worker.unref();
  }

  return {
    socketPath,
    /** Stop accepting, let the request in flight finish (bounded), close the queued ones, then end both threads. */
    async stop(timeoutMs = STOP_DRAIN_MS) {
      if (!alive) return;
      alive = false;
      const started = performance.now();
      if (!exited.acceptor) acceptor.postMessage({ type: 'stop' });
      await stoppedOrAfter('acceptor', timeoutMs);
      if (!exited.compute) compute.postMessage({ type: 'stop' });
      await stoppedOrAfter('compute', timeoutMs - (performance.now() - started));
      await terminateBoth();
    }
  };
}
