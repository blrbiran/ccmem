import { proposalNotice } from '../daemon/backend-state.mjs';
import { openDb, runInTransaction } from '../lib/db.mjs';
import { inferPositiveFeedback, inferPrevTurnOutcome } from '../lib/feedback.mjs';
import { loadConfig, replacementRecallEnabled } from '../lib/config.mjs';
import { boundedInlineContext, buildStableSection, clearContextFile, contextFileName, selectStableRows, writeContextFile } from '../lib/context-file.mjs';
import { frozenError, frozenMetricFields } from '../lib/hook-safety.mjs';
import { getMode } from '../lib/mode.mjs';
import { resolveProjectKey } from '../lib/project-key.mjs';
import { getNextPromptIdx, writeRecentInjection } from '../lib/recent-injections.mjs';
import { attributionOf, storableAgent } from '../lib/agents.mjs';
import { renderRetrievedBlock } from '../lib/render.mjs';
import { computeAhead, replayAhead, retrieveMemories } from '../lib/retrieval.mjs';
import { augmentApplicableRecall, retrieveWithIntent, selectTaskRecall } from '../lib/recall-intent.mjs';

const SHADOW_NOTICE = 'ccmem: mode=shadow (read-only diagnostic — no writes, no inject)\n';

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

function deliveredInlineStableIds(db, sessionId) {
  const delivered = db.prepare(`SELECT mem_ids FROM recent_injections
    WHERE session_id = ? AND inject_source = 'session_start' ORDER BY id DESC LIMIT 1`).get(sessionId ?? '');
  try {
    const ids = JSON.parse(delivered?.mem_ids ?? '[]');
    return new Set(Array.isArray(ids) ? ids : []);
  } catch {
    return new Set();
  }
}

function readReplacement(db, prompt, projectKey, {useFileBased, inlineBounded, sessionId, limit}) {
  db.exec('SAVEPOINT ccmem_replacement_read');
  try {
    const asOf = Date.now();
    const preparedStable = useFileBased
      ? buildStableSection(projectKey, selectStableRows(db, projectKey, {strictScope:true,asOf})) : undefined;
    const deliveredStableIds = inlineBounded ? deliveredInlineStableIds(db, sessionId) : null;
    const excludeIds = new Set(preparedStable?.ids.filter(id => deliveredStableIds === null || deliveredStableIds.has(id)));
    const rows = limit === 0 ? [] : selectTaskRecall(db, prompt, projectKey, {replacement:true, limit, excludeIds, asOf});
    return {rows, preparedStable, deliveredStableIds};
  } finally {
    db.exec('RELEASE ccmem_replacement_read');
  }
}

