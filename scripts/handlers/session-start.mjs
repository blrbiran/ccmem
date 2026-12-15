import { existsSync } from 'node:fs';

import { openDb } from '../lib/db.mjs';
import { loadConfig, replacementRecallEnabled } from '../lib/config.mjs';
import { getMode } from '../lib/mode.mjs';
import { resolveProjectKey } from '../lib/project-key.mjs';
import { writeRecentInjection } from '../lib/recent-injections.mjs';
import { attributionOf, storableAgent } from '../lib/agents.mjs';
import { runSessionStartMiniPrelude } from '../lib/tier15.mjs';
import { proposalNotice } from '../daemon/backend-state.mjs';
import { INJECTABLE_WHERE } from '../lib/injectable.mjs';
import { frozenError, frozenMetricFields, frozenNotice } from '../lib/hook-safety.mjs';
import {
  boundedInlineContext,
  buildStableSection,
  cleanupStaleContextFiles,
  contextFileName,
  getContextFilePath,
  selectStableRows,
  writeContextFile
} from '../lib/context-file.mjs';

const SHADOW_NOTICE = 'ccmem: mode=shadow (read-only diagnostic — no writes, no inject)\n';
const SCOPE_ISOLATION_NOTICE =
  'ccmem: WARNING — eval.disable_scope_isolation is ON. Cross-project memory isolation is DISABLED;\n'
  + 'ccmem: memories from every project on this machine are visible. Do not use on a real data root.\n';

// Compaction wording per calling agent: only Claude Code has /compact.
const COMPACTION_WORDING = {
  'claude-code': { after: 'each /compact', afterCap: 'After /compact' },
  codex: { after: 'context compaction', afterCap: 'After context compaction' },
  omp: { after: 'compaction', afterCap: 'After compaction' },
  pi: { after: 'compaction', afterCap: 'After compaction' }
};

/**
 * #568: the cached rendered_text, minus a stale blob. In legacy inline mode the cache is injected verbatim; an expired row
 * still named in member_ids must not reach the model. The blob is dropped whole only when a named id is a real row the
 * injectable predicate now excludes (expired/archived); an id with no memories row at all is left as recorded -- that is the
 * legacy cache shape, not evidence of expiry.
 */
