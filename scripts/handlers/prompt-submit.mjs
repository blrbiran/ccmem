import { attributionOf, storableAgent } from '../lib/agents.mjs';
import { loadConfig } from '../lib/config.mjs';
import { deliverToPrompt, openForDelivery, recordSession } from '../lib/delivery.mjs';
import { frozenError, frozenMetricFields } from '../lib/hook-safety.mjs';
import { getMode } from '../lib/mode.mjs';
import { removeSessionContextFile } from '../lib/old-context-files.mjs';
import { resolveProjectKey } from '../lib/project-key.mjs';
import { QUERY_TEXT_MAX_CHARS, rankMemories } from '../lib/retrieval.mjs';
import { sessionOf } from '../lib/session-context.mjs';
import { personWords } from '../lib/transcripts/conversation.mjs';

const SHADOW_NOTICE = 'ccmem: mode=shadow (read-only diagnostic — no writes, no inject)\n';

/** `deps.vectorIndex`: the warm service's resident vectors; absent inline. `deps.live`: see runWithBudget. */
export async function handlePromptSubmit(hookData, { vectorIndex, live = () => true } = {}) {
  // Frozen = an additive migration is pending and this is a read-only connection: retrieval runs, every write is skipped
  // (spec 2026-12-03-read-on-pending-migration-design.md §3.2).
  const db = openForDelivery();
  const frozen = db.pendingMigration !== undefined;

  try {
    const mode = getMode(db);
    if (mode === 'shadow') process.stderr.write(SHADOW_NOTICE);
    if (mode === 'off' || mode === 'shadow') return { additionalContext: '' };

    const projectKey = resolveProjectKey(hookData.cwd);
    const sessionId = hookData.session_id;
    const attribution = attributionOf(hookData);
    const sessionError = frozen ? null : recordSession(db, sessionOf(hookData, projectKey, attribution));
    removeSessionContextFile(hookData.cwd, sessionId);

    // A background task's notice or another agent's message starts a turn too. Nobody asked anything, so nothing is
    // recalled, and nothing is recorded: the window counts a person's prompts.
    const prompt = personWords(hookData.prompt);
    if (prompt === null) return { additionalContext: '', _metricFields: { recall_skipped: 'not_a_person', ...frozenMetricFields(db) } };

    const config = loadConfig();
    const ranking = await rankMemories(db, prompt, projectKey, config, { vectorIndex });
    const delivery = deliverToPrompt(db, ranking, config, {
      sessionId,
      agent: storableAgent(attribution),
      record: Boolean(sessionId) && !frozen && config?.eval?.disable_scope_isolation !== true,
      live
    });
    const deliveryError = sessionError ?? delivery.error;
    const { timing } = ranking;
    const path = ranking.retrievalPath ?? 'none';

    return {
      additionalContext: delivery.text,
      _metricFields: {
        matched: delivery.rows.length,
        delivered_bytes: Buffer.byteLength(delivery.text),
        ...(deliveryError === undefined ? {} : { delivery_error: deliveryError }),
        // Rows above the minimum that this conversation already holds.
        retrieval_repeated: delivery.repeated,
        retrieval_gated: ranking.rows.length - delivery.relevant,
        retrieval_candidates: ranking.rows.length,
        retrieval_embed_ms: timing?.embedMs ?? null,
        // The reads made while the embedding was in flight (null when no request was made).
        retrieval_ahead_ms: timing?.aheadMs ?? null,
        retrieval_db_ms: timing?.dbReadMs ?? null,
        retrieval_cosine_ms: timing?.cosineMs ?? null,
        // The resident index's listing time, and whether it ran while the embedding was in flight.
        retrieval_list_ms: timing?.listMs ?? null,
        service_vector_ahead: timing?.vectorAhead ?? null,
        retrieval_pool: timing?.candidatePool ?? null,
        retrieval_stale_vecs: timing?.retrieval_stale_vecs ?? null,
        prompt_chars: Math.min(prompt.length, QUERY_TEXT_MAX_CHARS),
        retrieval_path: path,
        retrieval_embed_error: timing?.embedError ?? null,
        retrieval_fallback: path === 'B-fail',
        ...frozenMetricFields(db)
      }
    };
  } catch (error) {
    throw await frozenError(db, error);
  } finally {
    db.close();
  }
}
