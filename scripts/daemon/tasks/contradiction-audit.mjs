import { callClaudeP } from '../claude-p.mjs';
import { contradictionAuditLeaseKey } from '../loop.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { personSettledPairs, resolveContradictions } from '../../lib/contradiction-resolve.mjs';
import { blobToVec, cosineWithNorms, squaredNorm } from '../../lib/embedding/cosine.mjs';
import {
  buildContradictionPrompt,
  CONTRADICTION_SCHEMA,
  parseContradictionAuditJson
} from '../../lib/llm-prompts/contradiction-audit.mjs';
import { markLeaseComplete } from '../../lib/task-runs.mjs';

function projectScopes(db) {
  return db.prepare(
    `SELECT DISTINCT project_key
     FROM memories
     WHERE scope = 'project'
       AND project_key IS NOT NULL
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).all().map((row) => row.project_key);
}


function loadScopeMemories(db, scope) {
  if (scope === 'global') {
    return db.prepare(
      `SELECT id, content, embedding, type, trust_score, created_at
       FROM memories
       WHERE embedding IS NOT NULL
         AND status = 'active'
         AND decay_status IN ('active', 'probation')
         AND scope = 'global'
       ORDER BY id ASC`
    ).all();
  }

  return db.prepare(
    `SELECT id, content, embedding, type, trust_score, created_at
     FROM memories
     WHERE embedding IS NOT NULL
       AND status = 'active'
       AND decay_status IN ('active', 'probation')
       AND project_key = ?
     ORDER BY id ASC`
  ).all(scope);
}

// The daemon is one process: a scan that never awaits starves every timer (LLM timeouts, the lock heartbeat) and every
// other task. ~20k comparisons of 1024-dim vectors is a few tens of ms between turns.
const YIELD_EVERY_COMPARISONS = 20000;

/**
 * Pairs at or above the threshold, ordered by (a.id, b.id) as `memories` is ordered by id. Each embedding is converted
 * and its norm computed once (2026-11-29 prod: copying both 4 KB blobs per pair over ~12.1M global pairs took 48-61
 * min), and the loop yields to the event loop every YIELD_EVERY_COMPARISONS. Cosines equal cosineSimilarity's.
 */
export async function candidatePairs(memories, threshold) {
  const vecs = memories.map((memory) => blobToVec(memory.embedding));
  const norms = vecs.map(squaredNorm);
  const pairs = [];
  let sinceYield = 0;

  for (let i = 0; i < memories.length; i += 1) {
    const leftVec = vecs[i];
    const leftNorm = norms[i];
    for (let j = i + 1; j < memories.length; j += 1) {
      const sim = cosineWithNorms(leftVec, leftNorm, vecs[j], norms[j]);
      if (sim >= threshold) {
        pairs.push({ a: memories[i], b: memories[j], cosine: sim });
      }
    }
    sinceYield += memories.length - i - 1;
    if (sinceYield >= YIELD_EVERY_COMPARISONS) {
      sinceYield = 0;
      await new Promise(setImmediate);
    }
  }

  return pairs;
}

const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

/** isFreshPair's negation for every pair at once: the unordered pairs alerted within the dedup window. */
function recentlyAlertedPairs(db, dedupWindowMs) {
  const keys = new Set();
  const rows = db.prepare('SELECT mem_id_a, mem_id_b FROM contradiction_alerts WHERE detected_at > ?')
    .all(Date.now() - dedupWindowMs);
  for (const row of rows) {
    keys.add(pairKey(Number(row.mem_id_a), Number(row.mem_id_b)));
  }
  return keys;
}

function isFreshPair(db, pair, dedupWindowMs) {
  const row = db.prepare(
    `SELECT 1
     FROM contradiction_alerts
     WHERE ((mem_id_a = ? AND mem_id_b = ?) OR (mem_id_a = ? AND mem_id_b = ?))
       AND detected_at > ?
     LIMIT 1`
  ).get(
    pair.a.id,
    pair.b.id,
    pair.b.id,
    pair.a.id,
    Date.now() - dedupWindowMs
  );

  return !row;
}

function applyVerdict(db, scope, batch, verdict, totals, dedupWindowMs) {
  const batchKeys = new Set(batch.flatMap((pair) => [`${pair.a.id}_${pair.b.id}`, `${pair.b.id}_${pair.a.id}`]));

  for (const item of verdict.contradictions ?? []) {
    const key = `${item.id_a}_${item.id_b}`;
    if (!batchKeys.has(key)) {
      continue;
    }

    const pair = batch.find((candidate) => (
      (candidate.a.id === item.id_a && candidate.b.id === item.id_b)
      || (candidate.a.id === item.id_b && candidate.b.id === item.id_a)
    ));
    if (!pair || !isFreshPair(db, pair, dedupWindowMs)) {
      continue;
    }

    const inserted = db.prepare(
      `INSERT INTO contradiction_alerts (
        mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      item.id_a,
      item.id_b,
      scope,
      pair.cosine,
      JSON.stringify({ llm_reason: item.reason, direction: item.direction }),
      Date.now()
    );

    writeAudit(db, 'contradiction_detected', item.id_a, {
      alert_id: Number(inserted.lastInsertRowid),
      mem_id_b: item.id_b,
      cosine: pair.cosine,
      llm_reason: item.reason,
      direction: item.direction
    });
    totals.contradictions_found += 1;
  }
}

