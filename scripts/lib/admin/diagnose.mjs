import { describeMigrationSchemas } from './feedback-schema.mjs';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { isLockRowAlive } from '../../daemon/lock.mjs';
import { probeFile } from '../../daemon/tasks/embed-latency-probe.mjs';
import { writeAudit } from '../audit.mjs';
import { loadConfig } from '../config.mjs';
import { collectConfigDeltas } from '../config-delta.mjs';
import { getDbPath, getSchemaVersion, ftsDiagnostics } from '../db.mjs';
import { getProvider } from '../embedding/provider.mjs';
import { currentEmbeddingSig } from '../embedding/signature.mjs';
import { codexHookTrust, getCodexHome } from '../install/codex.mjs';
import { readManifest } from '../install/manifest.mjs';
import { installedNodePaths } from '../install/node-path.mjs';
import { stableSectionFit } from '../context-file.mjs';
import { getOmpAgentDir } from '../install/omp.mjs';
import { getPiAgentDir } from '../install/pi.mjs';
import { getDataRoot } from '../paths.mjs';
import { daemonCostFile, decisionDataFile, decisionDataSizeBytes, metricsFile } from '../metrics.mjs';
import { fallbackProjectKey, resolveProjectKey } from '../project-key.mjs';
import { collectInjectionRows, countNeverInjected } from '../recent-injections.mjs';
import { getMode } from '../mode.mjs';
import { maybeRunTier15 } from '../tier15.mjs';
import { deriveTrust } from '../trust.mjs';
import { describeInstalledPlistHealth } from './daemon.mjs';
import { summarizeCandidates, summarizeLexical, summarizeShadowOr } from './retrievalReadouts.mjs';

const SESSION_LIMIT = 10;
const RECENT_INJECTION_LIMIT = 3;
const TUNING_WINDOW_DAYS = 30;

function readConfigKv(db, key) {
  return db.prepare(`SELECT value FROM config_kv WHERE key = ?`).get(key)?.value ?? null;
}

function resolveEmbeddingEnabled(cfg, db) {
  const kvEnabled = readConfigKv(db, 'embedding.enabled');
  if (kvEnabled != null) {
    return kvEnabled === 'true';
  }
  return cfg?.embedding?.enabled !== false;
}

function resolveEmbeddingProvider(cfg, db) {
  return readConfigKv(db, 'embedding.active_provider')
    ?? cfg?.embedding?.provider
    ?? 'transformers-local';
}

function getRetrievalCheckAudit(db) {
  const row = db.prepare(
    `SELECT ts, details
     FROM audit_log
     WHERE action = 'retrieval_check_run'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
  if (!row) {
    return null;
  }
  const details = parseDetails(row.details);
  return {
    ts: row.ts,
    total: Number(details.total ?? 0),
    recall_at_3: details.recall_at_3 == null ? null : Number(details.recall_at_3),
    run_at: details.run_at == null ? null : Number(details.run_at)
  };
}

function getRetrievalDiagnostics(db, cfg = loadConfig(), { days = 14 } = {}) {
  const metrics = getMetricsDiagnostics(db, { days, cfg });
  const circuitOpenUntil = Number(readConfigKv(db, 'embedding.circuit_open_until') ?? NaN);
  const sig = currentEmbeddingSig(getProvider(cfg), cfg);
  // Must match vec_backfill's candidate population (status/decay_status)
  // verbatim — otherwise this counts rows vec_backfill will never touch, and
  // "will be re-embedded by vec_backfill" (cli.mjs) is false for some of them.
  const staleVectors = Number(db.prepare(
    `SELECT COUNT(*) n FROM memories
     WHERE embedding IS NOT NULL AND (embedding_sig IS NULL OR embedding_sig <> ?)
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).get(sig)?.n ?? 0);
  // #583 / #584: what the fused score actually did, so neither the "40% lexical
  // weight" nor the candidate-set denominator has to be inferred from raw rows.
  const injectionRows = collectInjectionRows(db, days);
  const lexicalSummary = summarizeLexical(injectionRows);
  const candidateRows = readMetricsLines(days).filter((row) => row.hook === 'prompt_submit');
  const candidateSummary = summarizeCandidates(candidateRows);
  const weight = Number(cfg.retrieval?.weights?.fts ?? 0.4);
  return {
    embedding_enabled: resolveEmbeddingEnabled(cfg, db),
    embedding_provider: resolveEmbeddingProvider(cfg, db),
    circuit: Number.isFinite(circuitOpenUntil) && circuitOpenUntil > Date.now() ? 'OPEN' : 'CLOSED',
    circuit_open_until: Number.isFinite(circuitOpenUntil) ? circuitOpenUntil : null,
    stale_vectors: staleVectors,
    // A zero is a finding here, not an omission: with no scored row the counts
    // stay 0 and lexicalLine says the weight cannot be measured.
    lexical: { ...lexicalSummary, weight, fts_mode: cfg.retrieval?.fts?.mode ?? 'and' },
    candidate_ratio: candidateSummary,
    // #583: what OR mode would have changed, measured alongside the live "and" retrieval.
    shadow_or: summarizeShadowOr(candidateRows),
    metrics
  };
}

function setCircuitState(db, verb) {
  const now = Date.now();
  if (verb === 'status') {
    const openUntil = Number(readConfigKv(db, 'embedding.circuit_open_until') ?? NaN);
    return {
      status: Number.isFinite(openUntil) && openUntil > now ? 'OPEN' : 'CLOSED',
      open_until: Number.isFinite(openUntil) ? openUntil : null
    };
  }

  if (verb === 'open') {
    const until = now + 300000;
    db.prepare(
      `INSERT INTO config_kv (key, value, set_at)
       VALUES ('embedding.circuit_open_until', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
    ).run(String(until), now);
    return { status: 'OPEN', open_until: until };
  }

  if (verb === 'close') {
    db.prepare(`DELETE FROM config_kv WHERE key IN ('embedding.circuit_open_until', 'embedding.consecutive_failures', 'embedding.last_probe_at')`).run();
    return { status: 'CLOSED', open_until: null };
  }

  throw new Error(`unsupported embedding circuit verb: ${verb}`);
}

function firstValue(row) {
  if (!row) {
    return null;
  }

  const key = Object.keys(row)[0];
  return key ? row[key] : null;
}

function parseMemIds(memIds) {
  try {
    const parsed = JSON.parse(memIds ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseDetails(details) {
  try {
    return JSON.parse(details ?? '{}');
  } catch {
    return {};
  }
}

function round(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return 0;
  }

  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function average(values) {
  const filtered = values.map((value) => Number(value)).filter(Number.isFinite);
  if (!filtered.length) {
    return null;
  }

  return filtered.reduce((sum, value) => sum + value, 0) / filtered.length;
}

function percentile(values, ratio) {
  const filtered = values.map((value) => Number(value)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!filtered.length) {
    return null;
  }

  const index = Math.min(filtered.length - 1, Math.max(0, Math.floor(filtered.length * ratio)));
  return filtered[index];
}

function sumJsonField(rows, key) {
  return rows.reduce((sum, row) => sum + Number(parseDetails(row.details)?.[key] ?? 0), 0);
}

function clampMetricsDays(days) {
  const n = Number(days ?? 14);
  if (!Number.isFinite(n)) {
    return 14;
  }

  return Math.max(1, Math.min(90, Math.trunc(n)));
}

function windowStartMs(days) {
  return Date.now() - (days * 86400000);
}

function countRollupDays(db) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM metrics_daily_rollup`).get()?.n ?? 0);
}

function formatKeepRationale(label, have, need) {
  return `insufficient ${label} (have ${have}, need >=${need})`;
}

