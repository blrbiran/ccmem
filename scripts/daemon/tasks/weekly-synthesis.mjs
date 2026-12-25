import { isDeepStrictEqual } from 'node:util';
import { callClaudeP } from '../claude-p.mjs';
import { isRetryableTaskError, weeklyLeaseKey } from '../loop.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { prepareMemory, writePreparedMemory } from '../../lib/cmd/save.mjs';
import { runInTransaction } from '../../lib/db.mjs';
import { blobToVec, cosineSimilarity, vecToBlob } from '../../lib/embedding/cosine.mjs';
import { getProvider } from '../../lib/embedding/provider.mjs';
import { rebuildInjectionScope } from '../../lib/injection-cache.mjs';
import { flagForExpiryInTxn } from '../../lib/lifecycle.mjs';
import { injectableWhere } from '../../lib/injectable.mjs';
import { notRetrievalOnlySql } from '../../lib/retrieval-only.mjs';
import { parseRawLlmOutput } from '../../lib/llm-parse.mjs';
import { buildStaleCheckPrompt, STALE_CHECK_SCHEMA } from '../../lib/llm-prompts/stale-check.mjs';
import { buildSynthesisPromptV2, SYNTHESIS_V2_SCHEMA } from '../../lib/llm-prompts/weekly-synthesis-v2.mjs';
import { scoreSynthesisOutput, synthesisMaxChars } from '../../lib/synthesis-quality.mjs';
import { refineContentToLimit } from '../../lib/content-refiner.mjs';
import { markLeaseComplete } from '../../lib/task-runs.mjs';

function hasConfiguredClaudeBridge() {
  return typeof process.env.CCMEM_CLAUDE_P_COMMAND === 'string' || typeof process.env.CCMEM_CLAUDE_P_ARGS_JSON === 'string';
}

function shouldUseClaudeBridge(payload) {
  if (typeof payload.llm_output === 'string') {
    return true;
  }

  if (hasConfiguredClaudeBridge()) {
    return true;
  }

  return process.env.CCMEM_TEST_MODE !== '1';
}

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

const inScope = (scope) => scope === 'global' ? "scope = 'global'" : `project_key = ? AND ${notRetrievalOnlySql()}`;
const scopeParams = (scope) => scope === 'global' ? [] : [scope];

function selectSources(db, scope, tail, params) {
  return db.prepare(
    `SELECT id, type, content, consolidation_depth, created_at, last_touched_at, trust_score, embedding
     FROM memories
     WHERE ${inScope(scope)}
       AND type != 'consolidated'
       AND status = 'active'
       AND decay_status IN ('active', 'probation')
       ${tail}`
  ).all(...scopeParams(scope), ...params);
}

// Exported for its criterion (retrieval_only rows never enter a batch).
export function selectBatch(db, scope, limit) {
  return selectSources(db, scope, 'ORDER BY last_touched_at DESC, id DESC LIMIT ?', [limit]);
}

