import { writeAudit } from '../lib/audit.mjs';
import { loadConfig } from '../lib/config.mjs';

// Which backend runs the daemon's LLM work, given the human's preference, the
// persisted "exhausted until" state and the switch proposals (spec §5.5).
// Failover never happens on its own: an exhausted backend opens a proposal,
// and only an approved one moves work elsewhere. Going back to the preferred
// backend once its reset time has passed needs no approval.

export const BACKEND_IDS = ['claude', 'codex', 'omp'];
const DEFAULT_ORDER = ['claude', 'codex', 'omp'];
// Used when a backend reports exhaustion without saying when it resets.
const DEFAULT_EXHAUSTION_MS = 3_600_000;
const MIN_RETRY_AFTER_MS = 60_000;
// error_excerpt prefix on a queued retry that waits out a backend's
// exhaustion (loop.mjs scheduleRetry), followed by `<backend>: `. Approving a
// switch away from that backend runs those tasks now instead of at the reset.
export const EXHAUSTED_RETRY_MARK = 'backend_exhausted:';
// error_excerpt prefix on a retry whose backend could not run it (loop.mjs scheduleRetry), followed by the count of such
// waits: `backend_unavailable:<n>: <message>` (spec 2026-12-02-unhealthy-backend-failover Revision 1 item 5).
export const UNAVAILABLE_RETRY_MARK = 'backend_unavailable:';

export function preferredBackend(config) {
  return config?.llm?.backend ?? 'claude';
}

export function backendOrder(config) {
  const order = config?.llm?.backend_order;
  return Array.isArray(order) && order.length ? order : DEFAULT_ORDER;
}

export function exhaustedUntil(db, backend, now = Date.now()) {
  const until = db.prepare(
    `SELECT exhausted_until FROM llm_backend_state WHERE backend = ?`
  ).get(backend)?.exhausted_until;
  return until != null && until > now ? until : null;
}

export function openProposal(db) {
  return db.prepare(
    `SELECT id, from_backend, to_backend, reason, created_at, approved_at, superseded_at
     FROM llm_switch_proposals
     WHERE approved_at IS NULL AND superseded_at IS NULL
     ORDER BY id DESC
     LIMIT 1`
  ).get() ?? null;
}

function approvedProposals(db) {
  return db.prepare(
    `SELECT id, from_backend, to_backend, reason, created_at, approved_at, superseded_at
     FROM llm_switch_proposals
     WHERE approved_at IS NOT NULL AND superseded_at IS NULL
     ORDER BY id DESC`
  ).all();
}

// Read-only: the backend work would run on right now.
function pickActiveBackend(db, config, now) {
  const preferred = preferredBackend(config);
  if (exhaustedUntil(db, preferred, now) == null) {
    // Spec 2026-12-02-unhealthy-backend-failover (human ruling: switch, and say so): a preferred backend that is down
    // hands work to the next usable one in backend_order; none usable ⇒ it stays, as before.
    if (failoverEnabled(config) && isDown(db, preferred, now)) {
      return failoverCandidate(db, config, preferred, now) ?? preferred;
    }
    return preferred;
  }
  for (const proposal of approvedProposals(db)) {
    if (exhaustedUntil(db, proposal.to_backend, now) == null) {
      return proposal.to_backend;
    }
  }
  // Nothing approved is available: claude-p.mjs fails a codex/omp call fast
  // as exhausted, and lets claude answer with its own retry-after.
  return preferred;
}

// The writer's pick, and whether this call is the probe of a down preferred backend (Revision 1 item 2): a streak at or
// past UNHEALTHY_AFTER that has gone PROBE_AFTER_MS without a failure lets one call through and restarts its clock now,
// whatever that call's outcome -- so at most one probe per window, and a probe that times out (timeouts never touch the
// streak) does not pin every later call to a hung backend.
export function resolveActiveBackendWithProbe(db, config, now = Date.now()) {
  const id = resolveActiveBackend(db, config, now);
  if (id !== preferredBackend(config) || !failoverEnabled(config)) return { id, probe: false };
  const streak = readStreak(db, id);
  if (streak == null || streak.failures < UNHEALTHY_AFTER) return { id, probe: false };
  db.prepare(`UPDATE config_kv SET set_at = ? WHERE key = ?`).run(now, failureKey(id));
  return { id, probe: true };
}

export function resolveActiveBackend(db, config, now = Date.now()) {
  const preferred = preferredBackend(config);
  const active = pickActiveBackend(db, config, now);
  if (active === preferred && exhaustedUntil(db, preferred, now) == null) {
    // The preferred backend is back: every proposal is moot, and an approved
    // one being dropped is a switch back, logged like any other.
    const approved = approvedProposals(db)[0];
    db.prepare(
      `UPDATE llm_switch_proposals SET superseded_at = ? WHERE superseded_at IS NULL`
    ).run(now);
    if (approved && approved.to_backend !== preferred) {
      writeAudit(db, 'llm_backend_switch', null, {
        from: approved.to_backend,
        to: preferred,
        reason: `${preferred} reset time passed`
      });
    }
  }
  return active;
}