function loadSessionDiagnostics(db) {
  const sessions = db.prepare(
    `SELECT session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at
     FROM session_context
     ORDER BY updated_at DESC, session_id ASC
     LIMIT ?`
  ).all(SESSION_LIMIT);

  return sessions.map((session) => ({
    session_id: session.session_id,
    project_key: session.project_key,
    tool_calls: session.tool_calls,
    message_count: session.message_count,
    duration_ms: session.duration_ms,
    last_seq: session.last_seq,
    updated_at: session.updated_at,
    recent_injections: db
      .prepare(
        `SELECT prompt_idx, inject_source, mem_ids, created_at
         FROM recent_injections
         WHERE session_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(session.session_id, RECENT_INJECTION_LIMIT)
      .map((row) => ({
        prompt_idx: row.prompt_idx,
        inject_source: row.inject_source,
        mem_ids: parseMemIds(row.mem_ids),
        created_at: row.created_at
      }))
  }));
}

function getContextHistoryDiagnostics(db, { days = 7, sessionId = null, hash = null } = {}) {
  if (hash) {
    const snapshot = db.prepare(
      `SELECT content_hash, content, first_seen_at, hit_count
       FROM context_snapshots
       WHERE content_hash = ?`
    ).get(String(hash));
    return {
      mode: 'hash',
      hash: String(hash),
      snapshot: snapshot
        ? {
            content_hash: snapshot.content_hash,
            content: snapshot.content,
            first_seen_at: snapshot.first_seen_at,
            hit_count: Number(snapshot.hit_count ?? 0)
          }
        : null
    };
  }

  if (sessionId) {
    const writes = db.prepare(
      `SELECT prompt_idx, content_hash, bytes, written, written_at
       FROM context_write_log
       WHERE session_id = ?
       ORDER BY prompt_idx ASC, id ASC`
    ).all(String(sessionId)).map((row) => ({
      prompt_idx: Number(row.prompt_idx ?? 0),
      content_hash: row.content_hash,
      bytes: Number(row.bytes ?? 0),
      written: Number(row.written ?? 0) === 1,
      written_at: row.written_at
    }));

    return {
      mode: 'session',
      session_id: String(sessionId),
      total: writes.length,
      writes
    };
  }

  const cutoff = windowStartMs(days);
  const totals = db.prepare(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN written = 1 THEN 1 ELSE 0 END) AS actual_writes,
       SUM(CASE WHEN written = 0 THEN 1 ELSE 0 END) AS hash_gate_skips
     FROM context_write_log
     WHERE written_at >= ?`
  ).get(cutoff);
  const topHashes = db.prepare(
    `SELECT content_hash,
            COUNT(*) AS n,
            SUM(CASE WHEN written = 1 THEN 1 ELSE 0 END) AS writes,
            SUM(CASE WHEN written = 0 THEN 1 ELSE 0 END) AS skips,
            MAX(bytes) AS bytes,
            MIN(written_at) AS first_at,
            MAX(written_at) AS last_at
     FROM context_write_log
     WHERE written_at >= ?
       AND content_hash != 'empty'
     GROUP BY content_hash
     ORDER BY n DESC, last_at DESC
     LIMIT 10`
  ).all(cutoff).map((row) => ({
    content_hash: row.content_hash,
    count: Number(row.n ?? 0),
    writes: Number(row.writes ?? 0),
    skips: Number(row.skips ?? 0),
    bytes: Number(row.bytes ?? 0),
    first_at: row.first_at,
    last_at: row.last_at
  }));

  const total = Number(totals?.total ?? 0);
  const actualWrites = Number(totals?.actual_writes ?? 0);
  const hashGateSkips = Number(totals?.hash_gate_skips ?? 0);
  return {
    mode: 'summary',
    days,
    total,
    actual_writes: actualWrites,
    hash_gate_skips: hashGateSkips,
    gate_efficiency: total > 0 ? (hashGateSkips / total) : 0,
    top_hashes: topHashes
  };
}

function loadSecurityDiagnostics(db) {
  const lastRun = db.prepare(
    `SELECT ts, details
     FROM audit_log
     WHERE action = 'security_audit_run'
     ORDER BY ts DESC, id DESC
     LIMIT 1`
  ).get();
  const details = parseDetails(lastRun?.details);
  const byReasonRows = db.prepare(
    `SELECT json_extract(a.details, '$.reason') AS reason, COUNT(*) AS n
     FROM audit_log a
     JOIN audit_log_targets t ON t.audit_id = a.id
     JOIN memories m ON m.id = t.mem_id
     WHERE a.action = 'security_quarantine_in'
       AND m.decay_status = 'quarantine'
     GROUP BY reason
     ORDER BY n DESC, reason ASC`
  ).all();
  const oldest = db.prepare(
    `SELECT id, quarantined_at
     FROM memories
     WHERE decay_status = 'quarantine' AND quarantined_at IS NOT NULL
     ORDER BY quarantined_at ASC, id ASC
     LIMIT 1`
  ).get();
  const alertCounts = db.prepare(
    `SELECT
       SUM(CASE WHEN acknowledged_at IS NULL THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN acknowledged_at IS NOT NULL THEN 1 ELSE 0 END) AS acknowledged
     FROM cross_scope_alerts`
  ).get();
  const quarantineCount = db.prepare(
    `SELECT COUNT(*) AS n FROM memories WHERE decay_status = 'quarantine'`
  ).get();

  return {
    last_run_at: lastRun?.ts ?? null,
    pattern_version: details.pattern_version ?? null,
    last_run: lastRun
      ? {
          candidates_scanned: Number(details.candidates_scanned ?? 0),
          quarantined: Number(details.quarantined ?? 0),
          alerts_emitted: Number(details.alerts_emitted ?? 0),
          llm_calls: Number(details.llm_calls ?? 0),
          duration_ms: Number(details.duration_ms ?? 0),
          pool_b: Number(details.pool_b ?? 0)
        }
      : null,
    quarantine_pool: {
      total: Number(quarantineCount?.n ?? 0),
      by_reason: byReasonRows.map((row) => ({
        reason: row.reason ?? 'unknown',
        count: Number(row.n ?? 0)
      })),
      oldest: oldest
        ? {
            id: oldest.id,
            quarantined_at: oldest.quarantined_at,
            age_days: Math.floor((Date.now() - oldest.quarantined_at) / 86400000)
          }
        : null
    },
    alerts: {
      pending: Number(alertCounts?.pending ?? 0),
      acknowledged: Number(alertCounts?.acknowledged ?? 0)
    }
  };
}

function loadRestartHistory(db, limit = 10) {
  return db.prepare(
    `SELECT ts, details
     FROM audit_log
     WHERE action = 'daemon_self_restart'
     ORDER BY ts DESC, id DESC
     LIMIT ?`
  ).all(limit).map((row) => {
    const details = parseDetails(row.details);
    return {
      ts: row.ts,
      from_version: Number(details.from_version ?? 0),
      to_version: Number(details.to_version ?? 0),
      daemon_pid: details.daemon_pid ?? null,
      daemon_uptime_sec: details.daemon_uptime_sec ?? null,
      in_flight_task_id: details.in_flight_task_id ?? null,
      in_flight_task_type: details.in_flight_task_type ?? null,
      waited_ms: Number(details.waited_ms ?? 0)
    };
  });
}

function buildKeepSuggestion(key, current, rationale, impact = 'healthy default') {
  return {
    key,
    current,
    suggest: current,
    action: 'keep',
    rationale,
    impact
  };
}

function buildSuggestion(key, current, suggest, rationale, impact) {
  return {
    key,
    current,
    suggest,
    action: suggest > current ? 'increase' : suggest < current ? 'decrease' : 'keep',
    rationale,
    impact
  };
}

function computePoolBSuggestion(db, cfg, startMs) {
  const current = Number(cfg.security.audit.pool_b.clusterMinSize ?? 3);
  const auditRuns = db.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'security_audit_run' AND ts >= ?`
  ).all(startMs);
  const poolBCandidates = sumJsonField(auditRuns, 'pool_b');
  const quarantined = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM audit_log
     WHERE action = 'security_quarantine_in'
       AND ts >= ?
       AND json_extract(details, '$.reason') = 'security_audit_llm'
       AND json_extract(details, '$.pool') = 'B'`
  ).get(startMs)?.n ?? 0);

  if (poolBCandidates < 10) {
    return buildKeepSuggestion(
      'security.audit.pool_b.clusterMinSize',
      current,
      formatKeepRationale('pool_b candidates', poolBCandidates, 10)
    );
  }

  const ratio = quarantined / poolBCandidates;
  const lowThreshold = 1 - Number(cfg.tuning_suggest.pool_b_zero_quarantine_ratio ?? 0.7);
  const highThreshold = Number(cfg.tuning_suggest.pool_b_zero_quarantine_ratio ?? 0.7);

  if (ratio < lowThreshold) {
    return buildSuggestion(
      'security.audit.pool_b.clusterMinSize',
      current,
      current + 2,
      `pool_b quarantine ratio ${round(ratio, 2)} from ${quarantined}/${poolBCandidates} candidates`,
      'expect fewer low-yield security audit reviews'
    );
  }

  if (ratio > highThreshold) {
    return buildSuggestion(
      'security.audit.pool_b.clusterMinSize',
      current,
      Math.max(1, current - 1),
      `pool_b quarantine ratio ${round(ratio, 2)} from ${quarantined}/${poolBCandidates} candidates`,
      'expect more aggressive clustering of suspicious auto memories'
    );
  }

  return buildKeepSuggestion(
    'security.audit.pool_b.clusterMinSize',
    current,
    `pool_b quarantine ratio ${round(ratio, 2)} stayed in the healthy middle band`
  );
}

function computeDedupSuggestion(db, cfg, startMs) {
  const current = Number(cfg.security.cross_scope.dedup_window_days ?? 30);
  const rows = db.prepare(
    `SELECT detected_at, acknowledged_at
     FROM cross_scope_alerts
     WHERE acknowledged_at IS NOT NULL
       AND acknowledged_at >= ?`
  ).all(startMs);

  if (rows.length < 5) {
    return buildKeepSuggestion(
      'security.cross_scope.dedup_window_days',
      current,
      formatKeepRationale('acknowledged alerts', rows.length, 5)
    );
  }

  const p90Days = percentile(rows.map((row) => (row.acknowledged_at - row.detected_at) / 86400000), 0.9);
  const threshold = current * Number(cfg.tuning_suggest.dedup_window_p90_ratio ?? 0.5);

  if (Number(p90Days ?? current) < threshold) {
    return buildSuggestion(
      'security.cross_scope.dedup_window_days',
      current,
      Math.max(1, Math.round(current / 2)),
      `acknowledged-alert p90 is ${round(p90Days, 1)}d vs current ${current}d window`,
      'same alerts surface faster after similar drift'
    );
  }

  return buildKeepSuggestion(
    'security.cross_scope.dedup_window_days',
    current,
    `acknowledged-alert p90 is ${round(p90Days, 1)}d within the current ${current}d window`
  );
}

function computeSunsetSuggestion(db, cfg, startMs) {
  const current = Number(cfg.security.quarantine.sunset_days ?? 30);
  const resurrectKeeps = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM audit_log
     WHERE action = 'security_quarantine_resurrect'
       AND ts >= ?
       AND json_extract(details, '$.user_action') = 'keep'`
  ).get(startMs)?.n ?? 0);
  const sunsetRows = db.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'security_quarantine_sunset' AND ts >= ?`
  ).all(startMs);
  const sunsetDurations = sunsetRows
    .map((row) => Number(parseDetails(row.details).duration_days))
    .filter(Number.isFinite);
  const sample = resurrectKeeps + sunsetDurations.length;

  if (sample < 5) {
    return buildKeepSuggestion(
      'security.quarantine.sunset_days',
      current,
      formatKeepRationale('resolved quarantines', sample, 5)
    );
  }

  const resurrectRate = resurrectKeeps / sample;
  const avgSunset = average(sunsetDurations) ?? current;

  if (resurrectRate > Number(cfg.tuning_suggest.sunset_resurrect_high_rate ?? 0.5)) {
    return buildSuggestion(
      'security.quarantine.sunset_days',
      current,
      current + 5,
      `quarantine resurrect rate ${round(resurrectRate, 2)} from ${resurrectKeeps}/${sample} resolved items`,
      'keep quarantined memories available for review longer'
    );
  }

  if (avgSunset < current / 2) {
    return buildSuggestion(
      'security.quarantine.sunset_days',
      current,
      Math.max(1, current - 5),
      `average quarantine lifetime ${round(avgSunset, 1)}d is well below current ${current}d`,
      'archive stale quarantines sooner'
    );
  }

  return buildKeepSuggestion(
    'security.quarantine.sunset_days',
    current,
    `quarantine lifetime ${round(avgSunset, 1)}d and resurrect rate ${round(resurrectRate, 2)} look balanced`
  );
}

