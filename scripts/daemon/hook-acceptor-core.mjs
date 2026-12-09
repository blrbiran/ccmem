import { readdir } from 'node:fs/promises';

import { GO_WAIT_MS, PROTOCOL_VERSION, lineReader } from '../lib/hook-service.mjs';

/**
 * The acceptor's request path (concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.1-§4.3). Everything a
 * connection touches between accept and the answer lives here, and none of it is synchronous file-system work or
 * SQLite (criterion A5 reads this module's import graph and source): the code stamp is read from a cache the thread's
 * timer refreshes, and the cwd check is `fs.promises.readdir`.
 *
 * Per connection: read the request, refuse (protocol, root, stopping, code-changed, cwd:<code>, busy) or answer
 * `ready`, wait GO_WAIT_MS for `go`, queue it, and hand it to the compute thread when that is free. The handler runs
 * only for a connection whose `go` was read, so a client that has not sent `go` may run the hook inline itself.
 */
const RING = 32;
const RING_MIN = 8;
const MAX_PENDING = 4;
/** p90 of the handler time per hook, measured live before this service (spec §4.2), used until 8 runs are known. */
const PRIOR_P90_MS = { 'prompt-submit': 1700, stop: 410, 'session-start': 1450 };
const FALLBACK_PRIOR_MS = 1700;

