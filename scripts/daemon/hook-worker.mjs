import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

import { codeTreeStamp } from './code-stamp.mjs';

/**
 * The hook service's compute thread (warm-hook spec 2026-12-09-warm-hook-service-design.md; concurrency spec
 * 2026-12-09-hook-service-concurrency-design.md §4.1): runs the same hookOutcome the inline hook runs, one request at a
 * time, with the vectors resident. It owns no socket: the acceptor thread (hook-acceptor.mjs) talks to the clients and
 * posts it a `run` only for a connection whose client has sent `go`.
 *
 * workerData: { dbPath, port }   port: the MessagePort to the acceptor
 * to the acceptor:   { type: 'warm', loadedStamp, maxQueueWaitMs } once, then { type: 'done', id, outcome, stderr, indexRowsRead, msBusiness }
 * from the acceptor: { type: 'run', id, request }
 * to the parent:     { type: 'error', message } | { type: 'stopped' }
 * from the parent:   { type: 'stop' }   answered with `stopped` once no request is running
 */
async function main() {
  const { dbPath, port } = workerData;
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
  // Concurrency spec criterion A1: a test holds this thread in a handler of its own. Honoured only in test mode.
  if (process.env.CCMEM_TEST_MODE === '1' && process.env.CCMEM_TEST_HOOK_MODULE) {
    ({ hookOutcome } = await import(process.env.CCMEM_TEST_HOOK_MODULE));
  }
  const { createVectorIndex } = await import('../lib/vector-index.mjs');
  const vectorIndex = createVectorIndex({
    open: () => {
      const conn = new DatabaseSync(dbPath, { readOnly: true });
      conn.exec('PRAGMA busy_timeout = 5000;');
      return conn;
    }
  });
  const { loadConfig } = await import('../lib/config.mjs');
  let maxQueueWaitMs = 250;
  // Spec §11 A1: build the resident vectors before the acceptor listens. Until the socket exists every hook runs inline,
  // so the first prompt served no longer reads every vector (2.7 s measured on the real store). The signature is the one
  // the first request computes before its provider loads; if a request's differs, its query rebuilds as it always did.
  try {
    const { getProvider } = await import('../lib/embedding/provider.mjs');
    const { currentEmbeddingSig } = await import('../lib/embedding/signature.mjs');
    const config = loadConfig();
    const configured = Number(config.hook_service?.max_queue_wait_ms);
    if (Number.isFinite(configured) && configured >= 0) maxQueueWaitMs = configured;
    const provider = getProvider(config);
    const sig = provider ? currentEmbeddingSig(provider, config) : null;
    if (sig) vectorIndex.warm(sig);
  } catch (error) {
    process.stderr.write(`ccmem: hook service did not pre-build the vector index (${error?.message ?? error})\n`);
  }

  let running = false;
  let stopping = false;
  const stopped = () => {
    vectorIndex.close();
    parentPort.postMessage({ type: 'stopped' });
  };

  async function run({ id, request }) {
    running = true;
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
    const startedAt = performance.now();
    try {
      outcome = await hookOutcome(request.mode, request.argv ?? [], request.hookData ?? {}, { vectorIndex });
    } catch (error) {
      outcome = { kind: 'error', message: String(error?.stack ?? error) };
    } finally {
      process.stderr.write = writeStderr;
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    }
    const msBusiness = performance.now() - startedAt;
    const done = { type: 'done', id, outcome, stderr, indexRowsRead: vectorIndex.rowsRead() - rowsReadBefore, msBusiness };
    try {
      port.postMessage(done);
    } catch {
      // The socket used to carry JSON.stringify(outcome): keep exactly what JSON keeps when a value cannot be cloned.
      port.postMessage({ ...done, outcome: JSON.parse(JSON.stringify(outcome)) });
    }
    running = false;
    if (stopping) stopped();
  }

  port.on('message', (message) => {
    if (message?.type === 'run' && !stopping) run(message);
  });
  parentPort.on('message', (message) => {
    if (message?.type !== 'stop' || stopping) return;
    stopping = true;
    if (!running) stopped();
  });
  port.postMessage({ type: 'warm', loadedStamp, maxQueueWaitMs });
}

if (parentPort && workerData?.port) {
  main().catch((error) => parentPort.postMessage({ type: 'error', message: String(error?.stack ?? error) }));
}