function computeRevalidationThresholdSuggestion(db, cfg, startMs) {
  const current = Number(cfg.security.revalidation.flag_trust_threshold ?? 0.6);
  const rows = db.prepare(
    `SELECT json_extract(details, '$.user_action') AS user_action
     FROM audit_log
     WHERE action = 'revalidation_resurrect' AND ts >= ?`
  ).all(startMs);
  const keep = rows.filter((row) => row.user_action === 'keep').length;
  const disagree = rows.filter((row) => row.user_action === 'forget' || row.user_action === 'quarantine').length;
  const sample = keep + disagree;

  if (sample < 5) {
    return buildKeepSuggestion(
      'security.revalidation.flag_trust_threshold',
      current,
      formatKeepRationale('revalidation decisions', sample, 5)
    );
  }

  if (keep >= 1) {
    const ratio = disagree / keep;
    if (ratio > 2) {
      return buildSuggestion(
        'security.revalidation.flag_trust_threshold',
        current,
        Math.max(0.1, round(current - 0.1, 1)),
        `${disagree} flag→forget/quarantine vs ${keep} flag→keep (ratio ${round(ratio, 1)})`,
        'more high-trust hits auto-quarantine; fewer manual reviews'
      );
    }

    if (ratio < 0.5) {
      return buildSuggestion(
        'security.revalidation.flag_trust_threshold',
        current,
        Math.min(0.9, round(current + 0.1, 1)),
        `${disagree} flag→forget/quarantine vs ${keep} flag→keep (ratio ${round(ratio, 1)})`,
        'keep more high-trust hits in the manual-review bucket'
      );
    }

    return buildKeepSuggestion(
      'security.revalidation.flag_trust_threshold',
      current,
      `${disagree} flag→forget/quarantine vs ${keep} flag→keep stayed balanced`
    );
  }

  const smoothed = (disagree - keep) / (disagree + keep + 1);
  if (smoothed > 0.6) {
    return buildSuggestion(
      'security.revalidation.flag_trust_threshold',
      current,
      Math.max(0.1, round(current - 0.1, 1)),
      `all ${disagree} recent revalidation decisions disagreed with keep (smoothed ${round(smoothed, 2)})`,
      'move more flagged memories straight into quarantine'
    );
  }

  return buildKeepSuggestion(
    'security.revalidation.flag_trust_threshold',
    current,
    `smoothed disagreement ${round(smoothed, 2)} is not strong enough to move the threshold`
  );
}

function computeEmbeddingWeightSuggestion(db, cfg, startMs) {
  const current = Number(cfg.retrieval?.weights?.semantic ?? 0.4);
  const metricsPath = metricsFile();
  let lines = [];

  try {
    lines = readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    lines = [];
  }

  const relevant = lines.filter((row) => (
    row.hook === 'prompt_submit'
    && typeof row.ts === 'number'
    && row.ts >= startMs
    && typeof row.cosine_contribution === 'number'
  ));

  if (relevant.length < 50) {
    return buildKeepSuggestion(
      'retrieval.weights.semantic',
      current,
      formatKeepRationale('prompt_submit cosine samples', relevant.length, 50)
    );
  }

  const avg = relevant.reduce((sum, row) => sum + row.cosine_contribution, 0) / relevant.length;
  if (avg < 0.15) {
    return buildSuggestion(
      'retrieval.weights.semantic',
      current,
      Math.min(0.7, round(current + 0.1, 1)),
      `cosine avg contribution ${round(avg * 100, 0)}% across ${relevant.length} prompt_submit samples`,
      'increase semantic retrieval influence'
    );
  }

  if (avg > 0.6) {
    return buildSuggestion(
      'retrieval.weights.semantic',
      current,
      Math.max(0.2, round(current - 0.1, 1)),
      `cosine avg contribution ${round(avg * 100, 0)}% across ${relevant.length} prompt_submit samples`,
      'reduce semantic dominance in fused retrieval scoring'
    );
  }

  return buildKeepSuggestion(
    'retrieval.weights.semantic',
    current,
    `cosine avg contribution ${round(avg * 100, 0)}% stayed balanced`
  );
}

export function computeTuningSuggestions(db, cfg = loadConfig()) {
  const startMs = windowStartMs(TUNING_WINDOW_DAYS);

  return [
    computePoolBSuggestion(db, cfg, startMs),
    computeDedupSuggestion(db, cfg, startMs),
    computeSunsetSuggestion(db, cfg, startMs),
    computeRevalidationThresholdSuggestion(db, cfg, startMs),
    computeEmbeddingWeightSuggestion(db, cfg, startMs),
    // #568: `time-bound` with no date is a label nothing consumes; name the count so the field stops silently misleading.
    computeInertTimeBoundSuggestion(db, cfg),
    // #570: trust is derived; a live row that differs from deriveTrust means a new writer appeared.
    computeTrustDriftSuggestion(db, cfg)
  ].filter(Boolean);
}

/**
 * #570: live rows whose stored trust differs from deriveTrust (0 after any maintenance run; non-zero means something
 * writes trust again), and live rows below 0.3 (no derived value is below 0.3 under the default sources).
 */
function computeTrustDriftSuggestion(db, cfg) {
  const rows = db.prepare(
    `SELECT source, tags, trust_score FROM memories
     WHERE status = 'active' AND decay_status IN ('active', 'probation')`
  ).all();
  const drift = rows.filter((row) => Math.abs(Number(row.trust_score) - deriveTrust(row, cfg)) > 1e-9).length;
  const below = rows.filter((row) => Number(row.trust_score) < 0.3).length;
  return buildSuggestion(
    'trust.derived_drift', drift, 0,
    `${drift} live memory(ies) differ from derived trust; ${below} live memory(ies) below 0.3`,
    'daily maintenance re-derives trust; non-zero after a run means a writer outside trust.mjs changed it'
  );
}

/**
 * #568: a time-bound row that daily maintenance would date (the dating pass's backfill predicate exactly, no status
 * term). Non-zero after a maintenance run means maintenance is not running. Suppressed when the default date is
 * switched off (TTL 0): then undated time-bound rows are the configured state, not a fault. Information only
 * (`action: 'keep'`); the first 20 ids ride in `rationale`.
 */
function computeInertTimeBoundSuggestion(db, cfg) {
  const ttlDays = Number(cfg.expiry?.time_bound_default_days ?? 30);
  if (!(Number.isFinite(ttlDays) && ttlDays > 0)) {
    return null;
  }
  const ids = db.prepare(
    `SELECT id FROM memories
     WHERE temporal_type = 'time-bound' AND expires_at IS NULL AND expire_reason IS NULL AND pinned = 0
     ORDER BY id`
  ).all().map((row) => row.id);
  const shown = ids.slice(0, 20).join(', ');
  return buildSuggestion(
    'temporal.time_bound_without_expiry', 0, 0,
    ids.length === 0
      ? 'every time-bound memory carries a date or is kept'
      : `${ids.length} time-bound memory(ies) have no date yet: ${shown}${ids.length > 20 ? ` … and ${ids.length - 20} more` : ''}`,
    'daily maintenance dates these; non-zero after a run means maintenance is not running (`ccmem admin daemon status`)'
  );
}

/**
 * quality_gate_reject counts by reason over the tuning window.
 *
 * The intake gate's regexes are deliberately blunt — negative_assertion has no
 * length or context qualifier at all — so they WILL reject some legitimate
 * constraint memories ("the streaming field is not available in v2 of the API"
 * is a fact, not a refusal). That trade-off is only defensible if the
 * false-positive rate is actually looked at, and a rate nobody reads is not
 * measured. summarize-pending.mjs already writes one audit row per rejection
 * carrying the reason and an 80-char excerpt; this surfaces the aggregate where
 * a human tuning ccmem will see it.
 */
function getQualityGateRejects(db, startMs) {
  const rows = db.prepare(
    `SELECT json_extract(details, '$.reason') AS reason, COUNT(*) AS n
     FROM audit_log
     WHERE action = 'quality_gate_reject'
       AND ts >= ?
     GROUP BY reason
     ORDER BY n DESC, reason ASC`
  ).all(startMs);

  return {
    window_days: TUNING_WINDOW_DAYS,
    total: rows.reduce((sum, row) => sum + Number(row.n ?? 0), 0),
    by_reason: rows.map((row) => ({ reason: row.reason ?? 'unknown', count: Number(row.n ?? 0) }))
  };
}

export function getTuningDiagnostics(db, cfg = loadConfig()) {
  const minDays = Number(cfg.metrics_rollup?.min_days_for_tuning ?? 7);
  const daysAvailable = countRollupDays(db);
  // Reported regardless of whether there is enough rollup data to suggest
  // thresholds: the rejection rate is an intake observation, not a tuning
  // computation, and it is most worth seeing on a young store.
  const qualityGateRejects = getQualityGateRejects(db, windowStartMs(TUNING_WINDOW_DAYS));

  if (daysAvailable < minDays) {
    return {
      insufficient: true,
      days_available: daysAvailable,
      min_days: minDays,
      suggestions: [],
      suggestion_count: 0,
      quality_gate_rejects: qualityGateRejects,
      audit_id: null
    };
  }

  const suggestions = computeTuningSuggestions(db, cfg);
  return {
    insufficient: false,
    days_available: daysAvailable,
    min_days: minDays,
    suggestions,
    suggestion_count: suggestions.filter((item) => item.action !== 'keep').length,
    quality_gate_rejects: qualityGateRejects,
    audit_id: null
  };
}

