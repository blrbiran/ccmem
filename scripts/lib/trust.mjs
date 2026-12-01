import { writeAuditMany } from './audit.mjs';
import { loadConfig } from './config.mjs';

const DEFAULT_SOURCE_INITIAL_TRUST = {
  user_explicit: 0.9,
  cron_consolidated: 0.85,
  cerebrum_import: 0.8,
  tool_output: 0.7,
  auto_inferred: 0.5,
  external: 0.3
};

function sourceInitialTrust(cfg, source) {
  return cfg.trust?.sourceInitial?.[source]
    ?? DEFAULT_SOURCE_INITIAL_TRUST[source]
    ?? 0.5;
}

export function getSourceInitialTrust(source) {
  return sourceInitialTrust(loadConfig(), source);
}

function tagList(tags) {
  if (Array.isArray(tags)) {
    return tags.map(String);
  }
  try {
    const parsed = JSON.parse(tags ?? '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * #570: trust is a derived value -- a pure function of the row's source, its tags and config -- recomputed, never
 * accumulated. The caps come from the tags the write path adds (tier-3 quarantine / force-demote); an Orca correction
 * carries its own level. Feedback no longer moves it (it is recorded in memory_feedback only).
 * `tags` is an array or the stored JSON string.
 */
export function deriveTrust({ source, tags }, cfg = loadConfig()) {
  const list = tagList(tags);
  return Math.min(
    list.includes('orca-correction') ? 0.8 : sourceInitialTrust(cfg, source),
    list.includes('quarantine_at_write') ? 0.3 : 1,
    list.includes('dangerous_command') ? 0.6 : 1
  );
}

/**
 * #570: the daily invariant. Every row whose stored trust differs from deriveTrust is set to the derived value, in one
 * transaction, without touching updated_at (it drives candidate_expire -> archived; the audit row records when). One
 * `trust_rederived` audit per run with changes, `prev` mapping id -> old value; a run with nothing to change writes
 * nothing.
 */
export function rederiveTrust(db) {
  const cfg = loadConfig();
  const changed = [];
  for (const row of db.prepare('SELECT id, source, tags, trust_score, scope, project_key FROM memories').all()) {
    const derived = deriveTrust(row, cfg);
    if (Math.abs(Number(row.trust_score) - derived) > 1e-9) {
      changed.push({ ...row, derived });
    }
  }

  const projectKeys = new Set();
  let global = false;
  if (!changed.length) {
    return { changed: 0, projectKeys, global };
  }

  const update = db.prepare('UPDATE memories SET trust_score = ? WHERE id = ?');
  const prev = {};
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of changed) {
      update.run(row.derived, row.id);
      prev[row.id] = row.trust_score;
      if (row.scope === 'global') {
        global = true;
      } else if (row.project_key) {
        projectKeys.add(row.project_key);
      }
    }
    writeAuditMany(db, 'trust_rederived', changed.map((row) => row.id), { count: changed.length, prev });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { changed: changed.length, projectKeys, global };
}

/** #570: records the outcome against the feedback row only; memories rows are not touched. */
export function applyOutcomeToSubset(db, feedbackId, memIds, outcome, evidence = null) {
  const normalized = [...new Set((memIds ?? []).map((id) => Number(id)).filter(Number.isFinite))];
  if (!normalized.length) {
    return;
  }

  db.prepare(
    `UPDATE memory_feedback
     SET outcome = ?, evidence = ?, outcome_locked = 1
     WHERE id = ?`
  ).run(`${outcome}_partial`, evidence, feedbackId);
}
