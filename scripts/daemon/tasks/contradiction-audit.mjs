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
 * #698: the audit is a bounded backstop, not an all-pairs pass. Each owner (a memory written in the last `recent_days`)
 * is compared with every other memory of its scope and keeps its `k` nearest at or above the threshold, so the scan is
 * O(owners x N) and the candidate set O(owners x k). (The all-pairs pass it replaces found ~790k pairs over 20k
 * memories in prod, paid 700 calls (~4 h) a week and would have needed ~36 weeks to finish once.) Each embedding is
 * converted and its norm computed once; the loop yields every YIELD_EVERY_COMPARISONS. Pairs are unordered and unique,
 * oriented (smaller id, larger id), and returned by cosine descending, then (a, b) ascending.
 */
export async function neighbourPairs(memories, owners, threshold, k) {
  const vecs = memories.map((memory) => blobToVec(memory.embedding));
  const norms = vecs.map(squaredNorm);
  const byKey = new Map();
  let sinceYield = 0;

  for (let i = 0; i < memories.length; i += 1) {
    if (!owners.has(memories[i].id)) continue;
    // The k best so far, cosine descending; k is small, so an insertion into a short array beats a heap.
    const best = [];
    for (let j = 0; j < memories.length; j += 1) {
      if (j === i) continue;
      const sim = cosineWithNorms(vecs[i], norms[i], vecs[j], norms[j]);
      if (sim < threshold || (best.length === k && sim <= best[k - 1].sim)) continue;
      let at = best.length;
      while (at > 0 && best[at - 1].sim < sim) at -= 1;
      best.splice(at, 0, { j, sim });
      if (best.length > k) best.pop();
    }
    for (const { j, sim } of best) {
      const [a, b] = memories[i].id < memories[j].id ? [memories[i], memories[j]] : [memories[j], memories[i]];
      const key = pairKey(a.id, b.id);
      if (!byKey.has(key)) byKey.set(key, { a, b, cosine: sim });
    }
    sinceYield += memories.length - 1;
    if (sinceYield >= YIELD_EVERY_COMPARISONS) {
      sinceYield = 0;
      await new Promise(setImmediate);
    }
  }

  return [...byKey.values()].sort((x, y) => y.cosine - x.cosine || x.a.id - y.a.id || x.b.id - y.b.id);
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

// W48 (2026-11-29/30): one batch timed out and the whole task failed, so the resolver below never ran. A batch that
// fails is skipped and counted; the pass stops early only when going on would be wasted or wrong (see stopsPass,
// MAX_CONSECUTIVE_FAILURES).
const MAX_CONSECUTIVE_FAILURES = 3;
// {lease_key, calls}: the call budget is per lease (one week), shared by a retry, a re-claim or a manual run.
const PROGRESS_KEY = 'contradiction_audit_progress';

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

export async function runContradictionAudit(db, task, deps = {}) {
  const callLlm = deps.callLlm ?? callClaudeP;
  const startedAt = Date.now();
  const payload = JSON.parse(task?.payload ?? '{}');
  const scheduledFor = Number(task?.scheduled_for);
  const cfg = loadConfig().contradiction?.audit ?? {};
  const threshold = Number(cfg.cosine_threshold ?? 0.7);
  const maxPairsPerBatch = Number(cfg.max_pairs_per_batch ?? 30);
  const dedupWindowMs = Number(cfg.dedup_window_days ?? 30) * 86400000;
  const recentSince = startedAt - Number(cfg.recent_days ?? 7) * 86400000;
  const neighbours = Math.max(1, Math.trunc(Number(cfg.neighbours_per_memory ?? 3)));
  const maxCallsPerWeek = Math.max(0, Math.trunc(Number(cfg.max_llm_calls_per_week ?? 100)));
  const leaseKey = typeof payload.lease_key === 'string' && payload.lease_key
    ? payload.lease_key
    : contradictionAuditLeaseKey(new Date(Number.isFinite(scheduledFor) ? scheduledFor : startedAt));
  const totals = {
    owners: 0,
    pairs_scanned: 0,
    contradictions_found: 0,
    llm_calls: 0,
    failed_batches: 0,
    stopped: null,
    pairs_pending: 0
  };

  const progress = readProgress(db);
  let callsThisLease = progress.lease_key === leaseKey ? Number(progress.calls ?? 0) : 0;
  const save = () => writeProgress(db, { lease_key: leaseKey, calls: callsThisLease });

  let firstFailure = null;
  let abortError = null;
  let scanError = null;
  try {
    let consecutiveFailures = 0;
    // Read once per run, not once per candidate pair.
    const settled = personSettledPairs(db);
    const alerted = recentlyAlertedPairs(db, dedupWindowMs);
    const scopes = ['global', ...projectScopes(db).sort(compareScopes)];
    const candidates = [];

    for (const scope of scopes) {
      const memories = loadScopeMemories(db, scope);
      const owners = new Set(memories.filter((memory) => Number(memory.created_at) >= recentSince).map((memory) => memory.id));
      if (memories.length < 2 || owners.size === 0) {
        continue;
      }
      totals.owners += owners.size;
      const pairs = await neighbourPairs(memories, owners, threshold, neighbours);
      totals.pairs_scanned += pairs.length;
      for (const pair of pairs) {
        // Fact supersession R1.3: a pair a person has settled is never sent to the model again.
        if (alerted.has(pairKey(pair.a.id, pair.b.id)) || settled.has(pair.a.id, pair.b.id)) {
          continue;
        }
        candidates.push({ scope, pair });
      }
    }

    // The closest pairs across all scopes first, cut to what the remaining budget can send; then batches, which never
    // mix scopes (an alert row has one scope). A Map keeps the scopes in first-seen order and each scope's pairs in
    // cosine order.
    candidates.sort((x, y) => y.pair.cosine - x.pair.cosine || x.pair.a.id - y.pair.a.id || x.pair.b.id - y.pair.b.id);
    const selected = candidates.slice(0, Math.max(0, maxCallsPerWeek - callsThisLease) * maxPairsPerBatch);
    const byScope = new Map();
    for (const { scope, pair } of selected) {
      if (!byScope.has(scope)) byScope.set(scope, []);
      byScope.get(scope).push(pair);
    }
    const batches = [];
    for (const [scope, pairs] of byScope) {
      for (let i = 0; i < pairs.length; i += maxPairsPerBatch) batches.push({ scope, pairs: pairs.slice(i, i + maxPairsPerBatch) });
    }

    let processed = 0;
    for (const batch of batches) {
      if (callsThisLease >= maxCallsPerWeek) {
        totals.stopped = 'budget';
        break;
      }
      callsThisLease += 1;
      const { pairs } = batch;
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
          // Not sent: the budget is refunded, and the retry recomputes the same candidates.
          callsThisLease -= 1;
          abortError = error;
          totals.stopped = 'backend';
          break;
        }
        totals.failed_batches += 1;
        firstFailure ??= error;
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          abortError = error;
          totals.stopped = 'consecutive_failures';
        }
      }
      processed += pairs.length;
      save();
      if (abortError) {
        break;
      }
    }
    totals.pairs_pending = candidates.length - processed;
    if (!totals.stopped && totals.pairs_pending > 0) {
      totals.stopped = 'budget';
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
    owners: totals.owners,
    pairs_scanned: totals.pairs_scanned,
    contradictions_found: totals.contradictions_found,
    llm_calls: totals.llm_calls,
    failed_batches: totals.failed_batches,
    calls_this_week: callsThisLease,
    max_llm_calls_per_week: maxCallsPerWeek,
    stopped: totals.stopped,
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