function dayKeyToStartMs(dayKey) {
  return Date.parse(`${dayKey}T00:00:00Z`);
}

function averageField(rows, key) {
  return average(rows.map((row) => row[key]));
}

function getSynthesisDiagnostics(db, { days = 30 } = {}) {
  const clampedDays = Math.max(1, Math.min(90, Math.trunc(Number(days) || 30)));
  const since = Date.now() - (clampedDays * 86400000);
  const cleanStats = db.prepare(
    `SELECT COUNT(*) AS runs,
            COALESCE(AVG(CAST(json_extract(details, '$.stripped_pct') AS REAL)), 0) AS avg_pct
     FROM audit_log
     WHERE action = 'transcript_cleaned' AND ts > ?`
  ).get(since);
  const gateStats = db.prepare(
    `SELECT json_extract(details, '$.reason') AS reason, COUNT(*) AS n
     FROM audit_log
     WHERE action = 'quality_gate_reject' AND ts > ?
     GROUP BY reason`
  ).all(since);
  const weeklyRuns = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM audit_log
     WHERE action = 'weekly_synthesis_run' AND ts > ?`
  ).get(since)?.n ?? 0);
  const synthAgg = db.prepare(
    `SELECT
       COALESCE(SUM(CAST(json_extract(details, '$.synth_proposed') AS INTEGER)), 0) AS proposed,
       COALESCE(SUM(CAST(json_extract(details, '$.synth_accepted') AS INTEGER)), 0) AS accepted,
       COALESCE(SUM(CAST(json_extract(details, '$.synth_rejected') AS INTEGER)), 0) AS rejected,
       COALESCE(AVG(CAST(json_extract(details, '$.llm_calls') AS INTEGER)), 0) AS avg_llm
     FROM audit_log
     WHERE action = 'weekly_synthesis_run' AND ts > ?`
  ).get(since);
  const consolidated = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE type = 'consolidated' AND status = 'active'`
  ).get()?.n ?? 0);
  const superseded = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE type = 'consolidated' AND status = 'superseded'`
  ).get()?.n ?? 0);
  return {
    days: clampedDays,
    cleaner_runs: Number(cleanStats?.runs ?? 0),
    avg_stripped_pct: Number(cleanStats?.avg_pct ?? 0),
    gate_total: gateStats.reduce((sum, row) => sum + Number(row.n ?? 0), 0),
    gate_reasons: gateStats.map((row) => ({ reason: row.reason ?? 'unknown', count: Number(row.n ?? 0) })),
    weekly_runs: weeklyRuns,
    proposed: Number(synthAgg?.proposed ?? 0),
    accepted: Number(synthAgg?.accepted ?? 0),
    rejected: Number(synthAgg?.rejected ?? 0),
    avg_llm_calls: Number(synthAgg?.avg_llm ?? 0),
    consolidated_active: consolidated,
    consolidated_superseded: superseded
  };
}

function buildHookMetric(currentRows, priorRows, keyPrefix, budget) {
  const p50 = averageField(currentRows, `${keyPrefix}_p50`);
  const p95 = averageField(currentRows, `${keyPrefix}_p95`);
  const priorP50 = averageField(priorRows, `${keyPrefix}_p50`);
  const priorP95 = averageField(priorRows, `${keyPrefix}_p95`);

  let status = 'OK';
  if (Number.isFinite(p50) && p50 > Number(budget?.p50 ?? Infinity)) {
    status = 'WARN p50';
  } else if (Number.isFinite(p95) && p95 > Number(budget?.p95 ?? Infinity)) {
    status = 'WARN p95';
  }

  let trend = null;
  if (Number.isFinite(p50) && Number.isFinite(priorP50) && priorP50 > 0) {
    const delta = p50 - priorP50;
    const ratio = delta / priorP50;
    if (Math.abs(ratio) >= 0.15) {
      trend = {
        metric: 'p50',
        arrow: delta >= 0 ? '↑' : '↓',
        delta_ms: Math.round(delta),
        compare_days: priorRows.length
      };
    }
  }

  if (!trend && Number.isFinite(p95) && Number.isFinite(priorP95) && priorP95 > 0) {
    const delta = p95 - priorP95;
    const ratio = delta / priorP95;
    if (Math.abs(ratio) >= 0.2) {
      trend = {
        metric: 'p95',
        arrow: delta >= 0 ? '↑' : '↓',
        delta_ms: Math.round(delta),
        compare_days: priorRows.length
      };
    }
  }

  return {
    p50: Number.isFinite(p50) ? Math.round(p50) : null,
    p95: Number.isFinite(p95) ? Math.round(p95) : null,
    budget,
    status,
    trend
  };
}


function getMetricsDiagnostics(db, { days = 14, cfg = loadConfig() } = {}) {
  const clampedDays = clampMetricsDays(days);
  const rows = db.prepare(
    `SELECT *
     FROM metrics_daily_rollup
     ORDER BY day_key DESC
     LIMIT ?`
  ).all(clampedDays * 2);
  const currentRows = rows.slice(0, clampedDays);
  const priorRows = rows.slice(clampedDays, clampedDays * 2);

  if (!currentRows.length) {
    return {
      no_data: true,
      days: clampedDays,
      rows: [],
      hooks: null,
      llm: null,
      flow: null,
      embedding: null,
      memory_pool: null
    };
  }

  const latestRow = currentRows[0];
  const earliestCurrent = currentRows.reduce((min, row) => (row.day_key < min ? row.day_key : min), currentRows[0].day_key);
  const latestCurrent = currentRows.reduce((max, row) => (row.day_key > max ? row.day_key : max), currentRows[0].day_key);
  const startMs = dayKeyToStartMs(earliestCurrent);
  const endMs = dayKeyToStartMs(latestCurrent) + 86400000;
  const alertsAcknowledged = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM audit_log
     WHERE action = 'security_alert_acknowledged'
       AND ts >= ?
       AND ts < ?`
  ).get(startMs, endMs)?.n ?? 0);
  const totalEmbedded = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE embedding IS NOT NULL
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).get()?.n ?? 0);
  const totalPendingEmbeddings = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE embedding IS NULL
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).get()?.n ?? 0);
  const avgEmbeddingRate = averageField(currentRows, 'vec_backfill_embedded');

  return {
    no_data: false,
    days: clampedDays,
    rows: currentRows,
    hooks: {
      session_start: buildHookMetric(currentRows, priorRows, 'hook_session_start', cfg.hook_budget_ms?.session_start),
      prompt_submit: buildHookMetric(currentRows, priorRows, 'hook_prompt_submit', cfg.hook_budget_ms?.prompt_submit),
      stop: buildHookMetric(currentRows, priorRows, 'hook_stop', cfg.hook_budget_ms?.stop)
    },
    llm: {
      total: currentRows.reduce((sum, row) => sum + Number(row.llm_calls ?? 0), 0),
      duration_ms: currentRows.reduce((sum, row) => sum + Number(row.llm_total_duration_ms ?? 0), 0),
      failures: currentRows.reduce((sum, row) => sum + Number(row.llm_failures ?? 0), 0),
      dead_letters: currentRows.reduce((sum, row) => sum + Number(row.llm_dead_letters ?? 0), 0),
      avg_per_day: round(currentRows.reduce((sum, row) => sum + Number(row.llm_calls ?? 0), 0) / currentRows.length, 1),
      avg_duration_s: round((currentRows.reduce((sum, row) => sum + Number(row.llm_total_duration_ms ?? 0), 0) /
        Math.max(1, currentRows.reduce((sum, row) => sum + Number(row.llm_calls ?? 0), 0))) / 1000, 1)
    },
    flow: {
      tier15_clusters: currentRows.reduce((sum, row) => sum + Number(row.tier15_clusters ?? 0), 0),
      security_quarantined: currentRows.reduce((sum, row) => sum + Number(row.sec_quarantined ?? 0), 0),
      revalidation_quarantined: currentRows.reduce((sum, row) => sum + Number(row.reval_quarantined ?? 0), 0),
      revalidation_flagged: currentRows.reduce((sum, row) => sum + Number(row.reval_flagged ?? 0), 0),
      cross_scope_alerts_emitted: currentRows.reduce((sum, row) => sum + Number(row.sec_alerts_emitted ?? 0), 0),
      cross_scope_alerts_acknowledged: alertsAcknowledged,
      contradictions_detected: currentRows.reduce((sum, row) => sum + Number(row.contra_detected ?? 0), 0)
    },
    embedding: {
      embedded: totalEmbedded,
      pending: totalPendingEmbeddings,
      avg_rate_per_day: Number.isFinite(avgEmbeddingRate) ? round(avgEmbeddingRate, 1) : 0
    },
    memory_pool: {
      day_key: latestRow.day_key,
      active: Number(latestRow.mems_active ?? 0),
      probation: Number(latestRow.mems_probation ?? 0),
      quarantine: Number(latestRow.mems_quarantine ?? 0),
      archived: Number(latestRow.mems_archived ?? 0)
    }
  };
}

export function readMetricsLines(days) {
  const cutoff = windowStartMs(days);
  const base = metricsFile();
  const out = [];

  // Oldest generation first so chronological order is preserved.
  for (const file of [`${base}.1`, base]) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // missing generation is normal
      throw error;
    }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.ts === 'number' && parsed.ts >= cutoff) out.push(parsed);
      } catch { /* skip malformed line */ }
    }
  }
  return out;
}