// Tester #445: codex exited 1 at startup (a dangling ~/.codex/skills/.system symlink) on every call for days, and
// status read `exhausted=none proposal=none`: a failure that is not a quota limit was recorded nowhere. Each call
// that exits non-zero without a quota limit, or cannot be spawned, adds to that backend's streak in config_kv
// (timeouts do not: they are the machine's load, not the backend); from UNHEALTHY_AFTER in a row the backend is
// reported unhealthy. Nothing switches and no proposal opens -- another backend would not fix this machine. A call
// that answers clears the streak.
const UNHEALTHY_AFTER = 3;
const FAILURE_KEY_PREFIX = 'llm_backend.';
const FAILURE_KEY_SUFFIX = '.failures';
const failureKey = (backend) => `${FAILURE_KEY_PREFIX}${backend}${FAILURE_KEY_SUFFIX}`;
// Revision 1 item 1: one definition of "down" for every backend -- a non-quota streak of UNHEALTHY_AFTER or more whose
// latest failure (or probe) is younger than PROBE_AFTER_MS. An old streak no longer bars a backend forever.
const PROBE_AFTER_MS = 30 * 60_000;

function readStreak(db, backend) {
  const row = db.prepare(`SELECT value, set_at FROM config_kv WHERE key = ?`).get(failureKey(backend));
  if (row == null) return null;
  try {
    const value = JSON.parse(row.value);
    return { failures: Number(value?.failures ?? 0), since: Number(value?.since ?? row.set_at), last_error: value?.last_error ?? null, set_at: Number(row.set_at) };
  } catch {
    return null;
  }
}

function isDown(db, backend, now) {
  const streak = readStreak(db, backend);
  return streak != null && streak.failures >= UNHEALTHY_AFTER && now - streak.set_at < PROBE_AFTER_MS;
}

export function failoverEnabled(config) {
  return config?.llm?.failover_on_unhealthy !== false;
}

// The next backend after `from` in backend_order (wrapping, as nextAvailableBackend does) that is known, not exhausted
// and not down; null when none is.
function failoverCandidate(db, config, from, now) {
  const order = backendOrder(config);
  const start = order.indexOf(from);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step + order.length) % order.length];
    if (candidate !== from && BACKEND_IDS.includes(candidate) && exhaustedUntil(db, candidate, now) == null && !isDown(db, candidate, now)) {
      return candidate;
    }
  }
  return null;
}

export function hasFailureStreak(db, backend) {
  return db.prepare(`SELECT 1 FROM config_kv WHERE key = ?`).get(failureKey(backend)) != null;
}

export function recordBackendFailure(db, backend, { error = null, now = Date.now(), config = null } = {}) {
  let previous = null;
  try {
    previous = JSON.parse(db.prepare(`SELECT value FROM config_kv WHERE key = ?`).get(failureKey(backend))?.value ?? 'null');
  } catch {
    previous = null;
  }
  const streak = {
    failures: Number(previous?.failures ?? 0) + 1,
    since: Number(previous?.since ?? now),
    last_error: error == null ? null : String(error).replace(/\s+/g, ' ').trim().slice(0, 200)
  };
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(failureKey(backend), JSON.stringify(streak), now);
  // Revision 1 item 3: entering failover is the streak reaching UNHEALTHY_AFTER (one writer increments it there), on the
  // preferred backend, with a usable fallback. Retries waiting on the backend that could not start run now, on it.
  if (config != null && streak.failures === UNHEALTHY_AFTER && backend === preferredBackend(config) && failoverEnabled(config)) {
    const to = failoverCandidate(db, config, backend, now);
    if (to != null) {
      const rescheduled = Number(db.prepare(
        `UPDATE tasks SET scheduled_for = ?
         WHERE status = 'queued' AND scheduled_for > ? AND substr(error_excerpt, 1, ?) = ?`
      ).run(now, now, UNAVAILABLE_RETRY_MARK.length, UNAVAILABLE_RETRY_MARK).changes ?? 0);
      writeAudit(db, 'llm_backend_failover', null, { from: backend, to, failures: streak.failures, last_error: streak.last_error, rescheduled_tasks: rescheduled });
    }
  }
  return streak;
}