/** Those of `ids` that selectBatch could still select, in the order given. */
function selectByIds(db, scope, ids) {
  const rows = new Map(selectSources(db, scope, 'AND id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)]).map((row) => [row.id, row]));
  return ids.map((id) => rows.get(id)).filter(Boolean);
}

function loadExistingConsolidated(db, scope) {
  if (scope === 'global') {
    return db.prepare(
      `SELECT id, content, consolidation_depth, embedding
       FROM memories
       WHERE scope = 'global'
         AND type = 'consolidated'
         AND status = 'active'
         AND decay_status IN ('active', 'probation')
       ORDER BY last_touched_at DESC, id DESC
       LIMIT 50`
    ).all();
  }

  return db.prepare(
    `SELECT id, content, consolidation_depth, embedding
     FROM memories
     WHERE project_key = ?
       AND type = 'consolidated'
       AND status = 'active'
       AND decay_status IN ('active', 'probation')
     ORDER BY last_touched_at DESC, id DESC
     LIMIT 50`
  ).all(scope);
}

function normalizeSourceIds(value) {
  return Array.isArray(value) ? value.filter(Number.isInteger) : [];
}

function parseSynthesisVerdict(raw) {
  const parsed = parseRawLlmOutput(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !['merged_duplicates', 'synthesized'].some((key) => Array.isArray(parsed[key]))
    || ['merged_duplicates', 'synthesized'].some((key) => Object.hasOwn(parsed, key) && !Array.isArray(parsed[key]))) {
    throw new Error('invalid weekly synthesis verdict');
  }

  const mergedDuplicates = Array.isArray(parsed.merged_duplicates)
    ? parsed.merged_duplicates
      .map((item) => ({
        content: String(item?.content ?? ''),
        source_ids: normalizeSourceIds(item?.source_ids)
      }))
      .filter((item) => item.content.length > 0)
    : [];

  const synthesized = Array.isArray(parsed.synthesized)
    ? parsed.synthesized
      .map((item) => ({
        content: String(item?.content ?? ''),
        output_type: item?.output_type === 'rule' ? 'rule' : 'consolidated',
        source_ids: normalizeSourceIds(item?.source_ids),
        temporal_type: ['permanent', 'temporary', 'time-bound'].includes(item?.temporal_type) ? item.temporal_type : null,
        expires_in_days: Number.isInteger(item?.expires_in_days) ? item.expires_in_days : null
      }))
      .filter((item) => item.content.length > 0)
    : [];

  return {
    merged_duplicates: mergedDuplicates,
    synthesized
  };
}

function parseStaleVerdict(raw) {
  const parsed = parseRawLlmOutput(raw);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.stale_candidates)) {
    return { stale_candidates: [] };
  }

  return {
    stale_candidates: parsed.stale_candidates
      .map((item) => ({
        id: Number(item?.id),
        reason: item?.reason == null ? null : String(item.reason).slice(0, 200)
      }))
      .filter((item) => Number.isInteger(item.id))
  };
}

export function clusterBatchV2(batch, config) {
  const tightThreshold = Number(config.consolidation?.cluster_tight_threshold ?? 0.75);
  const looseThreshold = Number(config.consolidation?.cluster_loose_threshold ?? 0.5);
  const maxSize = Math.max(1, Number(config.consolidation?.maxClusterSize ?? 15));

  const withVec = batch.filter((memory) => memory.embedding);
  if (withVec.length < 2) {
    return batch.length ? [batch] : [];
  }

  const cosineMatrix = new Map();
  for (let i = 0; i < withVec.length; i += 1) {
    for (let j = i + 1; j < withVec.length; j += 1) {
      const sim = cosineSimilarity(blobToVec(withVec[i].embedding), blobToVec(withVec[j].embedding));
      cosineMatrix.set(`${withVec[i].id}_${withVec[j].id}`, sim);
      cosineMatrix.set(`${withVec[j].id}_${withVec[i].id}`, sim);
    }
  }

  const getCosine = (a, b) => cosineMatrix.get(`${a}_${b}`) ?? 0;
  const assigned = new Set();
  const clusters = [];
  const pairs = [...cosineMatrix.entries()]
    .filter(([key, value]) => {
      const [a, b] = key.split('_').map(Number);
      return a < b && value >= tightThreshold;
    })
    .map(([key, cosine]) => ({ ids: key.split('_').map(Number), cosine }))
    .sort((a, b) => b.cosine - a.cosine);

  for (const pair of pairs) {
    const [idA, idB] = pair.ids;
    const clusterA = clusters.findIndex((cluster) => cluster.some((memory) => memory.id === idA));
    const clusterB = clusters.findIndex((cluster) => cluster.some((memory) => memory.id === idB));

    if (clusterA === -1 && clusterB === -1) {
      clusters.push([
        withVec.find((memory) => memory.id === idA),
        withVec.find((memory) => memory.id === idB)
      ]);
      assigned.add(idA);
      assigned.add(idB);
    } else if (clusterA >= 0 && clusterB === -1) {
      if (clusters[clusterA].length < maxSize) {
        clusters[clusterA].push(withVec.find((memory) => memory.id === idB));
        assigned.add(idB);
      }
    } else if (clusterA === -1 && clusterB >= 0) {
      if (clusters[clusterB].length < maxSize) {
        clusters[clusterB].push(withVec.find((memory) => memory.id === idA));
        assigned.add(idA);
      }
    }
  }

  const unassigned = withVec.filter((memory) => !assigned.has(memory.id));
  for (const memory of unassigned) {
    let bestCluster = -1;
    let bestAvgCosine = 0;

    for (let index = 0; index < clusters.length; index += 1) {
      if (clusters[index].length >= maxSize) {
        continue;
      }

      const avgCosine = clusters[index].reduce((sum, row) => sum + getCosine(memory.id, row.id), 0) / clusters[index].length;
      if (avgCosine >= looseThreshold && avgCosine > bestAvgCosine) {
        bestAvgCosine = avgCosine;
        bestCluster = index;
      }
    }

    if (bestCluster >= 0) {
      clusters[bestCluster].push(memory);
    }
  }

  const assignedIds = new Set(clusters.flatMap((cluster) => cluster.map((memory) => memory.id)));
  const misc = batch.filter((memory) => !assignedIds.has(memory.id));
  const finalClusters = clusters.filter((cluster) => cluster.length > 0);
  if (misc.length > 0) {
    finalClusters.push(misc);
  }
  return finalClusters;
}