export function aggregateRetrievalTiming(days) {
  const rows = readMetricsLines(days).filter((row) => row.hook === 'prompt_submit');

  if (!rows.length) {
    return null;
  }

  // Concurrency spec §17 (round nine, review): a prompt whose index listing ran while the embedding was in flight
  // (service_vector_ahead) reports only the scoring as cosine and ~0 as db read. Mixed into one percentile with the
  // older lines, that would read as a speedup of the reads themselves; so db/cosine cover the other prompts, and the
  // ahead ones are reported apart, with the listing time they moved.
  const sorted = (list, key) => list.map((row) => Number(row[key])).filter(Number.isFinite).sort((a, b) => a - b);
  const p = (values) => ({ p50: round(percentile(values, 0.5) ?? 0, 1), p95: round(percentile(values, 0.95) ?? 0, 1) });
  const aheadRows = rows.filter((row) => row.service_vector_ahead === true);
  const otherRows = rows.filter((row) => row.service_vector_ahead !== true);
  const embed = sorted(rows, 'retrieval_embed_ms');
  const dbRead = sorted(otherRows, 'retrieval_db_ms');
  const cosine = sorted(otherRows, 'retrieval_cosine_ms');
  const pools = rows.map((row) => Number(row.retrieval_pool)).filter(Number.isFinite);

  if (!embed.length && !dbRead.length && !cosine.length) {
    return null;
  }

  return {
    embed: {
      p50: round(percentile(embed, 0.5) ?? 0, 1),
      p95: round(percentile(embed, 0.95) ?? 0, 1)
    },
    db: {
      p50: round(percentile(dbRead, 0.5) ?? 0, 1),
      p95: round(percentile(dbRead, 0.95) ?? 0, 1)
    },
    cosine: {
      p50: round(percentile(cosine, 0.5) ?? 0, 1),
      p95: round(percentile(cosine, 0.95) ?? 0, 1)
    },
    avgPool: round(average(pools) ?? 0, 1),
    ahead: aheadRows.length
      ? { n: aheadRows.length, list: p(sorted(aheadRows, 'retrieval_list_ms')), db: p(sorted(aheadRows, 'retrieval_db_ms')), cosine: p(sorted(aheadRows, 'retrieval_cosine_ms')) }
      : null
  };
}

// #585 criterion 5: per project cache (global alone when there is none), how many stable rows fit the 4 KiB section.
function stableFitByScope(db) {
  try {
    const projects = db.prepare("SELECT substr(scope, 9) AS key FROM injection_cache WHERE scope LIKE 'project:%' ORDER BY scope").all().map((row) => row.key);
    return (projects.length ? projects : [null]).map((projectKey) => ({ scope: projectKey === null ? 'global' : `project:${projectKey}`, ...stableSectionFit(db, projectKey) }));
  } catch {
    return [];
  }
}

function getInjectionDiagnostics(db, { days = 14, cfg = loadConfig() } = {}) {
  const rows = collectInjectionRows(db, days);
  const promptMetrics = readMetricsLines(days).filter((row) => row.hook === 'prompt_submit');
  const total = rows.length;
  const empty = rows.filter((row) => row.mem_ids.length === 0).length;
  const activeCount = Number(db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).get()?.n ?? 0);

  const distinctMems = new Set(rows.flatMap((row) => row.mem_ids.map((id) => Number(id)).filter(Number.isFinite)));
  const fusedValues = rows.flatMap((row) => row.scores.map((score) => Number(score?.f)).filter(Number.isFinite));
  const aggregate = new Map();

  for (const row of rows) {
    for (const score of row.scores) {
      const id = Number(score?.id);
      if (!Number.isFinite(id)) {
        continue;
      }
      const current = aggregate.get(id) ?? { id, count: 0, fusedSum: 0 };
      current.count += 1;
      current.fusedSum += Number(score?.f ?? 0);
      aggregate.set(id, current);
    }
  }

  const memIds = [...aggregate.keys()];
  const memMeta = new Map(
    memIds.length
      ? db.prepare(
          `SELECT id, type, scope, content
           FROM memories
           WHERE id IN (${memIds.map(() => '?').join(',')})`
        ).all(...memIds).map((row) => [Number(row.id), row])
      : []
  );

  const decorated = [...aggregate.values()].map((item) => ({
    ...item,
    avgFused: item.count > 0 ? item.fusedSum / item.count : 0,
    ...(memMeta.get(item.id) ?? { type: 'unknown', scope: 'unknown', content: '' })
  }));
  decorated.sort((a, b) => b.count - a.count || b.avgFused - a.avgFused || a.id - b.id);

  const lowThreshold = Number(cfg.injection_observability?.low_quality_threshold ?? 0.30);
  const perf = aggregateRetrievalTiming(days);
  const emptyAcCount = promptMetrics.filter((row) => row.additional_context_empty === true).length;
  const fileWrites = promptMetrics.filter((row) => row.context_file_written === true).length;
  const totalBytes = promptMetrics.reduce((sum, row) => sum + Number(row.context_file_bytes ?? 0), 0);

  return {
    days,
    total,
    empty,
    active_count: activeCount,
    distinct_mems: distinctMems.size,
    fused_p50: round(percentile([...fusedValues].sort((a, b) => a - b), 0.5) ?? 0, 2),
    fused_p95: round(percentile([...fusedValues].sort((a, b) => a - b), 0.95) ?? 0, 2),
    top10: decorated.slice(0, 10),
    low_threshold: lowThreshold,
    low_quality: decorated.filter((item) => item.avgFused < lowThreshold).slice(0, 10),
    never_count: countNeverInjected(db, 30),
    stable_fit: stableFitByScope(db),
    perf,
    cache: {
      total_prompts: promptMetrics.length,
      empty_additional_context: emptyAcCount,
      context_file_writes: fileWrites,
      total_file_bytes: totalBytes,
      additional_context_all_empty: promptMetrics.length === 0 || emptyAcCount === promptMetrics.length
    }
  };
}

// Rollout names and mtimes identify recent sessions. Inspect only the bounded
// session header of an unseen rollout for an explicit per-run config override.
const ROLLOUT_NAME = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl$/i;