export function clearBackendFailures(db, backend, { config = null, now = Date.now() } = {}) {
  // Revision 1 item 3: leaving failover is the preferred backend's streak (at or past UNHEALTHY_AFTER) clearing because
  // a call answered; the audit names where work had gone.
  const streak = config != null && backend === preferredBackend(config) && failoverEnabled(config) ? readStreak(db, backend) : null;
  const from = streak != null && streak.failures >= UNHEALTHY_AFTER ? failoverCandidate(db, config, backend, now) : null;
  const deleted = Number(db.prepare(`DELETE FROM config_kv WHERE key = ?`).run(failureKey(backend)).changes ?? 0);
  if (deleted === 1 && from != null) {
    writeAudit(db, 'llm_backend_switch', null, { from, to: backend, reason: `${backend} answered again` });
  }
}

function unhealthyBackends(db) {
  return db.prepare(`SELECT key, value FROM config_kv WHERE key LIKE ? ORDER BY key`).all(`${FAILURE_KEY_PREFIX}%${FAILURE_KEY_SUFFIX}`)
    .map((row) => {
      try {
        return { backend: row.key.slice(FAILURE_KEY_PREFIX.length, -FAILURE_KEY_SUFFIX.length), ...JSON.parse(row.value) };
      } catch {
        return null;
      }
    })
    .filter((row) => row && Number(row.failures) >= UNHEALTHY_AFTER);
}

// Read-only: the failover in effect, derived from the streak (no state of its own), or null.
function describeFailover(db, config, now) {
  const preferred = preferredBackend(config);
  if (!failoverEnabled(config) || exhaustedUntil(db, preferred, now) != null || !isDown(db, preferred, now)) return null;
  const to = failoverCandidate(db, config, preferred, now);
  if (to == null) return null;
  const streak = readStreak(db, preferred);
  return { from: preferred, to, since: streak.since, failures: streak.failures, last_error: streak.last_error, retry_at: streak.set_at + PROBE_AFTER_MS };
}

// For status output; writes nothing.
export function describeBackendState(db, config, now = Date.now()) {
  const exhausted = db.prepare(
    `SELECT backend, exhausted_until, last_error
     FROM llm_backend_state
     WHERE exhausted_until > ?
     ORDER BY backend`
  ).all(now);
  return {
    preferred: preferredBackend(config),
    active: pickActiveBackend(db, config, now),
    order: backendOrder(config),
    exhausted,
    proposal: openProposal(db),
    unhealthy: unhealthyBackends(db),
    failover: describeFailover(db, config, now)
  };
}

// The error an exhausted active backend fails with, without being run. The
// task stays queued until the reset (at least a minute: no busy loop).
export function exhaustedError(backend, until, now = Date.now()) {
  const error = new Error(`llm backend ${backend} quota exhausted until ${new Date(until).toISOString()}`);
  error.exhaustion = { backend, resetAt: until };
  error.retryAfter = Math.max(MIN_RETRY_AFTER_MS, until - now);
  return error;
}

function nextAvailableBackend(db, config, backend, now) {
  const order = backendOrder(config);
  const start = order.indexOf(backend);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length];
    if (candidate !== backend && BACKEND_IDS.includes(candidate) && exhaustedUntil(db, candidate, now) == null) {
      return candidate;
    }
  }
  return null;
}

export function recordExhaustion(db, backend, { resetAt = null, error = null, config = {}, now = Date.now() } = {}) {
  const until = resetAt ?? now + DEFAULT_EXHAUSTION_MS;
  const lastError = error == null ? null : String(error).slice(0, 200);
  db.prepare(
    `INSERT INTO llm_backend_state (backend, exhausted_until, last_error, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(backend) DO UPDATE SET
       exhausted_until = excluded.exhausted_until,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`
  ).run(backend, until, lastError, now);

  let proposal = openProposal(db);
  // Revision 1 item 4: only the preferred backend's exhaustion asks the human (spec §5.5); an exhausted fallback is just
  // not a failover candidate, and a proposal from it could never take effect.
  if (!proposal && backend === preferredBackend(config)) {
    const target = nextAvailableBackend(db, config, backend, now);
    if (target) {
      const reason = `${backend} quota exhausted until ${new Date(until).toISOString()}`;
      const id = Number(db.prepare(
        `INSERT INTO llm_switch_proposals (from_backend, to_backend, reason, created_at)
         VALUES (?, ?, ?, ?)`
      ).run(backend, target, reason, now).lastInsertRowid);
      proposal = db.prepare(`SELECT id, from_backend, to_backend, reason, created_at, approved_at, superseded_at FROM llm_switch_proposals WHERE id = ?`).get(id);
    }
  }

  writeAudit(db, 'llm_backend_exhausted', null, {
    backend,
    exhausted_until: until,
    error: lastError,
    proposal_to: proposal?.to_backend ?? null
  });
  return { exhaustedUntil: until, proposal };
}

export function clearExhaustion(db, backend, now = Date.now()) {
  db.prepare(
    `UPDATE llm_backend_state SET exhausted_until = NULL, updated_at = ? WHERE backend = ?`
  ).run(now, backend);
}