export function createAcceptor({ root, loadedStamp, readStamp, maxQueueWaitMs, postRun, onStopped, now = () => performance.now() }) {
  const rings = new Map();
  const ready = new Set(); // got `ready`, no `go` yet: they may commit at any moment (spec §4.2 "pending")
  const queue = []; // committed, waiting for the compute thread
  let inFlight = null;
  let stopping = false;
  let stopFinished = false;
  let nextId = 1;

  const p90 = (mode) => {
    const ring = rings.get(mode);
    if (!ring || ring.length < RING_MIN) return PRIOR_P90_MS[mode] ?? FALLBACK_PRIOR_MS;
    const sorted = [...ring].sort((a, b) => a - b);
    return sorted[Math.ceil(0.9 * sorted.length) - 1];
  };
  const record = (mode, ms) => {
    if (!Number.isFinite(ms)) return;
    const ring = rings.get(mode) ?? [];
    ring.push(ms);
    if (ring.length > RING) ring.shift();
    rings.set(mode, ring);
  };

  /** Spec §4.2. An idle service always admits; otherwise the estimated queue wait must fit both bounds. */
  const admits = (deadlineMs) => {
    const pending = [...ready, ...queue];
    if (inFlight === null && pending.length === 0) return true;
    let ahead = inFlight === null ? 0 : Math.max(0, p90(inFlight.request.mode) - (now() - inFlight.runAt));
    for (const conn of pending) ahead += p90(conn.request.mode);
    return ahead <= maxQueueWaitMs && ahead <= deadlineMs && pending.length < MAX_PENDING;
  };

  const send = (conn, message) => {
    if (!conn.socket.destroyed) conn.socket.write(`${JSON.stringify(message)}\n`);
  };
  const refuse = (conn, reason) => {
    conn.state = 'refused';
    send(conn, { refused: reason });
    conn.socket.end();
  };
  const drop = (conn) => {
    conn.state = 'closed';
    ready.delete(conn);
    clearTimeout(conn.goTimer);
    conn.socket.destroy();
  };

  const refusalOf = (request) => {
    if (request?.v !== PROTOCOL_VERSION || !Number.isFinite(request.deadlineMs)) return 'protocol';
    if (request.root !== root) return 'root';
    if (readStamp() !== loadedStamp) return 'code-changed';
    return null;
  };

  async function admit(conn) {
    const { request } = conn;
    let refused = stopping ? 'stopping' : refusalOf(request);
    if (!refused && request.hookData?.cwd) {
      // A launchd agent can be denied a folder the person's terminal reads (macOS privacy): the context file must land
      // where the inline hook would put it, so a cwd this process cannot list is the client's to handle. Async, so a
      // hung mount cannot stall the other connections.
      try {
        await readdir(request.hookData.cwd);
      } catch (error) {
        refused = `cwd:${error.code ?? 'unreadable'}`;
      }
    }
    if (conn.socket.destroyed) {
      conn.state = 'closed';
      return;
    }
    if (!refused && stopping) refused = 'stopping';
    if (!refused && !admits(request.deadlineMs)) refused = 'busy';
    if (refused) {
      refuse(conn, refused);
      return;
    }
    conn.state = 'ready';
    ready.add(conn);
    send(conn, { ready: true });
    // Same rule as the client's window (warm-hook spec §11 A4): a `go` already readable when this thread wakes late is
    // taken. No `go`: close, so a client that sends one late learns at once that nothing ran (`lost`).
    conn.goTimer = setTimeout(() => setImmediate(() => {
      if (conn.state === 'ready') drop(conn);
    }), GO_WAIT_MS);
    if (conn.lines.length) onLine(conn);
  }

  function onLine(conn) {
    if (conn.state !== 'ready') return;
    const message = conn.lines.shift();
    if (message?.go !== true) {
      drop(conn);
      return;
    }
    clearTimeout(conn.goTimer);
    ready.delete(conn);
    conn.state = 'queued';
    queue.push(conn);
    pump();
  }

  /** Spec §4.3: hand the next committed request to the compute thread, skipping any whose client is gone or out of time. */
  function pump() {
    if (inFlight !== null || stopping) return;
    while (queue.length) {
      const conn = queue.shift();
      if (conn.socket.destroyed || now() > conn.deadlineAt) {
        drop(conn);
        continue;
      }
      conn.state = 'running';
      conn.runAt = now();
      inFlight = conn;
      postRun({ id: conn.id, request: conn.request });
      return;
    }
  }

  function finishStopIfIdle() {
    if (!stopping || inFlight !== null || stopFinished) return;
    stopFinished = true;
    onStopped();
  }

  return {
    /** A new client connection (a net.Socket in utf8 mode). */
    onConnection(socket) {
      const conn = { id: nextId++, socket, request: null, lines: [], state: 'reading', arrivedAt: now(), deadlineAt: Infinity, goTimer: null, runAt: 0 };
      socket.on('error', () => {});
      socket.on('close', () => {
        if (conn.state === 'ready') drop(conn);
      });
      socket.on('data', lineReader((message) => {
        if (conn.request === null) {
          conn.request = message;
          conn.state = 'checking';
          conn.deadlineAt = conn.arrivedAt + (Number.isFinite(message?.deadlineMs) ? message.deadlineMs : 0);
          admit(conn).catch(() => drop(conn));
        } else {
          conn.lines.push(message);
          onLine(conn);
        }
      }, () => drop(conn)));
    },
    /** The compute thread's answer for the request in flight. */
    onDone({ id, outcome, stderr, indexRowsRead, msBusiness }) {
      const conn = inFlight;
      if (conn === null || conn.id !== id) return;
      inFlight = null;
      record(conn.request.mode, msBusiness);
      send(conn, { done: outcome, stderr, indexRowsRead, msBusiness, queueMs: conn.runAt - conn.arrivedAt });
      conn.socket.end();
      conn.state = 'done';
      pump();
      finishStopIfIdle();
    },
    /**
     * Spec §4.3 on stop: refuse the uncommitted (`stopping`), close the committed-but-queued (their clients read `lost`),
     * and let only the request in flight finish. `computeDead`: that one is lost too.
     */
    stop({ computeDead = false } = {}) {
      stopping = true;
      for (const conn of [...ready]) {
        ready.delete(conn);
        clearTimeout(conn.goTimer);
        refuse(conn, 'stopping');
      }
      for (const conn of queue.splice(0)) drop(conn);
      if (computeDead && inFlight !== null) {
        drop(inFlight);
        inFlight = null;
      }
      finishStopIfIdle();
    }
  };
}