function rolloutFacts(file) {
  const buffer = Buffer.alloc(64 * 1024);
  let fd;
  try {
    fd = openSync(file, 'r');
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytes).indexOf(0x0a);
    if (end < 0) return { valid: false, hooksOff: false, subagent: null };
    const header = JSON.parse(buffer.toString('utf8', 0, end));
    if (header?.type !== 'session_meta') return { valid: false, hooksOff: false, subagent: null };
    const payload = header.payload ?? {};
    const { features, config_overrides: overrides } = payload;
    let hooksOff = typeof features?.hooks === 'boolean' ? features.hooks === false : false;
    if (typeof features?.hooks !== 'boolean' && Array.isArray(overrides)) {
      // The last explicit override wins if a launcher supplied the flag twice.
      const hooks = overrides.findLast((value) => typeof value === 'string' && /^features\.hooks\s*=/.test(value));
      hooksOff = /^features\.hooks\s*=\s*false\s*$/.test(hooks ?? '');
    }
    const hasSource = payload.source?.subagent != null;
    const subagent = hasSource ? true : typeof payload.thread_source === 'string' ? payload.thread_source !== 'user' : null;
    return { valid: true, hooksOff, subagent };
  } catch {
    return { valid: false, hooksOff: false, subagent: null }; // an unreadable or incomplete header is not opt-out evidence
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function codexSessionReach(db, { codexHome = getCodexHome(), now = Date.now(), windowMs = 24 * 60 * 60 * 1000 } = {}) {
  const since = now - windowMs;
  const pad = (n) => String(n).padStart(2, '0');
  // The day directories a file touched in the window can sit in (a session started the day before and still
  // writing counts too), whichever clock Codex names them by; points 12 h apart cover every date of a 24 h window.
  const days = new Set();
  for (const t of [since - windowMs, since, (since + now) / 2, now]) {
    const d = new Date(t);
    days.add(path.join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    days.add(path.join(String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  const rollouts = new Map();
  const olderRoots = new Map();
  for (const day of days) {
    const dir = path.join(codexHome, 'sessions', day);
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const match = ROLLOUT_NAME.exec(name);
      if (!match) continue;
      try {
        const file = path.join(dir, name);
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        const id = match[1].toLowerCase();
        if (stat.mtimeMs < since) {
          // Older roots in the bounded date scan supply identity, never activity or hook opt-out.
          if (match[2] === undefined) {
            const roots = olderRoots.get(id) ?? [];
            roots.push(file);
            olderRoots.set(id, roots);
          }
          continue;
        }
        const entries = rollouts.get(id) ?? [];
        entries.push({ file, mtime: stat.mtimeMs });
        rollouts.set(id, entries);
      } catch { /* vanished between readdir and stat */ }
    }
  }
  const mode = getMode(db);
  const seen = db.prepare('SELECT 1 FROM session_context WHERE session_id = ?');
  let subagentSessions = 0;
  let missed = 0;
  let hooksOff = 0;
  for (const [id, entries] of rollouts) {
    const factsByAge = entries.sort((a, b) => b.mtime - a.mtime).map(({ file }) => rolloutFacts(file));
    const subagent = factsByAge.some((entry) => entry.subagent === true)
      || (olderRoots.get(id) ?? []).some((file) => rolloutFacts(file).subagent === true);
    if (subagent) { subagentSessions += 1; continue; }
    if (mode !== 'active' || seen.get(id)) continue; // observed hook execution wins (tester #493)
    if (factsByAge[0].hooksOff) hooksOff += 1;
    else missed += 1;
  }
  if (mode !== 'active') return { sessions: rollouts.size, subagent_sessions: subagentSessions, hooks_off: null, missed: null, mode };
  return { sessions: rollouts.size, subagent_sessions: subagentSessions, hooks_off: hooksOff, missed, mode };
}

// #579: the same reach count for omp and pi. Both keep `sessions/<cwd-slug>/<timestamp>_<session id>.jsonl`; omp nests a
// subagent's sessions one level deeper (a directory named after the parent file), which this scan does not descend
// into, so subagents ccmem skips on purpose are not counted. Names and mtimes only: no session file is read. The
// session header records no mode, so omp print runs and pi print/json runs (also skipped on purpose) ARE counted.
const TREE_SESSION_NAME = /^.+_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function extensionInstalled(agent) {
  try {
    const manifest = readManifest(getDataRoot(), agent);
    return Boolean(manifest?.target) && existsSync(manifest.target);
  } catch {
    return false;
  }
}

function treeSessionReach(db, agent, { sessionsDir, now = Date.now(), windowMs = 24 * 60 * 60 * 1000 } = {}) {
  const since = now - windowMs;
  const ids = new Set();
  let slugs = [];
  try { slugs = readdirSync(sessionsDir); } catch { /* no session dir: the agent never ran here */ }
  for (const slug of slugs) {
    let names = [];
    try { names = readdirSync(path.join(sessionsDir, slug)); } catch { continue; }
    for (const name of names) {
      const match = TREE_SESSION_NAME.exec(name);
      if (!match) continue;
      try {
        const stat = statSync(path.join(sessionsDir, slug, name));
        if (stat.isFile() && stat.mtimeMs >= since) ids.add(match[1].toLowerCase());
      } catch { /* vanished between readdir and stat */ }
    }
  }
  const mode = getMode(db);
  const installed = extensionInstalled(agent);
  // Same guard as codexSessionReach: off or shadow records no session, so "missed" would only describe the mode.
  if (mode !== 'active') return { sessions: ids.size, missed: null, installed, mode };
  const seen = db.prepare('SELECT 1 FROM session_context WHERE session_id = ?');
  let missed = 0;
  for (const id of ids) if (!seen.get(id)) missed += 1;
  return { sessions: ids.size, missed, installed, mode };
}

// #577: hook calls whose --agent was not recognised are attributed to no one; the metrics line names the value.
function unrecognisedAgentCalls(days) {
  const counts = new Map();
  for (const line of readMetricsLines(days)) {
    if (typeof line.agent_unrecognised !== 'string') continue;
    counts.set(line.agent_unrecognised, (counts.get(line.agent_unrecognised) ?? 0) + 1);
  }
  return [...counts].map(([value, calls]) => ({ value, calls }));
}

/**
 * #579: hook calls per agent from metrics.jsonl. An agent whose sessions start (session_start > 0) but never run the
 * prompt hook (prompt_submit = 0) looks healthy on every other readout, yet none of its prompts gets per-prompt
 * retrieval -- pi and omp ran that way for days (their turns were all started by extension messages). Attributed
 * lines only: a NULL agent is a pre-#576 line or an unrecognised id (counted by unrecognisedAgentCalls).
 */
function hookCallsByAgent(days) {
  const counts = new Map();
  for (const line of readMetricsLines(days)) {
    if (typeof line.agent !== 'string' || !line.agent) continue;
    if (line.hook !== 'session_start' && line.hook !== 'prompt_submit' && line.hook !== 'stop') continue;
    const row = counts.get(line.agent) ?? { agent: line.agent, session_start: 0, prompt_submit: 0, stop: 0 };
    row[line.hook] += 1;
    counts.set(line.agent, row);
  }
  return [...counts.values()].map((row) => ({ ...row, no_prompt_coverage: row.session_start > 0 && row.prompt_submit === 0 }));
}

function injectionsByAgent(db, now) {
  try {
    return db.prepare(
      `SELECT agent, count(*) AS injections, count(DISTINCT session_id) AS sessions
       FROM recent_injections WHERE created_at >= ? GROUP BY agent ORDER BY injections DESC`
    ).all(now - 24 * 60 * 60 * 1000).map((row) => ({ agent: row.agent ?? null, injections: Number(row.injections), sessions: Number(row.sessions) }));
  } catch {
    return null;
  }
}

export async function cmdAdminDiagnose(
  db,
  {
    cwd = process.cwd(),
    migrations = false,
    key = false,
    sessions = false,
    security = false,
    tuning = false,
    metrics = false,
    retrieval = false,
    embeddingCircuit = false,
    embeddingCircuitVerb = 'status',
    synthesis = false,
    restartHistory = false,
    injections = false,
    contextHistory = false,
    sessionId = null,
    contentHash = null,
    days = 14,
    cfg = loadConfig()
  } = {}
) {
  if (!migrations && (tuning || metrics || retrieval || synthesis || injections || contextHistory)) {
    try {
      maybeRunTier15(db);
    } catch {}
  }

  const quickCheck = db.prepare('PRAGMA quick_check').get();
  const lock = db.prepare(
    `SELECT holder_pid, hostname, acquired_at, heartbeat_at
     FROM daemon_lock
     WHERE id = 1`
  ).get();
  const startupSchemaRow = db.prepare(
    `SELECT value
     FROM config_kv
     WHERE key = 'daemon_startup_schema_version'`
  ).get();
  const startupSchemaVersion = startupSchemaRow?.value == null ? null : Number(startupSchemaRow.value);
  const migrationRows = migrations
    ? db.prepare(
        `SELECT from_version, to_version, description, applied_at, applied_by
         FROM schema_migrations
         ORDER BY id ASC`
      ).all()
    : [];
  const schemaDiagnostics = migrations ? describeMigrationSchemas(db, undefined, { differences: true }) : null;
  const projectKey = resolveProjectKey(cwd);
  const fallbackKey = fallbackProjectKey(cwd);
  const daemonAlive = isLockRowAlive(lock);
  const tuningDiagnostics = tuning ? getTuningDiagnostics(db, cfg) : null;
  const metricsDiagnostics = metrics ? getMetricsDiagnostics(db, { days, cfg }) : null;
  const retrievalDiagnostics = retrieval ? getRetrievalDiagnostics(db, cfg, { days }) : null;
  const embeddingCircuitStatus = embeddingCircuit ? setCircuitState(db, embeddingCircuitVerb) : null;
  const retrievalCheckAudit = retrieval ? getRetrievalCheckAudit(db) : null;
  const synthesisDiagnostics = synthesis ? getSynthesisDiagnostics(db, { days: 30 }) : null;
  const injectionDiagnostics = injections ? getInjectionDiagnostics(db, { days, cfg }) : null;
  const contextHistoryDiagnostics = contextHistory
    ? getContextHistoryDiagnostics(db, { days, sessionId, hash: contentHash })
    : null;

  if (!migrations && tuningDiagnostics && !tuningDiagnostics.insufficient) {
    tuningDiagnostics.audit_id = writeAudit(db, 'tuning_suggestion_emitted', null, {
      suggestion_count: tuningDiagnostics.suggestion_count,
      signals_window_days: TUNING_WINDOW_DAYS
    });
  }

  return {
    db: {
      path: getDbPath(),
      health: String(firstValue(quickCheck) ?? 'unknown'),
      schema_version: getSchemaVersion(db)
    },
    // #415 D: the process and the SQLite build, with the FTS cause when it is not usable. The
    // fallback is silent by design elsewhere, which is exactly why it has to be visible here.
    runtime: {
      node: process.version,
      sqlite: String(db.prepare('SELECT sqlite_version() AS version').get()?.version ?? 'unknown'),
      fts: ftsDiagnostics(db)
    },
    // #416: installed vs approved, so "hooks are installed but Codex never runs them" is a line
    // rather than a guess. Never reads or prints a trusted_hash value.
    codex_hooks: codexHookTrust(),
    codex_sessions_24h: codexSessionReach(db),
    omp_sessions_24h: treeSessionReach(db, 'omp', { sessionsDir: path.join(getOmpAgentDir(), 'sessions') }),
    pi_sessions_24h: treeSessionReach(db, 'pi', { sessionsDir: process.env.PI_CODING_AGENT_SESSION_DIR || path.join(getPiAgentDir(), 'sessions') }),
    unrecognised_agents: unrecognisedAgentCalls(days),
    hook_calls_by_agent: { days, agents: hookCallsByAgent(days) },
    // #625: the node each recorded install runs its hooks on; a removed one fails every hook of that agent silently.
    install_node_paths: installedNodePaths(getDataRoot()),
    // #577 criterion 1: injections per agent in the last 24 h (recent_injections.agent; NULL = rows from before
    // attribution, or an agent recorded as unknown), so "is ccmem reaching omp/pi/codex" is a count, not a guess.
    injections_by_agent_24h: injectionsByAgent(db, Date.now()),
    // Drift can leave the timeout query without its table or columns. In that case the count is unknown.
    extraction_timeouts_24h: schemaDiagnostics?.tasks_schema.status === 'mismatch'
      ? null
      : countExtractionTimeoutTasks(db, Date.now()),
    // #635: every daemon step that catches its own error records an audit row named `*_error` or `*_failed`; one rule
    // counts them all, so a new failure kind is visible without a counter of its own.
    failures_24h: auditFailures24h(db, Date.now()),
    daemon: {
      alive: daemonAlive,
      pid: lock?.holder_pid ?? null,
      hostname: lock?.hostname ?? null,
      heartbeat_age_ms: lock ? Math.max(0, Date.now() - lock.heartbeat_at) : null,
      startup_schema_version: Number.isFinite(startupSchemaVersion) ? startupSchemaVersion : null,
      uptime_sec: lock?.acquired_at ? Math.max(0, Math.floor((Date.now() - lock.acquired_at) / 1000)) : null,
      plist: describeInstalledPlistHealth()
    },
    project_key: {
      value: projectKey,
      source: projectKey === fallbackKey ? 'fallback' : 'git_remote',
      cwd: key ? cwd : null,
      fallback_value: key ? fallbackKey : null
    },
    tier2: {
      available: daemonAlive
    },
    config: (() => {
      const deltas = collectConfigDeltas(cfg);
      return { non_default_keys: deltas.nonDefault, unknown_keys: deltas.unknown };
    })(),
    sessions: sessions ? loadSessionDiagnostics(db) : null,
    security: security ? loadSecurityDiagnostics(db) : null,
    tuning: tuningDiagnostics,
    metrics: metricsDiagnostics,
    retrieval: retrievalDiagnostics == null ? null : {
      ...retrievalDiagnostics,
      benchmark: retrievalCheckAudit
    },
    embedding_circuit: embeddingCircuitStatus,
    synthesis: synthesisDiagnostics,
    injections: injectionDiagnostics,
    context_history: contextHistoryDiagnostics,
    restart_history: restartHistory ? loadRestartHistory(db) : null,
    memory_feedback_schema: null,
    ...schemaDiagnostics,
    migrations: migrations
      ? migrationRows.map((row) => ({
          from_version: row.from_version,
          to_version: row.to_version,
          description: row.description,
          applied_at: row.applied_at,
          applied_by: row.applied_by
        }))
      : null
  };
}

/**
 * Tester #496 criterion 7: summarize_pending tasks that ended failed on a timeout (`<backend> timeout after <n>ms`,
 * claude-p.mjs) in the last 24 h. A task that timed out and then succeeded on retry finished, so it is not counted.
 * Bounded to the newest 200k task rows like describeExtractionHealth: `tasks` has no index serving this.
 */
/**
 * #496 residual + #635: audit rows whose action ends in `_error` or `_failed` in the last 24 h, by action, kind and
 * error class. `kind` is 'refused' for a save-gate refusal (summarize_pending_insert_error, exit code 64), otherwise
 * 'error'; the class is the details' error_class, else its sqlite_code. audit_log has no index on ts: a scan, run only
 * when a person asks for diagnose.
 */
function auditFailures24h(db, now) {
  try {
    return db.prepare(
      `SELECT action, COALESCE(json_extract(details, '$.kind'), 'error') AS kind,
              COALESCE(json_extract(details, '$.error_class'), json_extract(details, '$.sqlite_code'), 'unknown') AS error_class,
              count(*) AS n
       FROM audit_log
       WHERE ts >= ? AND (action LIKE '%\\_error' ESCAPE '\\' OR action LIKE '%\\_failed' ESCAPE '\\')
       GROUP BY 1, 2, 3 ORDER BY n DESC, 1, 2, 3`
    ).all(now - 24 * 60 * 60 * 1000).map((row) => ({
      action: String(row.action), kind: String(row.kind), error_class: String(row.error_class), count: Number(row.n)
    }));
  } catch {
    return [];
  }
}

function countExtractionTimeoutTasks(db, now) {
  const floor = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM tasks').get().n) - 200000;
  return Number(db.prepare(
    `SELECT COUNT(*) AS n FROM tasks
     WHERE id > ? AND type = 'summarize_pending' AND status = 'failed' AND finished_at >= ?
       AND error_excerpt LIKE '% timeout after %ms%'`
  ).get(floor, now - 24 * 60 * 60 * 1000).n);
}

function quantile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.floor(p * (sorted.length - 1))];
}

function readDecisionProbeRows(decisionCfg) {
  let raw;
  try {
    raw = readFileSync(decisionDataFile(decisionCfg), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return []; // file not created yet is normal (no probes recorded)
    throw error;
  }

  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed.l25_probe === true) out.push(parsed);
    } catch { /* skip malformed line */ }
  }
  return out;
}