const sourceIdsOf = (ids, clusterIds) => [...new Set(ids.filter((id) => clusterIds.has(id)))];

async function prepareMergedDuplicates(db, scope, cluster, mergedDuplicates, clusterIds, fitToLimit, maxChars) {
  const prepared = [], claimed = new Set();
  const shown = new Map(cluster.map((row) => [row.id, row]));
  for (const merged of mergedDuplicates) {
    const sources = sourceIdsOf(merged.source_ids, clusterIds);
    if (sources.length < 2 || sources.some((id) => claimed.has(id))) continue;
    const content = await fitToLimit(merged.content, maxChars, sources, 'merged_duplicate');
    if (content == null) continue;
    const source = shown.get(sources[0]);
    try {
      // A merge replaces live rows in their own scope. A text needing quarantine or demotion cannot do that.
      const memory = prepareMemory({ cwd: process.cwd(), content, type: source.type, scope: scope === 'global' ? 'global' : 'project',
        projectKey: scope === 'global' ? null : scope, source: 'cron_consolidated', embedSync: false });
      if (memory.row.type !== source.type || memory.row.decay_status === 'quarantine' || JSON.parse(memory.row.tags).includes('dangerous_command')) {
        writeAudit(db, 'synthesis_quality_reject', null, { reason: 'merge_write_gate', source_ids: sources });
        continue;
      }
    } catch (error) {
      if (error.exitCode !== 64) throw error;
      writeAudit(db, 'synthesis_quality_reject', null, { reason: 'merge_write_gate', source_ids: sources });
      continue;
    }
    prepared.push({ sources, content });
    for (const id of sources) claimed.add(id);
  }
  return prepared;
}

function writeMergedDuplicate(db, { sources, content }, byId, columns, insert) {
  const keepId = sources[0], sourceRows = sources.map((id) => byId.get(id));
  const keep = byId.get(keepId);
  const now = Date.now();
  const version = Math.max(...sourceRows.map((row) => Number(row.version ?? 1))) + 1;
  const roots = sourceRows.map((row) => {
    const id = Number(row.root_id ?? row.id);
    const root = id === Number(row.id)
      ? row
      : db.prepare('SELECT created_at FROM memories WHERE id = ?').get(id);
    return { id, createdAt: Number(root?.created_at ?? row.created_at) };
  }).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const versionRow = {
    ...keep,
    content,
    status: 'active',
    last_touched_at: now,
    created_at: now,
    updated_at: now,
    version,
    root_id: roots[0].id,
    parent_id: keepId,
    superseded_by: null
  };
  const insertedId = Number(insert.run(...columns.map((name) => versionRow[name] ?? null)).lastInsertRowid);

  const supersede = db.prepare(
    `UPDATE memories
     SET status = 'superseded', superseded_by = ?, updated_at = ?
     WHERE id = ? AND status = 'active'`
  );
  for (const sourceId of sources) {
    if (Number(supersede.run(insertedId, now, sourceId).changes) !== 1) {
      throw new Error(`weekly synthesis source changed during merge: ${sourceId}`);
    }
  }

  writeAudit(db, 'synthesis_dedup_merged', insertedId, {
    source_ids: sources,
    superseded_ids: sources,
    parent_id: keepId,
    root_id: roots[0].id,
    version,
    merged_content_excerpt: content.slice(0, 80)
  });
  return insertedId;
}

