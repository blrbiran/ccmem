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

function chunk(items, size) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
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
const SCOPE_DONE = Number.MAX_SAFE_INTEGER;

/** Not the batch's fault and not worth the next batch: the loop retries these itself (failover, quota, retry-after). */
function stopsPass(error) {
  return error?.backendUnavailable != null
    || error?.exhaustion != null
    || (Number.isFinite(Number(error?.retryAfter)) && Number(error.retryAfter) > 0);
}

/** 'global' first, then projects by key: a fixed order, so a cursor names a place in it. */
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

/** Pairs come out of candidatePairs ordered by (a.id, b.id); the cursor is the last pair whose batch was sent. */
function isPastCursor(pair, cursor) {
  return pair.a.id > cursor.a || (pair.a.id === cursor.a && pair.b.id > cursor.b);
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
    cycle_complete: false
  };

  // The budget is per lease (one week): a retry, a lease re-claim or a manual run in the same week shares it. The
  // cursor outlives the week, so the next run continues the cycle instead of re-paying the batches already sent.
  const progress = readProgress(db);
  let cursor = progress.cursor ?? null;
  let callsThisLease = progress.lease_key === leaseKey ? Number(progress.calls ?? 0) : 0;
  const save = () => writeProgress(db, { lease_key: leaseKey, calls: callsThisLease, cursor });

  let firstFailure = null;
  let abortError = null;
  let scanError = null;
  try {
    let consecutiveFailures = 0;
    // Read once per run, not once per candidate pair (~740k in prod).
    const settled = personSettledPairs(db);
    const alerted = recentlyAlertedPairs(db, dedupWindowMs);
    const scopes = ['global', ...projectScopes(db).sort(compareScopes)];
    scan: for (const scope of scopes) {
      if (cursor && compareScopes(scope, cursor.scope) < 0) {
        continue;
      }
      const memories = loadScopeMemories(db, scope);
      if (memories.length < 2) {
        continue;
      }

      const pairs = await candidatePairs(memories, threshold);
      totals.pairs_scanned += pairs.length;
      const resumeAt = cursor && cursor.scope === scope ? cursor : null;
      // Fact supersession R1.3: a pair a person has settled is never sent to the model again.
      const freshPairs = pairs.filter((pair) => (!resumeAt || isPastCursor(pair, resumeAt))
        && !alerted.has(pairKey(pair.a.id, pair.b.id))
        && !settled.has(pair.a.id, pair.b.id));

      for (const batch of chunk(freshPairs, maxPairsPerBatch)) {
        if (callsThisLease >= maxCallsPerWeek) {
          totals.stopped = 'budget';
          break scan;
        }
        callsThisLease += 1;
        try {
          const raw = await callLlm(buildContradictionPrompt(batch), {
            taskType: 'contradiction_audit',
            jsonSchema: CONTRADICTION_SCHEMA,
            mockOutput: payload.llm_output
          });
          const verdict = parseContradictionAuditJson(raw);
          totals.llm_calls += 1;
          applyVerdict(db, scope, batch, verdict, totals, dedupWindowMs);
          consecutiveFailures = 0;
        } catch (error) {
          if (stopsPass(error)) {
            // Not sent: the cursor stays before this batch, so the retry starts with it.
            callsThisLease -= 1;
            abortError = error;
            totals.stopped = 'backend';
            break scan;
          }
          totals.failed_batches += 1;
          firstFailure ??= error;
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            abortError = error;
            totals.stopped = 'consecutive_failures';
          }
        }
        const last = batch[batch.length - 1];
        cursor = { scope, a: last.a.id, b: last.b.id };
        save();
        if (abortError) {
          break scan;
        }
      }
      if (!totals.stopped) {
        cursor = { scope, a: SCOPE_DONE, b: SCOPE_DONE };
        save();
      }
    }
    if (!totals.stopped) {
      // Every scope is done: the next run starts a new cycle from the first pair.
      cursor = null;
      totals.cycle_complete = true;
      save();
    }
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
