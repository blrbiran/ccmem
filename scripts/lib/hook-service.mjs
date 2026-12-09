import { createConnection } from 'node:net';
import path from 'node:path';

/**
 * The warm hook service's wire (spec 2026-12-09-warm-hook-service-design.md §9 item 1). One request per connection,
 * newline-delimited JSON:
 *
 *   client → { v, mode, argv, hookData, env, root, deadlineMs }
 *   worker → { ready: true }  |  { refused: <reason> }        when the acceptor admits or refuses the request
 *   client → { go: true }                                       only inside its pre-accept window
 *   worker → { done: <outcome>, stderr: [..], msBusiness, indexRowsRead, queueMs }   after the handler ran
 *            (indexRowsRead: the vectors the request read from the store; queueMs: accept to the compute thread)
 *
 * Version 2 (concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.1) adds `deadlineMs`, the client's
 * remaining budget, which admission and the dequeue skip use; `busy` is a refusal like the others. A version mismatch
 * is refused (`protocol`) both ways, so a client from another checkout runs inline rather than being half-understood.
 *
 * The handler runs only after `go`. So the client may run the hook inline itself exactly when it has not sent `go` --
 * the prompt is then handled once, by the client. After `go` the client never runs inline.
 */
export const PROTOCOL_VERSION = 2;
const SOCKET_NAME = 'hook.sock';
// macOS sun_path is 104 bytes with the terminator; leave room rather than fail at listen time.
const MAX_SOCKET_PATH = 100;
const PRE_ACCEPT_WINDOW_MS = 100;
/** How long the worker waits for `go` after its `ready` before it closes the connection (both ends use this). */
export const GO_WAIT_MS = 1000;
/** A `ready` taken later than GO_WAIT_MS minus this after the call began may meet a worker that already gave up. */
export const GO_MARGIN_MS = 200;
/** hooks/hooks.json's per-hook `timeout`, in ms (pinned by tests/unit/hook-service.test.mjs): the client waits at most this minus 500 ms. */
export const HARNESS_TIMEOUT_MS = { 'session-start': 2000, 'prompt-submit': 5000, stop: 3000 };

/** The socket path for a data root, or null when it would not fit (no service then; the hook runs inline). */
export function socketPathFor(root) {
  const full = path.join(root, SOCKET_NAME);
  return Buffer.byteLength(full) <= MAX_SOCKET_PATH ? full : null;
}

/** Splits a stream into JSON lines; calls `onLine` with each parsed object (a malformed line is an error). */
export function lineReader(onLine, onError) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        onError(error);
        return;
      }
      onLine(parsed);
    }
  };
}

/**
 * Asks the service to run one hook. Resolves (never rejects) to one of:
 *   { status: 'absent' | 'refused' | 'window' | 'unavailable', reason }   nothing ran: the caller runs inline
 *   { status: 'ok', outcome, stderr, msBusiness, indexRowsRead, queueMs }
 *   { status: 'lost' | 'timeout' }                                          may have run: the caller must NOT run inline
 *
 * `timing`, when given, gets `waitMs`: from the call to the verdict (`ready`, a refusal, the window, or a connection
 * failure before `ready`) -- concurrency spec §4.5, so a refusal can be told apart from a slow service.
 */
export function callHookService({ socketPath, request, deadlineMs, windowMs = PRE_ACCEPT_WINDOW_MS, connect = createConnection, timing = null }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    let committed = false;
    let settled = false;
    let socket;
    const verdict = () => {
      if (timing && timing.waitMs === undefined) timing.waitMs = performance.now() - startedAt;
    };
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      verdict();
      clearTimeout(windowTimer);
      clearTimeout(deadlineTimer);
      socket?.destroy();
      resolve(answer);
    };
    // Spec §11 A4: a client the machine did not schedule for longer than the window wakes with this timer due and the
    // worker's `ready` already readable. Timers run before I/O within a loop turn, so the verdict waits for this turn's
    // I/O: a `ready` that has arrived is taken, one that has not still means the window. `go` stays the only commit.
    const windowTimer = setTimeout(() => setImmediate(() => {
      if (!committed) finish({ status: 'window', reason: 'no ready within the pre-accept window' });
    }), windowMs);
    let deadlineTimer = null;

    try {
      socket = connect(socketPath);
    } catch (error) {
      finish({ status: 'absent', reason: error.code ?? error.message });
      return;
    }
    socket.setEncoding('utf8');
    socket.on('error', (error) => {
      if (committed) finish({ status: 'lost', reason: error.code ?? error.message });
      else if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') finish({ status: 'absent', reason: error.code });
      else finish({ status: 'unavailable', reason: error.code ?? error.message });
    });
    socket.on('close', () => finish(committed ? { status: 'lost', reason: 'closed after go' } : { status: 'unavailable', reason: 'closed before ready' }));
    socket.on('data', lineReader((message) => {
      if (!committed) {
        if (message.refused) {
          finish({ status: 'refused', reason: String(message.refused) });
          return;
        }
        if (message.ready === true) {
          // Review of §11 A4: a client descheduled for a second can read a `ready` the worker has already given up on;
          // its `go` would then wait out the whole deadline for nothing. The worker's `ready` cannot be older than this
          // call, so past GO_WAIT_MS - GO_MARGIN_MS from it the worker may have gone: nothing has run, run inline.
          if (performance.now() - startedAt > GO_WAIT_MS - GO_MARGIN_MS) {
            finish({ status: 'window', reason: 'ready too late to send go' });
            return;
          }
          committed = true;
          verdict();
          clearTimeout(windowTimer);
          deadlineTimer = setTimeout(() => finish({ status: 'timeout' }), Math.max(0, deadlineMs));
          socket.write(`${JSON.stringify({ go: true })}\n`);
        }
        return;
      }
      if (message.done) finish({ status: 'ok', outcome: message.done, stderr: message.stderr ?? [], msBusiness: message.msBusiness, indexRowsRead: message.indexRowsRead, queueMs: message.queueMs });
    }, () => finish(committed ? { status: 'lost', reason: 'malformed reply' } : { status: 'unavailable', reason: 'malformed reply' })));
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  });
}