// A verdict is about the rows that were shown, not the next compatible selection.
function sourceRowsForCommit(db, scope, cluster) {
  const ids = cluster.map((m) => m.id);
  const scopeSql = scope === 'global' ? "scope = 'global'" : "scope = 'project' AND project_key = ?";
  const rows = db.prepare(`SELECT * FROM memories WHERE id IN (${ids.map(() => '?').join(', ')})
    AND ${scopeSql} AND status = 'active' AND decay_status IN ('active', 'probation')
    ${scope === 'global' ? '' : `AND ${notRetrievalOnlySql()}`}`).all(...ids, ...(scope === 'global' ? [] : [scope]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (cluster.some((entry) => {
    const now = byId.get(entry.id);
    return !now || Object.keys(entry).some((key) => !isDeepStrictEqual(entry[key], now[key]));
  })) throw new Error('weekly synthesis source changed during preparation');
  return byId;
}

function commitCluster(db, scope, cluster, merges, outputs) {
  return runInTransaction(db, () => {
    const byId = sourceRowsForCommit(db, scope, cluster);
    const changedScopes = new Set();
    if (merges.length > 0) {
      const columns = db.prepare('PRAGMA table_info(memories)').all().map((column) => column.name).filter((name) => name !== 'id');
      const insert = db.prepare(`INSERT INTO memories (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const merge of merges) writeMergedDuplicate(db, merge, byId, columns, insert);
      changedScopes.add(scope === 'global' ? null : scope);
    }
    const written = outputs.map(({ memory, sourceIds }) => {
      const originParents = JSON.stringify(sourceIds);
      const result = writePreparedMemory(db, memory, null, { refreshCache: false, originParents });
      writeAudit(db, 'synthesis_output_written', result.id, { source_ids: sourceIds });
      if (db.prepare(`SELECT id FROM memories WHERE id = ? ${injectableWhere()}`).get(result.id)) {
        changedScopes.add(result.scope === 'global' ? null : result.project_key);
      }
      return { id: result.id, content: memory.row.content, consolidation_depth: memory.row.consolidation_depth, embedding: memory.row.embedding };
    });
    for (const target of changedScopes) rebuildInjectionScope(db, target);
    return written;
  });
}

async function maybeEmbedSynthesis(provider, cfg, content) {
  if (!provider || !content) {
    return { vec: null, blob: null };
  }

  const [vec] = await provider.embed([content], cfg);
  return {
    vec: vec ?? null,
    blob: vec ? vecToBlob(vec) : null
  };
}

async function prepareSynthesized(db, scope, cluster, clusterIds, synthesized, existing, provider, cfg, fitToLimit) {
  const outputs = [], compared = [...existing];
  let proposed = 0;
  let rejected = 0;
  let firstOutputType = null;
  const duplicateThreshold = Number(cfg.consolidation?.quality?.cosine_dup_threshold ?? 0.9);

  for (const item of synthesized) {
    proposed += 1;
    if (!firstOutputType) {
      firstOutputType = item.output_type;
    }

    const content = await fitToLimit(item.content, synthesisMaxChars(item.output_type), item.source_ids, 'synthesized');
    if (content == null) {
      rejected += 1;
      continue;
    }
    item.content = content;

    const quality = scoreSynthesisOutput(db, item, cluster);
    if (!quality.pass) {
      rejected += 1;
      writeAudit(db, 'synthesis_quality_reject', null, {
        reason: quality.reason,
        proposed_content_excerpt: item.content?.slice(0, 80),
        score: quality.score
      });
      continue;
    }

    const sourceIds = sourceIdsOf(item.source_ids, clusterIds);
    let embedded = { vec: null, blob: null };

    if (provider && item.content) {
      try {
        embedded = await maybeEmbedSynthesis(provider, cfg, item.content);
        for (const existingMemory of compared) {
          if (!existingMemory.embedding || !embedded.vec) {
            continue;
          }
          const sim = cosineSimilarity(embedded.vec, blobToVec(existingMemory.embedding));
          if (sim > duplicateThreshold) {
            rejected += 1;
            writeAudit(db, 'synthesis_quality_reject', null, {
              reason: 'cosine_dup',
              proposed_content_excerpt: item.content.slice(0, 80),
              existing_id: existingMemory.id,
              cosine: sim
            });
            embedded = { vec: null, blob: null, rejected: true };
            break;
          }
        }
      } catch (error) {
        writeAudit(db, 'embedding_api_error', null, {
          provider: provider.modelId ?? 'unknown',
          error: String(error?.message ?? error).slice(0, 200),
          retry_eligible: /429|timeout|rate limit/i.test(String(error?.message ?? error))
        });
      }
    }

    if (embedded.rejected) {
      continue;
    }

    const newDepth = Math.max(...cluster.map((memory) => Number(memory.consolidation_depth ?? 0)), 0) + 1;
    const memory = prepareMemory({
      cwd: process.cwd(),
      content: item.content,
      scope: scope === 'global' ? 'global' : 'project',
      projectKey: scope === 'global' ? null : scope,
      type: item.output_type,
      source: 'cron_consolidated',
      embedSync: false,
      embeddingBlob: embedded.blob,
      parentIds: sourceIds,
      consolidationDepth: newDepth,
      temporalType: item.temporal_type ?? null,
      // #568: the model's day count dates a time-bound row only; for any other type it means nothing.
      ...(item.temporal_type === 'time-bound' && item.expires_in_days != null ? { expiresInDays: item.expires_in_days } : {})
    });

    // Origin consensus still uses sourceIds, even when this effective type cannot store parent_ids.
    if (memory.row.type !== 'consolidated') memory.row.parent_ids = null;
    outputs.push({ memory, sourceIds });
    compared.unshift({ embedding: memory.row.embedding });
  }

  return { proposed, outputs, rejected, firstOutputType };
}

// Telemetry must not cost the week its retry: the failure being recorded is what decides that (spec 2026-12-25 D4).
function auditFailure(db, action, details) {
  try {
    writeAudit(db, action, null, details);
  } catch (error) {
    process.stderr.write(`ccmem: could not audit ${action} (${error?.message ?? error})\n`);
  }
}

const idsOf = (rows) => rows.map((row) => row.id);

/**
 * One scope of the week: `{ scope }`, not started, or what an earlier run left of it, `{ scope, clusters, stale }` in ids.
 * `left` is what this run leaves, in the order it should be asked, or null (spec 2026-12-25-weekly-synthesis-quota-retry).
 */
async function runScopeSynthesis(db, work, payload, cfg, provider, taskId) {
  const { scope } = work;
  const staleEnabled = cfg.consolidation?.stale_check_enabled !== false;
  let clusters, staleRows;
  if (work.clusters) {
    // The verdict must be about the rows as they are now. New rows wait for the next week.
    clusters = work.clusters.map((ids) => selectByIds(db, scope, ids));
    staleRows = staleEnabled ? selectByIds(db, scope, work.stale) : [];
  } else {
    const batch = selectBatch(db, scope, Number(cfg.consolidation?.weeklyMaxBatch ?? 50));
    clusters = clusterBatchV2(batch, cfg);
    staleRows = staleEnabled && batch.length >= 5 ? batch : [];
  }
  clusters = clusters.filter((cluster) => cluster.length >= 2);
  const existing = loadExistingConsolidated(db, scope);
  let llmCalls = 0;
  let synthProposed = 0;
  let synthAccepted = 0;
  let synthRejected = 0;
  let dedupMerged = 0;
  let staleFlagged = 0;
  let staleBatch = null;
  let firstOutputType = null;
  let mockConsumed = false;
  const failures = [], failedClusters = [];
  let unreached = [], staleLeft = [], exhausted = false;

  // Over-long LLM output is rewritten to the limit or rejected with its full
  // text audited; it is never sliced to fit, and a rejected merge supersedes
  // nothing (spec A2).
  const fitToLimit = async (content, maxChars, sourceIds, kind) => {
    const refined = await refineContentToLimit(content, {
      enabled: cfg.summarize?.content_refiner?.enabled !== false,
      maxChars,
      taskType: 'weekly_synthesis',
      mockOutputs: payload.refiner_llm_outputs
    });
    if (refined.ok) {
      return refined.content;
    }
    writeAudit(db, 'weekly_synthesis_refine_rejected', null, {
      kind,
      reason: refined.reason,
      content: refined.content,
      source_ids: sourceIds
    });
    return null;
  };

  for (const [index, cluster] of clusters.entries()) {
    // Returns whether the run is over: a used-up quota refuses every later call as well (D3).
    const failed = (error) => {
      failures.push(error);
      exhausted = error?.exhaustion != null;
      if (exhausted) unreached = clusters.slice(index);
      else failedClusters.push(cluster);
      auditFailure(db, 'weekly_synthesis_cluster_failed', { scope, cluster_size: cluster.length, error: String(error?.message ?? error).slice(0, 200) });
      return exhausted;
    };
    let raw = null;
    try {
      if (typeof payload.llm_output === 'string') {
        if (mockConsumed) {
          continue;
        }
        raw = payload.llm_output;
        mockConsumed = true;
      } else if (shouldUseClaudeBridge(payload)) {
        raw = await callClaudeP(buildSynthesisPromptV2(cluster, existing), {
          taskType: 'weekly_synthesis',
          jsonSchema: SYNTHESIS_V2_SCHEMA
        });
      } else continue;
      llmCalls += 1;
    } catch (error) {
      if (failed(error)) break;
      continue;
    }

    try {
      const verdict = parseSynthesisVerdict(raw);
      const clusterIds = new Set(cluster.map((row) => row.id));
      const merges = await prepareMergedDuplicates(db, scope, cluster, verdict.merged_duplicates, clusterIds, fitToLimit, Number(cfg.save?.max_chars_per_memory ?? 500));
      const prepared = await prepareSynthesized(db, scope, cluster, clusterIds, verdict.synthesized, existing, provider, cfg, fitToLimit);
      synthProposed += prepared.proposed;
      synthRejected += prepared.rejected;
      if (!firstOutputType) firstOutputType = prepared.firstOutputType;
      if (merges.length > 0 || prepared.outputs.length > 0) {
        const written = commitCluster(db, scope, cluster, merges, prepared.outputs);
        existing.unshift(...written.reverse());
        dedupMerged += merges.length;
        synthAccepted += written.length;
      }
    } catch (error) {
      if (failed(error)) break;
    }
  }

  if (exhausted) {
    staleLeft = staleRows;
  } else if (staleRows.length > 0) {
    try {
      const raw = await callClaudeP(buildStaleCheckPrompt(staleRows), {
        taskType: 'weekly_synthesis',
        jsonSchema: STALE_CHECK_SCHEMA,
        mockOutput: typeof payload.stale_llm_output === 'string' ? payload.stale_llm_output : undefined
      });
      llmCalls += 1;
      const verdict = parseStaleVerdict(raw);
      const failedIds = new Set(failedClusters.flatMap(idsOf));
      const eligible = new Map(staleRows.filter((memory) => !failedIds.has(memory.id)).map((memory) => [memory.id, memory]));
      const flagged = runInTransaction(db, () => {
        const unchanged = db.prepare(`SELECT 1 FROM memories
          WHERE id = ? AND status = 'active' AND decay_status = 'active' AND content = ? AND last_touched_at = ?
          AND ${scope === 'global' ? "scope = 'global'" : `scope = 'project' AND project_key = ? AND ${notRetrievalOnlySql()}`}`);
        const reasons = {};
        for (const { id, reason } of verdict.stale_candidates) {
          const source = eligible.get(id);
          if (source && unchanged.get(id, source.content, source.last_touched_at, ...(scope === 'global' ? [] : [scope]))) reasons[id] = reason ?? null;
        }
        const batch = flagForExpiryInTxn(db, {
          ids: Object.keys(reasons).map(Number),
          details: { cause: 'stale_check', task_id: taskId ?? null, scope, reasons }
        });
        if (batch.rows.length) rebuildInjectionScope(db, scope === 'global' ? null : scope);
        return batch;
      });
      staleFlagged = flagged.rows.length;
      staleBatch = flagged.auditId;
    } catch (error) {
      if (isRetryableTaskError(error)) {
        failures.push(error);
        staleLeft = staleRows;
        exhausted = error?.exhaustion != null;
      }
      auditFailure(db, 'weekly_synthesis_stale_check_failed', { scope, error: String(error?.message ?? error).slice(0, 200) });
    }
  }

  const leftClusters = [...unreached, ...failedClusters];

  return {
    llmCalls,
    synthProposed,
    synthAccepted,
    synthRejected,
    dedupMerged,
    staleFlagged,
    staleBatch,
    firstOutputType,
    hadClusterWork: clusters.length > 0,
    failures,
    failedClusters: failedClusters.length + (unreached.length > 0 ? 1 : 0),
    exhausted,
    left: leftClusters.length + staleLeft.length === 0 ? null : { scope, clusters: leftClusters.map(idsOf), stale: idsOf(staleLeft) }
  };
}

export async function runWeeklySynthesis(db, task) {
  const payload = JSON.parse(task.payload ?? '{}');
  const cfg = loadConfig();
  const scheduledFor = Number(task?.scheduled_for);
  const leaseKey = typeof payload.lease_key === 'string' && payload.lease_key
    ? payload.lease_key
    : weeklyLeaseKey(new Date(Number.isFinite(scheduledFor) ? scheduledFor : Date.now()));

  const provider = getProvider(cfg);
  if (provider) {
    try {
      await provider.load(cfg);
    } catch {
      // degrade without semantic help
    }
  }

  let llmCalls = 0;
  let synthProposed = 0;
  let synthAccepted = 0;
  let synthRejected = 0;
  let dedupMerged = 0;
  let staleFlagged = 0;
  const staleBatches = [];
  let firstOutputType = null;
  let hadClusterWork = false;

  const failures = [];
  let failedClusters = 0;
  const resumed = Array.isArray(payload.resume);
  const works = resumed ? payload.resume : ['global', ...projectScopes(db)].map((scope) => ({ scope }));
  // What this run leaves, scopes with nothing but failures last: what never works must not use up the quota first (D2).
  const left = [], leftFailed = [];
  for (const [index, work] of works.entries()) {
    const result = await runScopeSynthesis(db, work, payload, cfg, provider?.isLoaded?.() ? provider : null, task.id);
    llmCalls += result.llmCalls;
    synthProposed += result.synthProposed;
    synthAccepted += result.synthAccepted;
    synthRejected += result.synthRejected;
    dedupMerged += result.dedupMerged;
    staleFlagged += result.staleFlagged;
    if (result.staleBatch !== null) staleBatches.push(result.staleBatch);
    hadClusterWork = hadClusterWork || result.hadClusterWork;
    failures.push(...result.failures);
    failedClusters += result.failedClusters;
    if (result.left) (result.exhausted ? left : leftFailed).push(result.left);
    if (!firstOutputType && result.firstOutputType) {
      firstOutputType = result.firstOutputType;
    }
    if (result.exhausted) {
      left.push(...works.slice(index + 1));
      break;
    }
  }

  if (!hadClusterWork && !resumed && process.env.CCMEM_TEST_MODE === '1' && shouldUseClaudeBridge(payload)) {
    const raw = typeof payload.llm_output === 'string'
      ? payload.llm_output
      : await callClaudeP(buildSynthesisPromptV2([], []), {
          taskType: 'weekly_synthesis',
          jsonSchema: SYNTHESIS_V2_SCHEMA
        });
    const verdict = parseSynthesisVerdict(raw);
    llmCalls += 1;
    synthProposed += verdict.synthesized.length;
    if (!firstOutputType) {
      firstOutputType = verdict.synthesized[0]?.output_type ?? null;
    }
  }

  // One error speaks for the run: the one with the longest-lived retry (D4).
  const error = failures.find((failure) => failure?.exhaustion != null)
    ?? failures.find((failure) => failure?.backendUnavailable != null)
    ?? failures.find(isRetryableTaskError)
    ?? failures[0];
  const resume = failures.length > 0 && isRetryableTaskError(error) ? [...left, ...leftFailed] : [];
  const details = {
    task_id: task.id,
    item_count: synthProposed,
    first_output_type: firstOutputType,
    inserted_count: synthAccepted,
    llm_calls: llmCalls,
    synth_proposed: synthProposed,
    synth_accepted: synthAccepted,
    synth_rejected: synthRejected,
    dedup_merged: dedupMerged,
    stale_flagged: staleFlagged,
    stale_batches: staleBatches,
    ...(failedClusters === 0 ? {} : { failed_clusters: failedClusters }),
    ...(resumed ? { resumed: true } : {}),
    ...(resume.length === 0 ? {} : { left_over: resume.length })
  };
  if (failures.length > 0) {
    auditFailure(db, 'weekly_synthesis_run', details);
    if (resume.length > 0) error.retryPayload = { ...payload, lease_key: leaseKey, resume };
    throw error;
  }
  writeAudit(db, 'weekly_synthesis_run', null, details);
  markLeaseComplete(db, 'weekly_synthesis', leaseKey);
}