// W48 (2026-11-29/30, ~209k candidate pairs): one batch timed out after 953 good ones and the whole task failed, so the
// resolver below never ran and each retry re-paid every batch from the start. A batch that fails is now skipped and
// counted; the pass stops early only when going on would be wasted or wrong (see stopsPass, MAX_CONSECUTIVE_FAILURES).
const MAX_CONSECUTIVE_FAILURES = 3;
const PROGRESS_KEY = 'contradiction_audit_progress';
// Pairs of failed batches kept for one more try (20 batches of 30); the rest are dropped and counted.
const MAX_RETRY_PAIRS = 600;
// Same window as recent_injections' retention (config recent_injections.retention_days, 14).
const HOT_WINDOW_MS = 14 * 86400000;

/** Not the batch's fault and not worth the next batch: the loop retries these itself (failover, quota, retry-after). */
function stopsPass(error) {
  return error?.backendUnavailable != null
    || error?.exhaustion != null
    || (Number.isFinite(Number(error?.retryAfter)) && Number(error.retryAfter) > 0);
}

/** 'global' first, then projects by key: a fixed order for the queue. */
function compareScopes(left, right) {
  if (left === right) return 0;
  if (left === 'global') return -1;
  if (right === 'global') return 1;
  return left < right ? -1 : 1;
}