/** `deps.vectorIndex`: the warm service's resident vectors (spec 2026-12-09 §4); absent inline, where the scan runs. */
export async function handlePromptSubmit(hookData, deps = {}) {
  // Spec 2026-12-03-read-on-pending-migration-design.md §3.2: frozen = an additive migration is pending and this is a
  // read-only connection; the retrieval still runs, every write is skipped.
  const db = openDb({ readStale: true });
  const frozen = db.pendingMigration !== undefined;

  try {
    const mode = getMode(db);
    if (mode === 'off') {
      return { additionalContext: '' };
    }

    if (mode === 'shadow') {
      process.stderr.write(SHADOW_NOTICE);
      return { additionalContext: '' };
    }

    const config = loadConfig();
    const projectKey = resolveProjectKey(hookData.cwd);
    // #576: the agent at this write, for the injection and feedback rows and the metrics line (session_context is
    // last-writer-wins on a reused session, so it cannot answer this later).
    // #577: session_context takes the attribution as is (NULL for an unrecognised --agent); the two CHECKed columns
    // below take only a value their CHECK admits ('pi' since migration 024).
    const attribution = attributionOf(hookData);
    const agent = storableAgent(attribution);
    const replace = replacementRecallEnabled(config,mode);
    const disableScopeIsolation = !replace && config?.eval?.disable_scope_isolation === true;
    const useFileBased = config.injection?.file_based !== false;
    const inlineBounded = useFileBased && config.injection?.inline_bounded === true;
    const prompt = String(hookData.prompt ?? '');
    const limit = config.inject?.max_per_prompt;
    let replacement;
    let replacementFailure;
    let retrieval;
    let stableAhead = null;
    const observeTurn = () => {
      if (!hookData.session_id || frozen) return;
      inferPrevTurnOutcome(db, hookData.session_id, hookData.prompt ?? '');
      if (!replace && config.feedback?.l1_positive?.enabled !== false) {
        inferPositiveFeedback(db, hookData.session_id, hookData.prompt ?? '', retrieval.queryVec, retrieval.embeddingSig ?? null);
      }
    };

    if (replace) {
      try {
        replacement = readReplacement(db,prompt,projectKey,{useFileBased,inlineBounded,sessionId:hookData.session_id,
          limit:Number.isSafeInteger(limit) && limit >= 0 ? Math.min(limit,6) : 6});
      } catch (error) {
        replacementFailure = error;
      }
      if (replacement?.rows == null) process.stderr.write('ccmem: replacement recall unavailable\n');
      retrieval = {rows:replacement?.rows ?? [], retrievalPath:'applicable-replacement'};
    } else {
      if (!frozen) upsertSessionContext(db, hookData.session_id, projectKey, attribution);
      // Read while embedding is in flight; report errors at the original read position.
      const retrieve = config.retrieval?.intent?.enabled === true ? retrieveWithIntent : retrieveMemories;
      retrieval = await retrieve(db, prompt, projectKey, config, {
        relevanceFloor: true,
        shadowOr: config?.retrieval?.fts?.shadow_or === true,
        ...(deps.vectorIndex ? { vectorIndex: deps.vectorIndex } : {}),
        ...(useFileBased ? { whileEmbedding: () => { stableAhead = computeAhead(() => selectStableRows(db, projectKey, { disableScopeIsolation })); } } : {})
      });
      observeTurn();
    }

    const augmented = replace ? retrieval.rows : augmentApplicableRecall(db,prompt,projectKey,config,retrieval);
    const applicableId = augmented !== retrieval.rows ? augmented[0].id : null;
    const retrievedLimit = applicableId === null ? undefined : (config.inject?.max_per_prompt ?? 6);
    const rows = useFileBased || retrievedLimit === undefined ? augmented : augmented.slice(0,retrievedLimit);
    let contextFileWritten = false;
    let contextFileBytes = 0;
    let inlineRetrieved = '';
    let injectedRows = useFileBased ? [] : rows;

    if (useFileBased) {
      try {
        // The rewrite keeps the session's stable section; only when there is
        // neither stable nor retrieved content does the file get the sentinel.
        const stableRows = replace ? null : (stableAhead ? replayAhead(stableAhead) : selectStableRows(db, projectKey, { disableScopeIsolation }));
        const preparedStable = replacement?.preparedStable;
        // A backend switch waiting for approval stays at the top of the file
        // on every rewrite, not only the session-start one (spec §5.5).
        let notice = null;
        if (!replacementFailure) {
          try {
            notice = proposalNotice(db);
          } catch (error) {
            if (frozen && error?.errcode !== undefined) {
              if (replace) {
                try { clearContextFile(hookData.cwd,hookData.session_id); }
                catch { process.stderr.write('ccmem: replacement context clear failed\n'); }
              }
              throw error;
            }
            process.stderr.write(replace ? 'ccmem: llm proposal lookup unavailable\n' : `ccmem: llm proposal lookup failed (${error.message})\n`);
          }
        }
        if (rows.length || stableRows?.length || preparedStable?.ids.length || notice) {
          const deliveredStableIds = replace ? replacement.deliveredStableIds
            : inlineBounded ? deliveredInlineStableIds(db,hookData.session_id) : null;
          const result = writeContextFile(hookData.cwd, rows, hookData.session_id, frozen ? null : db, {
            stableRows, projectKey, notice, deliveredStableIds, retrievedLimit, preparedStable
          });
          contextFileWritten = result.written;
          contextFileBytes = result.bytes;
          inlineRetrieved = result.retrievedText;
          const delivered = new Set(result.retrievedIds);
          injectedRows = rows.filter((row) => delivered.has(row.id));
        } else {
          contextFileBytes = clearContextFile(hookData.cwd, hookData.session_id, frozen || replacementFailure ? null : db);
        }
      } catch (error) {
        // Spec §2.2 (review R-S1): logging a SQLite error here while frozen would leave the previous prompt's context
        // file in place as if it were this prompt's answer.
        if (frozen && error?.errcode !== undefined) throw error;
        process.stderr.write(`ccmem: context file write failed (${error.message})\n`);
        contextFileBytes = -1;
      }
    }

    if (replace && replacementFailure?.errcode !== undefined && frozen) throw replacementFailure;
    if (replace && !frozen && !replacementFailure) {
      // A stale/busy auxiliary write must not precede clearing the prior turn's file.
      try {
        upsertSessionContext(db,hookData.session_id,projectKey,attribution);
        observeTurn();
      } catch {
        process.stderr.write('ccmem: replacement recall bookkeeping unavailable\n');
      }
    }

    const recordInjection = () => {
      const injectedIds = injectedRows.map((row) => row.id);
      const promptIdx = getNextPromptIdx(db, hookData.session_id);
      writeRecentInjection(
        db,
        hookData.session_id,
        promptIdx,
        'user_prompt_submit',
        injectedIds,
        retrieval.timing
          ? injectedRows.filter((row) => row.id !== applicableId).map((row) => ({
              id: row.id,
              fts: Number((row.score?.fts ?? 0).toFixed(3)),
              jac: Number((row.score?.jaccard ?? 0).toFixed(3)),
              cos: Number((row.score?.semantic ?? 0).toFixed(3)),
              f: Number((row.score?.fused ?? 0).toFixed(3))
            }))
          : null,
        agent
      );
      db.prepare(
        `INSERT INTO memory_feedback (
          session_id,
          injection_source,
          injected_ids,
          outcome,
          agent,
          recorded_at
        ) VALUES (?, 'user_prompt_submit', ?, 'unknown', ?, ?)`
      ).run(hookData.session_id, JSON.stringify(injectedIds), agent, Date.now());
    };
    if (hookData.session_id && injectedRows.length && !disableScopeIsolation && !frozen) {
      if (replace) {
        try { runInTransaction(db,recordInjection); }
        catch { process.stderr.write('ccmem: replacement recall bookkeeping unavailable\n'); }
      } else {
        recordInjection();
      }
    }

    if (useFileBased) {
      process.stderr.write(`ccmem: RETRIEVE ${rows.length} mems → .ccmem/${contextFileName(hookData.session_id)}\n`);
    }

    const path = retrieval.retrievalPath ?? (retrieval.timing?.embedError ? 'B-fail' : (retrieval.timing ? 'A' : 'B-off'));
    const embedError = retrieval.timing?.embedError ?? null;
    const fallback = path === 'B-fail';

    const additionalContext = inlineBounded
      ? boundedInlineContext([inlineRetrieved], '')
      : (useFileBased ? '' : (rows.length ? renderRetrievedBlock(rows) : ''));

    return {
      additionalContext,
      _metricFields: {
        matched: Math.min(rows.length, retrievedLimit ?? rows.length),
        ...(replace ? { retrieval_replacement: replacement?.rows == null ? 'unavailable' : rows.length ? 'selected' : 'empty' } : {}),
        ...(replace && contextFileBytes < 0 ? { retrieval_replacement_delivery_failed:true } : {}),
        ...(applicableId !== null && injectedRows.some(row => row.id === applicableId) ? { retrieval_applicable_cue: true } : {}),
        retrieval_gated: retrieval.gated ?? null,
        fused_count: rows.filter((row) => row.score).length,
        cosine_contribution: retrieval.cosineContribution ?? null,
        retrieval_embed_ms: retrieval.timing?.embedMs ?? null,
        // Spec §11 A2: the reads made while the embedding was in flight (null when no request was made).
        retrieval_ahead_ms: retrieval.timing?.aheadMs ?? null,
        retrieval_db_ms: retrieval.timing?.dbReadMs ?? null,
        retrieval_cosine_ms: retrieval.timing?.cosineMs ?? null,
        // Concurrency spec §17 (round nine, review): the index listing's time, and whether it ran while the embedding was
        // in flight -- then retrieval_cosine_ms is the scoring alone and retrieval_db_ms ~0 (null on the inline scan).
        retrieval_list_ms: retrieval.timing?.listMs ?? null,
        service_vector_ahead: retrieval.timing?.vectorAhead ?? null,
        retrieval_pool: retrieval.timing?.candidatePool ?? null,
        // #584: the candidate set the fused score ranked (cosine top 2×limit ∪ FTS/LIKE).
        // Recorded so the diagnose readout's denominator is measured, not reconstructed.
        retrieval_candidates: retrieval.candidates ?? null,
        retrieval_stale_vecs: retrieval.timing?.retrieval_stale_vecs ?? null,
        prompt_chars: String(hookData.prompt ?? '').slice(0, 2000).length,
        retrieval_path: path,
        retrieval_embed_error: embedError,
        retrieval_fallback: fallback,
        context_file_written: useFileBased ? contextFileWritten : false,
        context_file_bytes: useFileBased ? contextFileBytes : null,
        additional_context_empty: inlineBounded ? additionalContext === '' : useFileBased,
        ...(retrieval.shadowOr ? { shadow_or: retrieval.shadowOr } : {}),
        ...frozenMetricFields(db)
      }
    };
  } catch (error) {
    throw await frozenError(db, error);
  } finally {
    db.close();
  }
}