function renderedLive(row, db) {
  const ids = parseMemberIds(row.member_ids);
  if (!ids.length) return row.rendered_text;
  const present = db.prepare('SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map((entry) => Number(entry.id));
  if (present.length === 0) return row.rendered_text;
  const live = new Set(db.prepare(`SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?)) ${INJECTABLE_WHERE}`).all(JSON.stringify(ids)).map((entry) => Number(entry.id)));
  return present.some((id) => !live.has(id)) ? '' : row.rendered_text;
}

export function buildReadInstruction(sessionId, agent = 'claude-code') {
  const fileName = contextFileName(sessionId);
  const wording = COMPACTION_WORDING[agent] ?? COMPACTION_WORDING['claude-code'];
  return [
    '## ccmem context',
    `Read \`.ccmem/${fileName}\` at session start and after ${wording.after}.`,
    `${wording.afterCap}, ALWAYS re-read regardless of compressed summary content.`,
    "Re-read if you haven't read it in the last 5 turns or when switching to a different task.",
    "Context is session-scoped; prioritize the user's current prompt over cached context.",
    'If file contains only "<!-- ccmem: no relevant memories -->" or is missing, proceed normally.'
  ].join('\n');
}

function parseMemberIds(memberIds) {
  try {
    const parsed = JSON.parse(memberIds ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function upsertSessionContext(db, sessionId, projectKey, agent) {
  if (!sessionId) {
    return;
  }

  db.prepare(
    `INSERT INTO session_context (
      session_id,
      project_key,
      tool_calls,
      message_count,
      duration_ms,
      last_seq,
      updated_at,
      agent
    ) VALUES (?, ?, 0, 0, 0, 0, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project_key = excluded.project_key,
      updated_at = excluded.updated_at,
      agent = excluded.agent`
  ).run(sessionId, projectKey, Date.now(), agent);
}

export async function handleSessionStart(hookData) {
  const agent = hookData.ccmem_agent ?? 'claude-code';
  // #577: what the rows record; NULL for an unrecognised --agent, and only a CHECK-admitted value in recent_injections.
  const attribution = attributionOf(hookData);
  // Spec 2026-12-03-read-on-pending-migration-design.md §3.2: with only additive migrations pending the store is read
  // as it is, on a read-only connection ("frozen"); every write below is skipped and the person is told.
  const db = openDb({ readStale: true });
  const frozen = db.pendingMigration !== undefined;

  try {
    const mode = getMode(db);
    if (mode === 'off') {
      return { additionalContext: '' };
    }

    const projectKey = resolveProjectKey(hookData.cwd);
    // Hoisted from further down (was only reached on the active/non-shadow
    // path) so the scope-isolation switch can gate the SELECT below. This
    // crosses the `mode === 'shadow'` early return: shadow mode now calls
    // loadConfig() too, and a malformed config.json will throw ConfigError
    // here. That is accepted deliberately (design §4.4-1) — a config broken
    // enough to throw already fails every non-shadow session, and shadow
    // mode silently succeeding on a broken config is itself a silent
    // failure. Do not wrap this in try/catch.
    const config = loadConfig();
    const replace = replacementRecallEnabled(config,mode);
    const disableScopeIsolation = !replace && config?.eval?.disable_scope_isolation === true;
    const useFileBased = config.injection?.file_based !== false;
    
// #453: the capped stable section goes into additionalContext instead of a read instruction.
    // Off by default; see docs/superpowers/specs/2026-11-25-bounded-inline-injection-design.md.
    const inlineBounded = useFileBased && config.injection?.inline_bounded === true;
    const scopeClause = disableScopeIsolation ? '' : "WHERE scope = 'global' OR scope = ?";
    const scopeParams = disableScopeIsolation ? [] : [`project:${projectKey}`];
    // File-based (default): the stable rules go into the context file, ranked
    // and bounded (spec §5.2). Legacy inline path: the whole rendered cache.
    const stableRows = useFileBased || replace ? selectStableRows(db, projectKey, { disableScopeIsolation, strictScope:replace }) : [];
    const rows = useFileBased || replace ? [] : db.prepare(
      `SELECT rendered_text, member_ids
       FROM injection_cache
       ${scopeClause}
       ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, scope`
    ).all(...scopeParams);
    if (disableScopeIsolation) {
      // Fires iff the cross-project query above actually ran: `mode === 'off'`
      // already returned before this point (silent, correctly), and
      // `mode === 'shadow'` returns AFTER this point (below), so it still
      // warns — the query really did read across projects even though
      // shadow mode discards the result.
      process.stderr.write(SCOPE_ISOLATION_NOTICE);
    }
    // #568: rendered_text is stale until the next cache rebuild, so the legacy inline path filters the ids it names through
    // the same predicate the writers use; an expired row is not injected here either.
    const replacementStable = replace && !useFileBased ? buildStableSection(projectKey,stableRows) : null;
    const stableContext = useFileBased ? '' : (replacementStable?.text ?? rows.map((row) => renderedLive(row, db)).filter(Boolean).join('\n\n'));

    if (mode === 'shadow') {
      process.stderr.write(SHADOW_NOTICE);
      return { additionalContext: '' };
    }

    if (!replace && !frozen) upsertSessionContext(db, hookData.session_id, projectKey, attribution);

    let notice = null;
    let inlineStable = '';
    let injectedIds = [];
    if (useFileBased) {
      cleanupStaleContextFiles(hookData.cwd, hookData.session_id);
      // A backend switch waiting for the human's approval leads the file: the
      // daemon is headless, so this is where the ask gets seen (spec §5.5).
      try {
        notice = proposalNotice(db);
      } catch (error) {
        // Spec §2.2 (review R-S1): while frozen a SQLite error is the pending migration's, not a lookup to shrug off.
        if (frozen && error?.errcode !== undefined) throw error;
        process.stderr.write(`ccmem: llm proposal lookup failed (${error.message})\n`);
      }
      // An existing file is rewritten even when both are empty, so a notice
      // the human already answered does not linger in it.
      if (stableRows.length || notice || existsSync(getContextFilePath(hookData.cwd, hookData.session_id))) {
        try {
          const result = writeContextFile(hookData.cwd, [], hookData.session_id, frozen ? null : db, { stableRows, projectKey, notice });
          injectedIds = result.stableIds;
          inlineStable = result.stableText;
        } catch (error) {
          process.stderr.write(`ccmem: context file write failed (${error.message})\n`);
        }
      }
    } else if (stableContext) {
      injectedIds = replacementStable?.ids ?? [...new Set(rows.flatMap((row) => parseMemberIds(row.member_ids)))];
    }

    // A successful bounded-inline start supersedes the prior receipt even when empty.
    const recordStart = () => {
      if (hookData.session_id && !disableScopeIsolation && (injectedIds.length || (replace && inlineBounded))) {
        writeRecentInjection(db, hookData.session_id, 0, 'session_start', injectedIds, null, storableAgent(attribution));
      }
    };
    if (!frozen) {
      if (replace) {
        try {
          recordStart();
          upsertSessionContext(db,hookData.session_id,projectKey,attribution);
        } catch {
          process.stderr.write('ccmem: replacement session bookkeeping unavailable\n');
        }
      } else {
        recordStart();
      }
      try {
        runSessionStartMiniPrelude(db);
      } catch {}
    }

    // File-based: the conversation gets the short, fixed read instruction
    // only, identical on every call of a session (stable cache prefix).
    // While a backend switch waits for approval, its one line rides along:
    // the read instruction then changes only for as long as the question is
    // open.
    const additionalContext = useFileBased
      ? [buildReadInstruction(hookData.session_id, agent), notice].filter(Boolean).join('\n')
      : stableContext;
    const frozenFields = frozen ? { _systemMessage: frozenNotice(db.pendingMigration), _metricFields: frozenMetricFields(db) } : {};
    if (inlineBounded) {
      return { additionalContext: boundedInlineContext([notice, inlineStable], additionalContext), ...frozenFields };
    }
    return { additionalContext, ...frozenFields };
  } catch (error) {
    throw await frozenError(db, error);
  } finally {
    db.close();
  }
}