function readProgress(db) {
  try {
    const row = db.prepare('SELECT value FROM config_kv WHERE key = ?').get(PROGRESS_KEY);
    const value = JSON.parse(row?.value ?? 'null');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function writeProgress(db, value) {
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(PROGRESS_KEY, JSON.stringify(value), Date.now());
}

/** Memories shown to an agent in the last 14 days: their pairs are audited first. */
function recentlyInjectedIds(db, now) {
  const ids = new Set();
  const rows = db.prepare('SELECT mem_ids FROM recent_injections WHERE created_at > ?').all(now - HOT_WINDOW_MS);
  for (const row of rows) {
    try {
      const list = JSON.parse(row.mem_ids);
      for (const id of Array.isArray(list) ? list : []) ids.add(Number(id));
    } catch {
      // a malformed row names no memory
    }
  }
  return ids;
}

/**
 * Per-memory high-water marks (spec 2026-12-02 contradiction-audit-order, Revision 1): sent[scope][id] = hwm means
 * every candidate pair (id, x) of that scope with x <= hwm was sent. A memory created later has a larger id than any
 * mark written before it existed, so its pairs are pending exactly once; a memory moved to another scope has no marks
 * there.
 */
function isMarkedSent(marks, entered, a, b) {
  return ((marks[a] ?? -1) >= b && !entered.has(b)) || ((marks[b] ?? -1) >= a && !entered.has(a));
}

/**
 * Revision 1, R1.6: a mark covers the partners that were in the scope when it was written. A memory that joins the scope
 * with an id below the last run's max (promote, alias, resurrect, repair) was never compared with them, so it is
 * "entered": other members' marks do not vouch for its pairs, it owns all of them, and it leaves `entered` once it has
 * finished as an owner. Updates `members`, `marks` and `entered` for this scope; returns the entered set.
 */
function trackMembers(progressState, scope, ids) {
  const marks = (progressState.sent[scope] ??= {});
  const previous = progressState.members[scope];
  const entered = new Set((progressState.entered[scope] ?? []).map(Number));
  const current = new Set(ids);
  if (Array.isArray(previous) && previous.length) {
    const before = new Set(previous.map(Number));
    const previousMax = Math.max(...before);
    for (const id of ids) {
      if (!before.has(id) && id <= previousMax) {
        entered.add(id);
        delete marks[id];
      }
    }
  }
  for (const id of [...entered]) {
    if (!current.has(id)) entered.delete(id);
  }
  // A mark of a memory that left the scope can only be wrong if it comes back, and then it is entered: pruned.
  for (const id of Object.keys(marks)) {
    if (!current.has(Number(id))) delete marks[id];
  }
  progressState.members[scope] = ids;
  return entered;
}

/** After a batch was sent: an owner whose last pending pair was in it is finished (mark = the scope's max id loaded
 * this run, i.e. every partner that existed); otherwise its mark is the last partner sent. */
function markBatch(sent, enteredOf, batch, lastIndexOf, maxIdOf) {
  const marks = (sent[batch.scope] ??= {});
  for (const entry of batch.entries) {
    const finished = lastIndexOf.get(`${entry.scope}|${entry.owner}`) === entry.index;
    const mark = finished ? maxIdOf.get(entry.scope) : entry.partner;
    marks[entry.owner] = Math.max(marks[entry.owner] ?? -1, mark);
    if (finished) enteredOf.get(entry.scope)?.delete(entry.owner);
  }
}

export async function runContradictionAudit(db, task, deps = {}) {
  const callLlm = deps.callLlm ?? callClaudeP;
  const startedAt = Date.now();
  const payload = JSON.parse(task?.payload ?? '{}');
  const scheduledFor = Number(task?.scheduled_for);
  const cfg = loadConfig().contradiction?.audit ?? {};
  const threshold = Number(cfg.cosine_threshold ?? 0.7);
  const maxPairsPerBatch = Number(cfg.max_pairs_per_batch ?? 30);
  const dedupWindowMs = Number(cfg.dedup_window_days ?? 30) * 86400000;
  const maxCallsPerWeek = Math.max(0, Math.trunc(Number(cfg.max_llm_calls_per_week ?? 700)));
  const leaseKey = typeof payload.lease_key === 'string' && payload.lease_key
    ? payload.lease_key
    : contradictionAuditLeaseKey(new Date(Number.isFinite(scheduledFor) ? scheduledFor : startedAt));
  const totals = {
    pairs_scanned: 0,
    contradictions_found: 0,
    llm_calls: 0,
    failed_batches: 0,
    stopped: null,
    cycle_complete: false,
    hot_ids: 0,
    hot_calls: 0,
    retry_dropped: 0,
    pairs_pending: 0
  };

  // The budget is per lease (one week): a retry, a lease re-claim or a manual run in the same week shares it. The
  // marks outlive the week, so the next run continues instead of re-paying the pairs already sent (spec 2026-12-02
  // contradiction-audit-order, Revision 1). Marks built with another threshold cover the wrong candidate set: dropped.
  const progress = readProgress(db);
  let callsThisLease = progress.lease_key === leaseKey ? Number(progress.calls ?? 0) : 0;
  const marksValid = progress.sent && typeof progress.sent === 'object' && Number(progress.threshold) === threshold;
  const state = {
    sent: marksValid ? progress.sent : {},
    members: marksValid && progress.members && typeof progress.members === 'object' ? progress.members : {},
    entered: marksValid && progress.entered && typeof progress.entered === 'object' ? progress.entered : {}
  };
  const { sent } = state;
  const enteredOf = new Map();
  let retry = marksValid && Array.isArray(progress.retry) ? progress.retry : [];
  const save = () => writeProgress(db, {
    lease_key: leaseKey,
    calls: callsThisLease,
    threshold,
    sent,
    members: state.members,
    entered: Object.fromEntries([...enteredOf].map(([scope, ids]) => [scope, [...ids]])),
    retry
  });

  let firstFailure = null;
  let abortError = null;
  let scanError = null;
  try {
    let consecutiveFailures = 0;
    // Read once per run, not once per candidate pair (~740k in prod).
    const settled = personSettledPairs(db);
    const alerted = recentlyAlertedPairs(db, dedupWindowMs);
    const hot = recentlyInjectedIds(db, startedAt);
    totals.hot_ids = hot.size;
    const scopes = ['global', ...projectScopes(db).sort(compareScopes)];
    const retryKeys = new Set(retry.map(([scope, a, b]) => `${scope}|${pairKey(Number(a), Number(b))}`));
    const retryQueue = [];
    const queue = [];
    const maxIdOf = new Map();

    for (const [scopeIndex, scope] of scopes.entries()) {
      const memories = loadScopeMemories(db, scope);
      if (memories.length < 2) {
        continue;
      }
      maxIdOf.set(scope, memories[memories.length - 1].id);
      const entered = trackMembers(state, scope, memories.map((memory) => memory.id));
      enteredOf.set(scope, entered);
      const marks = sent[scope];
      const pairs = await candidatePairs(memories, threshold);
      totals.pairs_scanned += pairs.length;
      for (const pair of pairs) {
        // Fact supersession R1.3: a pair a person has settled is never sent to the model again.
        if (alerted.has(pairKey(pair.a.id, pair.b.id)) || settled.has(pair.a.id, pair.b.id)) {
          continue;
        }
        if (retryKeys.has(`${scope}|${pairKey(pair.a.id, pair.b.id)}`)) {
          retryQueue.push({ scope, pair, retry: true });
          continue;
        }
        if (isMarkedSent(marks, entered, pair.a.id, pair.b.id)) {
          continue;
        }
        // The owner is the member whose turn sends the pair: an entered member (R1.6) if any; else the smaller hot id if
        // either is hot; else the smaller id.
        const owner = entered.has(pair.a.id) ? pair.a.id
          : entered.has(pair.b.id) ? pair.b.id
            : hot.has(pair.a.id) ? pair.a.id
              : hot.has(pair.b.id) ? pair.b.id
                : pair.a.id;
        const partner = owner === pair.a.id ? pair.b.id : pair.a.id;
        queue.push({ phase: hot.has(owner) ? 0 : 1, scopeIndex, scope, owner, partner, pair });
      }
    }
    // Hot owners first (all scopes), then the rest; within each: scope order, owner id, partner id.
    queue.sort((x, y) => x.phase - y.phase || x.scopeIndex - y.scopeIndex || x.owner - y.owner || x.partner - y.partner);
    const lastIndexOf = new Map();
    queue.forEach((entry, index) => {
      entry.index = index;
      lastIndexOf.set(`${entry.scope}|${entry.owner}`, index);
    });
    // An entered memory with nothing left to send is as good as finished.
    for (const [scope, entered] of enteredOf) {
      for (const id of [...entered]) {
        if (!lastIndexOf.has(`${scope}|${id}`)) entered.delete(id);
      }
    }
    // Retry entries still to process stay in `retry`; ones no longer pending (archived, alerted, settled) fall out.
    retry = retryQueue.map(({ scope, pair }) => [scope, pair.a.id, pair.b.id]);

    // Batches never mix scopes (an alert row has one scope) and are otherwise filled across owners.
    const batches = [];
    for (const list of [retryQueue, queue]) {
      let current = null;
      for (const entry of list) {
        if (!current || current.entries.length >= maxPairsPerBatch || current.scope !== entry.scope) {
          current = { scope: entry.scope, entries: [], retry: list === retryQueue };
          batches.push(current);
        }
        current.entries.push(entry);
      }
    }

    let processed = 0;
    for (const batch of batches) {
      if (callsThisLease >= maxCallsPerWeek) {
        totals.stopped = 'budget';
        break;
      }
      callsThisLease += 1;
      const pairs = batch.entries.map((entry) => entry.pair);
      let failed = false;
      try {
        const raw = await callLlm(buildContradictionPrompt(pairs), {
          taskType: 'contradiction_audit',
          jsonSchema: CONTRADICTION_SCHEMA,
          mockOutput: payload.llm_output
        });
        const verdict = parseContradictionAuditJson(raw);
        totals.llm_calls += 1;
        applyVerdict(db, batch.scope, pairs, verdict, totals, dedupWindowMs);
        consecutiveFailures = 0;
      } catch (error) {
        if (stopsPass(error)) {
          // Not sent: nothing is marked, so the retry starts with this batch.
          callsThisLease -= 1;
          abortError = error;
          totals.stopped = 'backend';
          break;
        }
        failed = true;
        totals.failed_batches += 1;
        firstFailure ??= error;
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          abortError = error;
          totals.stopped = 'consecutive_failures';
        }
      }
      if (batch.entries[0]?.phase === 0) {
        totals.hot_calls += 1;
      }
      processed += batch.entries.length;

      if (batch.retry) {
        const done = new Set(pairs.map((pair) => `${batch.scope}|${pairKey(pair.a.id, pair.b.id)}`));
        retry = retry.filter(([scope, a, b]) => !done.has(`${scope}|${pairKey(Number(a), Number(b))}`));
        if (failed) {
          // Failed twice: dropped (and counted), so one poison pair cannot be re-sent forever.
          totals.retry_dropped += pairs.length;
        }
      } else {
        markBatch(sent, enteredOf, batch, lastIndexOf, maxIdOf);
        if (failed) {
          // A sent batch is marked, so it would never come back on its own: it is retried once, next run (R1.b).
          for (const pair of pairs) {
            if (retry.length < MAX_RETRY_PAIRS) {
              retry.push([batch.scope, pair.a.id, pair.b.id]);
            } else {
              totals.retry_dropped += 1;
            }
          }
        }
      }
      save();
      if (abortError) {
        break;
      }
    }
    totals.pairs_pending = retryQueue.length + queue.length - processed;
    if (!totals.stopped) {
      totals.cycle_complete = true;
    }
    save();
  } catch (error) {
    scanError = error;
  }

  // R1.1: landing is code, separate from the model's classification, over every open alert that carries a direction.
  // It reads only stored alerts and re-checks every gate per pair, so it is as safe after a partial pass as after a full
  // one -- and it is the only way a week whose pass fails still lands anything.
  let resolveError = null;
  try {
    totals.auto_resolve = resolveContradictions(db, loadConfig());
  } catch (error) {
    resolveError = error;
  }

  const attempted = totals.llm_calls + totals.failed_batches;
  const error = scanError
    ?? abortError
    ?? resolveError
    ?? (firstFailure
      ? new Error(`contradiction audit: ${totals.failed_batches} of ${attempted} batches failed, alerts from the rest kept; first: ${String(firstFailure?.message ?? firstFailure)}`)
      : null);
  writeAudit(db, 'contradiction_audit_run', null, {
    pairs_scanned: totals.pairs_scanned,
    contradictions_found: totals.contradictions_found,
    llm_calls: totals.llm_calls,
    failed_batches: totals.failed_batches,
    calls_this_week: callsThisLease,
    max_llm_calls_per_week: maxCallsPerWeek,
    stopped: totals.stopped,
    cycle_complete: totals.cycle_complete,
    hot_ids: totals.hot_ids,
    hot_calls: totals.hot_calls,
    retry_dropped: totals.retry_dropped,
    pairs_pending: totals.pairs_pending,
    duration_ms: Date.now() - startedAt,
    auto_resolve: totals.auto_resolve,
    ...(error ? { error: String(error?.message ?? error).slice(0, 200) } : {})
  });
  if (error) {
    throw error;
  }
  markLeaseComplete(db, 'contradiction_audit', leaseKey);
  return totals;
}