/**
 * Cohort a probe row. `control` is the authoritative field (v0.13 C3), but rows
 * written before it existed carry only `turn_aligned`, and those rows must not
 * crash the reader or be silently mis-cohorted: a pre-C3 turn_aligned=false row
 * means exactly what 'stale_injection' means today, so it maps there. Anything
 * this function cannot place lands in 'unclassified' and is reported as such
 * rather than being dropped into a cohort it does not belong to.
 */
function probeCohort(row) {
  if (row.control === 'random') return 'random';
  if (row.control === 'stale_injection') return 'stale';
  if (row.control == null) {
    if (row.turn_aligned === true) return 'aligned';
    if (row.turn_aligned === false) return 'stale';
  }
  return 'unclassified';
}

function feedbackQuantiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    p90: quantile(sorted, 0.90),
    p95: quantile(sorted, 0.95),
    max: quantile(sorted, 1)
  };
}

function feedbackCohortStats(rows) {
  const legacy = rows.filter((r) => r.l25_legacy_hit === true).length;
  const idLiteral = rows.filter((r) => r.l25_id_literal === true).length;
  const cov = rows.map((r) => Number(r.l25_cov) || 0);
  const lcp = rows.map((r) => Number(r.l25_lcp) || 0);
  return {
    samples: rows.length,
    l25_cov: feedbackQuantiles(cov),
    l25_lcp: feedbackQuantiles(lcp),
    legacy_hits: legacy,
    id_literal: idLiteral
  };
}

function formatFeedbackCohortStats(label, stats, { warnOnZeroLegacy = true } = {}) {
  if (!stats.samples) return [`    ${label} (n=0)`];
  const lines = [`    ${label} (n=${stats.samples})`];
  for (const field of ['l25_cov', 'l25_lcp']) {
    const q = stats[field];
    lines.push(
      `      ${field}: p50=${q.p50.toFixed(3)} p75=${q.p75.toFixed(3)} ` +
      `p90=${q.p90.toFixed(3)} p95=${q.p95.toFixed(3)} max=${q.max.toFixed(3)}`
    );
  }
  lines.push(`      legacy hits: ${stats.legacy_hits}/${stats.samples}`);
  lines.push(`      id literal: ${stats.id_literal}/${stats.samples}`);
  if (stats.legacy_hits === 0 && warnOnZeroLegacy) {
    lines.push('      WARNING: no legacy hits recorded in this cohort — either the v0.12');
    lines.push('               matcher genuinely never fired here, or the probe is dropping');
    lines.push('               signal turns. Seed a memory that appears verbatim in a reply');
    lines.push('               before trusting this distribution.');
  }
  return lines;
}

function feedbackCohort(rows) {
  return {
    total: rows.length,
    non_cjk: feedbackCohortStats(rows.filter((r) => r.has_cjk !== true)),
    cjk: feedbackCohortStats(rows.filter((r) => r.has_cjk === true))
  };
}