// True when an approved switch would run the next call somewhere that is
// not exhausted, so a retry should come as soon as the failing backend asks.
export function hasUsableApproval(db, now = Date.now()) {
  return approvedProposals(db).some((proposal) => exhaustedUntil(db, proposal.to_backend, now) == null);
}

// How long an exhausted call's task waits. With an approved switch usable,
// the backend's own retry-after (the next call goes elsewhere); otherwise no
// sooner than the earlier of that retry-after and the recorded reset, and
// never under a minute -- nothing is gained by asking an exhausted backend
// again sooner. When the backend that ran out was itself a fallback and the next
// call would run on another one that works, that minute is all there is to wait
// (spec 2026-12-25-weekly-synthesis-quota-retry D3a); one that is down does not
// count, or the task would be spent on its ordinary failure.
export function exhaustedRetryDelay(db, until, retryAfter, now = Date.now(), config = null) {
  if (retryAfter != null && hasUsableApproval(db, now)) {
    return retryAfter;
  }
  const next = config == null ? null : pickActiveBackend(db, config, now);
  if (next != null && exhaustedUntil(db, next, now) == null && !isDown(db, next, now)) {
    return MIN_RETRY_AFTER_MS;
  }
  const untilWait = until == null ? Infinity : until - now;
  const wait = Math.min(untilWait, retryAfter ?? Infinity);
  return Number.isFinite(wait) && wait > MIN_RETRY_AFTER_MS ? wait : MIN_RETRY_AFTER_MS;
}

// Approving a proposal whose backend has already recovered would log a
// switch that never happens: it is dropped instead ({ stale: true }).
export function approveProposal(db, now = Date.now()) {
  const proposal = openProposal(db);
  if (!proposal) {
    return null;
  }
  if (exhaustedUntil(db, proposal.from_backend, now) == null) {
    db.prepare(`UPDATE llm_switch_proposals SET superseded_at = ? WHERE id = ?`).run(now, proposal.id);
    return { ...proposal, superseded_at: now, stale: true };
  }
  db.prepare(`UPDATE llm_switch_proposals SET approved_at = ? WHERE id = ?`).run(now, proposal.id);
  // Tasks already spaced to the reset time would otherwise sit out the wait
  // the human just approved a switch to avoid.
  const rescheduled = Number(db.prepare(
    `UPDATE tasks
     SET scheduled_for = ?
     WHERE status = 'queued' AND scheduled_for > ? AND substr(error_excerpt, 1, ?) = ?`
  ).run(now, now, EXHAUSTED_RETRY_MARK.length + proposal.from_backend.length + 1, `${EXHAUSTED_RETRY_MARK}${proposal.from_backend}:`).changes ?? 0);
  writeAudit(db, 'llm_backend_switch', null, {
    from: proposal.from_backend,
    to: proposal.to_backend,
    reason: proposal.reason,
    rescheduled_tasks: rescheduled
  });
  return { ...proposal, approved_at: now, rescheduled };
}

export function rejectProposal(db, now = Date.now()) {
  const proposal = openProposal(db);
  if (!proposal) {
    return null;
  }
  db.prepare(`UPDATE llm_switch_proposals SET superseded_at = ? WHERE id = ?`).run(now, proposal.id);
  writeAudit(db, 'llm_backend_switch_rejected', null, {
    from: proposal.from_backend,
    to: proposal.to_backend
  });
  return { ...proposal, superseded_at: now };
}

// The line that leads the context file (and session start's read
// instruction) while a proposal waits for the human; null when none does.
export function proposalNotice(db, config = loadConfig(), now = Date.now()) {
  const proposal = openProposal(db);
  if (!proposal) {
    // Spec 2026-12-02-unhealthy-backend-failover §2.3: a failover in effect is told to the user in every session.
    const failover = describeFailover(db, config, now);
    if (failover == null) return null;
    return `ccmem: background memory work moved from ${failover.from} to ${failover.to} at ${new Date(failover.since).toISOString()} because ${failover.from} kept failing (last: ${failover.last_error ?? 'unknown'}). Tell the user; it moves back once ${failover.from} answers again. If ${failover.from} was reinstalled, restarting the daemon or setting llm.commands.${failover.from} fixes its path.`;
  }
  const until = db.prepare(
    `SELECT exhausted_until FROM llm_backend_state WHERE backend = ?`
  ).get(proposal.from_backend)?.exhausted_until;
  const when = until == null ? 'unknown' : new Date(until).toISOString();
  // Addressed to the agent that reads it, which may have a shell: switching
  // to a backend that may cost money is the user's call, never the agent's.
  return `ccmem: ${proposal.from_backend} quota exhausted until ${when}. Tell the user; only the user may switch background work to ${proposal.to_backend}, by running \`ccmem admin llm approve\` themselves. Do not run it.`;
}