export function cmdDiagnoseFeedback(db, { days = 7, json = false } = {}) {
  const cfg = loadConfig();
  const decisionCfg = cfg.metrics?.decision_data;
  const decisionEnabled = decisionCfg?.enabled !== false;
  const sizeBytes = decisionDataSizeBytes(decisionCfg);
  let probeSizeBytes = 0;
  try {
    probeSizeBytes = statSync(probeFile(cfg?.embedding?.latency_probe)).size;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const rows = decisionEnabled
    ? readDecisionProbeRows(decisionCfg)
    : readMetricsLines(days).filter((r) => r.l25_probe === true);
  const base = {
    version: 1,
    kind: 'feedback',
    days: Number(days),
    source: decisionEnabled ? 'decision_stream' : 'metrics_fallback',
    decision_data_enabled: decisionEnabled,
    file: decisionEnabled ? 'l25-probe.jsonl' : 'metrics.jsonl',
    bytes: sizeBytes,
    probe_bytes: probeSizeBytes
  };
  let result;
  if (!rows.length) {
    result = {
      ...base, status: 'no_data', available: false, no_data: true,
      reason: decisionEnabled ? 'no_probe_samples' : 'no_probe_samples_in_window'
    };
  } else {
    const aligned = [];
    const random = [];
    const stale = [];
    const unclassified = [];
    const bucket = { aligned, random, stale, unclassified };
    for (const row of rows) bucket[probeCohort(row)].push(row);
    result = {
      ...base, status: 'available', available: true, no_data: false, reason: null,
      total: rows.length,
      samples: rows.length,
      cohorts: {
        aligned: feedbackCohort(aligned),
        random: feedbackCohort(random),
        stale: feedbackCohort(stale),
        unclassified: feedbackCohort(unclassified)
      },
      warnings: random.length ? [] : ['no_random_control']
    };
  }
  const output = json ? `${JSON.stringify(result)}\n` : formatDiagnoseFeedback(result);
  process.stdout.write(output);
  return result;
}

export function formatDiagnoseFeedback(result) {
  if (result.status === 'no_data') {
    return (
      (result.source === 'decision_stream'
        ? `no L2.5 probe samples in the decision stream (l25-probe.jsonl, ${result.bytes} bytes)\n`
        : `no L2.5 probe samples in the last ${result.days} days (metrics.jsonl fallback — decision_data disabled)\n`) +
      `embed latency probe — embed-latency-probe.jsonl (${result.probe_bytes} bytes on disk)\n`
    );
  }
  const { aligned, random, stale, unclassified } = result.cohorts;
  const lines = [];
  lines.push(
    result.source === 'decision_stream'
      ? `L2.5 probe — decision stream l25-probe.jsonl (${result.bytes} bytes on disk, unbounded — all recorded samples, no day window)`
      : `L2.5 probe — metrics.jsonl fallback, last ${result.days} days (decision_data.enabled=false; decision file on disk: ${result.bytes} bytes, not used for this report)`
  );
  lines.push(`embed latency probe — embed-latency-probe.jsonl (${result.probe_bytes} bytes on disk)`);
  lines.push(
    `  samples: ${result.total} total (${aligned.total} turn-aligned, ` +
    `${random.total} random-control, ${stale.total} stale-injection, ${unclassified.total} unclassified)`
  );
  const section = (heading, cohort, opts) => {
    lines.push('');
    lines.push(heading);
    lines.push(...formatFeedbackCohortStats('non-CJK', cohort.non_cjk, opts));
    lines.push(...formatFeedbackCohortStats('CJK', cohort.cjk, opts));
  };
  section('  Turn-aligned (main distribution — memory was retrieved for this turn)', aligned);
  section(
    '  Random control (never injected this session, sampled at random against the same reply — THE noise floor)',
    random,
    { warnOnZeroLegacy: false }
  );
  section(
    '  Stale injection (injected for an earlier turn this session — still in the model context via additionalContext, so NOT a noise floor)',
    stale,
    { warnOnZeroLegacy: false }
  );
  if (unclassified.total) {
    lines.push('');
    lines.push(`  Unclassified: ${unclassified.total} row(s) carry neither a known control label nor a boolean turn_aligned`);
    lines.push('                — reported, never silently folded into a cohort they may not belong to.');
  }
  if (!random.total) {
    lines.push('');
    lines.push('  WARNING: no random-control rows. Without a noise floor the main distribution');
    lines.push('           cannot be shown to clear anything, which is the question v0.13 exists');
    lines.push('           to answer. Check feedback.l25_probe.control_sample_size (default 3).');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * v0.13 A1 read side: report the L2.5 probe's observed distributions.
 * OBSERVE-ONLY — computes and prints nothing that feeds trust, scoring, or
 * decay. v0.14 decides a threshold from this data; this command must not
 * pre-judge one.
 *
 * Where the rows live (ccmem v0.13 task-4 ruling): probe rows go to the
 * durable decision stream at <dataRoot>/l25-probe.jsonl whenever
 * metrics.decision_data.enabled is not explicitly false (the default). That
 * file has no day-based rotation (retention_days: 0 means never
 * auto-delete), so it is read in full rather than windowed by `days`. Only
 * when decision_data is explicitly disabled does this fall back to
 * readMetricsLines(days), because that is where recordDecisionMetric's own
 * fallback writes rows in that case — and the `days` window applies there.
 *
 * Segmentation (never filtering): every row is printed under exactly one
 * cohort (see probeCohort above), and no row is dropped.
 *
 *  - Turn-aligned: the memory was retrieved for THIS turn. The main
 *    distribution.
 *  - Random control: never injected this session, sampled at random and scored
 *    against the same reply. THIS is the noise floor — the number the main
 *    distribution has to clear for any threshold to be achievable.
 *  - Stale injection: injected for an EARLIER turn this session. Deliberately
 *    not called a noise floor: ccmem injects via additionalContext at
 *    UserPromptSubmit, which persists in the model's context for the rest of
 *    the session, so the memory is still in context — just not retrieved for
 *    this turn. It is an interesting middle cohort, not a floor.
 *
 * has_cjk further splits every cohort, because CJK text does not word-segment
 * (an unbroken run collapses to one long token that the reply must match
 * whole), so both features are structurally harder to score in CJK and the CJK
 * floor differs from the non-CJK floor. Blending them would let non-CJK volume
 * drag the floor and make the CJK main distribution look like it clears a
 * floor it was never compared against — achievability is decided per cohort,
 * so the floor is reported per cohort too.
 *
 * This command is read-only: it deliberately does NOT call
 * maybeRunTier15(db) the way its sibling diagnose subcommands do, so that
 * "v0.13 writes no decay/trust state" holds without a carve-out for this
 * report. `db` is accepted (and unused) only to keep the call signature
 * uniform with those siblings for CLI routing.
 */
// Named distinctly from the file's existing percentile(values, ratio) above,
// which sorts internally and uses a floor-index formula — this one expects an
// already-sorted array and a ceil-index formula, per the W4 brief verbatim.
//
// Also distinct from quantile(sorted, p) above (also pre-sorted): quantile
// uses a floor(p*(len-1)) index and returns 0 on an empty array. Reusing it
// here would violate this feature's domain rule that "not measured" must
// read as null, never 0, and the two formulas genuinely diverge at small n /
// extreme percentiles (e.g. len=2, p=0.95: quantile picks index 0,
// costPercentile picks index 1) — not just a naming difference, so this
// stays its own function rather than folding into quantile.
function costPercentile(sorted, q) {
  if (!sorted.length) {
    return null;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

/**
 * What the daemon spent in the trailing window.
 *
 * `unmeasured_calls` is defined by the absence of any measured usage/cost —
 * input_tokens, output_tokens, and total_cost_usd all null — not by
 * output_format. A JSON-path call that timed out, exited non-zero, or
 * returned an unparseable envelope carries the exact same all-null tokens as
 * a text-path call; keying off output_format alone undercounted those rows
 * as "measured", which is how a partially-broken week read as a fully
 * measured one. Unmeasured calls contribute nothing to the sums, and a
 * window with no measured call reports null rather than 0 — the question
 * this answers is "what does a steady-state week cost", and a zero would be
 * a wrong answer where null is an honest "not measured".
 *
 * `failed_calls` is separate: a call that timed out or exited non-zero,
 * regardless of what it measured. exit_code and timed_out are written by
 * claude-p.mjs on every call but were previously read by nobody here, so a
 * week in which every call timed out could print a table with no visible
 * sign of trouble.
 */
export function summarizeDaemonCost(rows, nowMs, windowDays = 7) {
  const cutoff = nowMs - windowDays * 86_400_000;
  const inWindow = rows.filter((r) => Number(r?.ts) >= cutoff);

  const callsByTask = {};
  for (const r of inWindow) {
    const key = r.task_type ?? 'unknown';
    callsByTask[key] = (callsByTask[key] ?? 0) + 1;
  }

  const sum = (field) => {
    const values = inWindow.map((r) => r[field]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };

  const durations = inWindow
    .map((r) => r.wall_clock_ms)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);

  return {
    window_days: windowDays,
    calls: inWindow.length,
    calls_by_task: callsByTask,
    wall_clock_ms: {
      p50: costPercentile(durations, 0.5),
      p95: costPercentile(durations, 0.95),
      max: durations.length ? durations.at(-1) : null
    },
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    total_cost_usd: sum('total_cost_usd'),
    unmeasured_calls: inWindow.filter(
      (r) => r.input_tokens == null && r.output_tokens == null && r.total_cost_usd == null
    ).length,
    failed_calls: inWindow.filter((r) => r.timed_out === true || (r.exit_code != null && r.exit_code !== 0)).length
  };
}

/**
 * v0.14 W4 read side: what the daemon spent in the trailing window.
 *
 * Self-contained like cmdDiagnoseFeedback above, reading its own stream
 * directly rather than going through cmdAdminDiagnose: daemon-cost.jsonl is
 * its own file, not DB-backed state. `db` is accepted (and unused) only to
 * keep the call signature uniform with its sibling diagnose subcommands for
 * CLI routing.
 *
 * "No data" (file missing, or present but with no parseable rows, or with
 * rows but none inside the window) is always reported as prose, never as a
 * table of zeros — a zeroed cost table reads as "the daemon is free", and
 * this outlet exists to give an honest answer to "what did it actually
 * spend". Lines that fail to JSON.parse are counted and reported, not
 * silently dropped.
 */
export function cmdDiagnoseCost(db, { days = 7, json = false } = {}) {
  const file = daemonCostFile();
  const base = { version: 1, kind: 'cost', days: Number(days), file };
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return finishCost({ ...base, status: 'no_data', available: false, no_data: true, reason: 'missing_file' }, json);
  }
  const rows = [];
  let unparseable = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      unparseable += 1;
    }
  }
  if (!rows.length) {
    return finishCost({
      ...base, status: 'no_data', available: false, no_data: true, reason: 'no_parseable_rows',
      unparseable_lines: unparseable, rows_on_disk: 0
    }, json);
  }
  const summary = summarizeDaemonCost(rows, Date.now(), days);
  if (summary.calls === 0) {
    return finishCost({
      ...base, status: 'no_data', available: false, no_data: true, reason: 'outside_window',
      unparseable_lines: unparseable, rows_on_disk: rows.length, window_days: summary.window_days
    }, json);
  }
  return finishCost({
    ...base, status: 'available', available: true, no_data: false,
    unparseable_lines: unparseable, rows_on_disk: rows.length, ...summary
  }, json);
}

function finishCost(result, json) {
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatDiagnoseCost(result));
  return result;
}

export function formatDiagnoseCost(result) {
  if (result.status === 'no_data') {
    const note = result.unparseable_lines ? ` (${result.unparseable_lines} unparseable line(s) skipped)` : '';
    if (result.reason === 'missing_file') return `no daemon-cost data yet (${result.file} not found)\n`;
    if (result.reason === 'no_parseable_rows') return `no daemon-cost data yet (${result.file} has no parseable rows${note})\n`;
    return `no daemon calls in the trailing ${result.window_days}d (${result.rows_on_disk} row(s) on disk, all outside the window)${note}\n`;
  }
  const unparseableNote = result.unparseable_lines ? ` (${result.unparseable_lines} unparseable line(s) skipped)` : '';
  const lines = [];
  lines.push(`Daemon cost — trailing ${result.window_days}d${unparseableNote}`);
  lines.push(`  calls: ${result.calls} (${result.unmeasured_calls} unmeasured)`);
  lines.push(`  failed_calls: ${result.failed_calls} (timed out or non-zero exit)`);
  lines.push(`  by task: ${Object.entries(result.calls_by_task).map(([task, n]) => `${task}=${n}`).join(', ')}`);
  lines.push(`  wall_clock_ms: p50=${result.wall_clock_ms.p50 ?? 'n/a'} p95=${result.wall_clock_ms.p95 ?? 'n/a'} max=${result.wall_clock_ms.max ?? 'n/a'}`);
  lines.push(`  tokens: input=${result.input_tokens ?? 'not measured'} output=${result.output_tokens ?? 'not measured'}`);
  lines.push(`  total_cost_usd: ${result.total_cost_usd == null ? 'not measured' : `$${result.total_cost_usd.toFixed(4)}`}`);
  return `${lines.join('\n')}\n`;
}
