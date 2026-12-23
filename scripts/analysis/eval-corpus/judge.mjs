/**
 * Model-drafted relevance labels for the rows the two arms disagree on (spec 2026-12-02-eval-corpus-pooled-model-labels-
 * design.md §4 and Revision 1: R1.1, MUST 2, 8, 11; SUGGEST 13).
 *
 * The judge is `claude -p`, built by the daemon's own claude backend (argv, structured output, usage, exhaustion), run
 * isolated like every daemon call (backends/claude.mjs ISOLATION_ARGS: --safe-mode, no MCP, no session file, no tools), CCMEM_INTERNAL=1 and an empty temp
 * CCMEM_DATA_ROOT that must still be empty afterwards. It sees the prompt and the memories in a shuffled order under
 * neutral refs -- never which arm returned a row. Every row is judged under two seeds; labels are a cache keyed by
 * (case, memory, rubric, seed), so a rerun or a later arm judges only what is new.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { claudeBackend, ISOLATION_ARGS } from '../../daemon/backends/claude.mjs';
import { shuffled } from './cases.mjs';
import { writePrivate } from './snapshot.mjs';

const RUBRIC = [
  'You judge whether stored memories would help an AI coding agent answer a user prompt.',
  'For each memory give one label:',
  '- relevant: an agent answering this prompt would act better for having this memory in its context.',
  '- irrelevant: the memory would not help with this prompt (off-topic, or only shares words).',
  '- uncertain: it depends on context that is not in the prompt.',
  'relation: "direct" when the memory is about the prompt\'s own subject, "cross" when it helps through a related project',
  'or a general lesson, null when irrelevant.',
  'reason: one short sentence (at most 200 characters).',
  'Judge every memory independently; the order of the memories means nothing. Label every ref exactly once.'
].join('\n');

const LABEL_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          label: { type: 'string', enum: ['relevant', 'irrelevant', 'uncertain'] },
          relation: { type: ['string', 'null'], enum: ['direct', 'cross', null] },
          reason: { type: 'string', maxLength: 200 }
        },
        required: ['ref', 'label', 'relation', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['items'],
  additionalProperties: false
};

export const RUBRIC_SHA256 = createHash('sha256').update(`${RUBRIC}\n${JSON.stringify(LABEL_SCHEMA)}`).digest('hex');
// The daemon's own isolated argv (one list, backends/claude.mjs), spelled out so neither CCMEM_CLAUDE_P_ARGS_JSON nor
// configured per-task extra args can change what the judge runs; the model is the judge's own, never inherited.
export const JUDGE_ARGS = ['-p', ...ISOLATION_ARGS, '--model'];
const BATCH_MAX = 20;

export const cacheKey = (row) => `${row.caseId}|${row.memoryId}|${row.rubricSha256}|${row.seed}`;

export function readLabels(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** The text a judge call reads on stdin. */
function batchPrompt(prompt, memories) {
  const listed = memories.map((memory) => `[${memory.ref}] (${memory.type}, ${memory.scope}) ${memory.content}`).join('\n\n');
  return `${RUBRIC}\n\nUSER PROMPT:\n${prompt}\n\nMEMORIES:\n${listed}\n`;
}

/** argv + env of one judge call (the daemon backend decides command, structured-output args and output format). */
function buildJudgeInvocation(text, { model, command, dataRoot }) {
  const invocation = claudeBackend.buildInvocation(text, { jsonSchema: LABEL_SCHEMA, command, args: [...JUDGE_ARGS, model] });
  const env = { ...process.env, ...invocation.env, CCMEM_INTERNAL: '1', CCMEM_DATA_ROOT: dataRoot };
  delete env.CCMEM_CONFIG_PATH;
  return { ...invocation, env };
}

/** The labels of one result envelope, or `{ error }` when anything about it is not exactly what was asked. */
function parseJudgeResult(stdout, refs) {
  let envelope;
  try { envelope = JSON.parse(String(stdout ?? '').trim()); } catch { return { error: 'not-json' }; }
  const usage = claudeBackend.extractUsage({ stdout, outputFormat: 'json' });
  const model = envelope?.modelUsage && typeof envelope.modelUsage === 'object' ? Object.keys(envelope.modelUsage).sort().join(',') : null;
  const base = { costUsd: usage.total_cost_usd, model };
  if (envelope?.is_error === true) return { ...base, error: 'is-error' };
  const items = envelope?.structured_output?.items;
  if (!Array.isArray(items)) return { ...base, error: 'no-structured-output' };
  const byRef = new Map();
  for (const item of items) {
    if (!refs.includes(item?.ref) || byRef.has(item.ref) || !['relevant', 'irrelevant', 'uncertain'].includes(item.label)) return { ...base, error: 'malformed-item' };
    byRef.set(item.ref, { label: item.label, relation: item.relation ?? null, reason: String(item.reason ?? '').slice(0, 200) });
  }
  if (byRef.size !== refs.length) return { ...base, error: 'missing-item' };
  if (!model) return { ...base, error: 'no-model-id' };
  return { ...base, labels: byRef };
}

export function spawnCall(invocation, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, { cwd, env: invocation.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr: `${stderr}${error.message}` }); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.on('error', () => {});
    child.stdin.end(invocation.stdin);
  });
}

/**
 * The judge calls still needed: per seed, per case, the rows of `work` with no cached label, in batches of ≤ 20 shuffled
 * by the seed (a per-case derivation of it, so two cases never share an order by construction).
 */
export function pendingBatches(work, seeds, cachedKeys) {
  const batches = [];
  for (const seed of seeds) {
    for (const item of work) {
      const pending = item.rows.filter((row) => !cachedKeys.has(cacheKey({ caseId: item.caseId, memoryId: row.memoryId, rubricSha256: RUBRIC_SHA256, seed })));
      if (pending.length === 0) continue;
      const caseSeed = (seed ^ Number.parseInt(createHash('sha256').update(item.caseId).digest('hex').slice(0, 8), 16)) >>> 0;
      const order = shuffled([...pending].sort((a, b) => a.memoryId - b.memoryId), caseSeed);
      for (let at = 0; at < order.length; at += BATCH_MAX) {
        batches.push({ seed, caseId: item.caseId, prompt: item.prompt, rows: order.slice(at, at + BATCH_MAX), batchId: `${item.caseId}:${seed}:${at / BATCH_MAX}` });
      }
    }
  }
  return batches;
}

/**
 * Judge every pending batch. Refuses before any call when more than `maxCalls` would be needed; stops (leaving the rest
 * unjudged, never labelled irrelevant) when the summed tool-reported cost exceeds `maxCostUsd`, when a call reports no
 * cost (the cap could no longer be enforced), or when the backend says it is exhausted. Appends each label to `labelsFile`.
 */
export async function judgeAll({ work, seeds, labelsFile, maxCalls, maxCostUsd = Infinity, model = 'sonnet', command, concurrency = 4, timeoutMs = 300_000, call = spawnCall }) {
  const cached = readLabels(labelsFile);
  const cachedKeys = new Set(cached.map(cacheKey));
  const batches = pendingBatches(work, seeds, cachedKeys);
  const needed = batches.length;
  if (needed > maxCalls) {
    throw Object.assign(new Error(`E_EVAL_MAX_CALLS: ${needed} judge calls needed, --max-calls is ${maxCalls}; nothing was called`), { code: 'E_EVAL_MAX_CALLS' });
  }
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-judge-root-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-judge-cwd-'));
  const stats = { needed, calls: 0, retries: 0, costUsd: 0, costMissing: 0, failedBatches: [], stopped: null, models: new Set(), dataRootWrites: [] };
  let next = 0;
  const appendLabel = (row) => {
    const text = `${JSON.stringify(row)}\n`;
    if (existsSync(labelsFile)) appendFileSync(labelsFile, text);
    else writePrivate(labelsFile, text);
  };
  const runBatch = async (batch) => {
    const refs = batch.rows.map((_, index) => `m${index + 1}`);
    const text = batchPrompt(batch.prompt, batch.rows.map((row, index) => ({ ...row, ref: refs[index] })));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (stats.stopped) return;
      const invocation = buildJudgeInvocation(text, { model, command, dataRoot });
      const result = await call(invocation, cwd, timeoutMs);
      stats.calls += 1;
      if (attempt > 0) stats.retries += 1;
      const parsed = parseJudgeResult(result.stdout, refs);
      if (typeof parsed.costUsd === 'number') stats.costUsd += parsed.costUsd;
      else if (result.status === 0) { stats.costMissing += 1; stats.stopped = 'a call reported no total_cost_usd; the cost cap cannot be enforced'; }
      if (stats.costUsd > maxCostUsd) stats.stopped = `summed total_cost_usd ${stats.costUsd.toFixed(4)} exceeded ${maxCostUsd}`;
      const exhaustion = claudeBackend.classifyExhaustion({ stderr: result.stderr, stdout: result.stdout });
      if (exhaustion.exhausted) { stats.stopped = 'the claude backend reports a usage limit'; return; }
      if (parsed.labels) {
        stats.models.add(parsed.model);
        batch.rows.forEach((row, index) => {
          const label = parsed.labels.get(refs[index]);
          appendLabel({
            caseId: batch.caseId, memoryId: row.memoryId, seed: batch.seed, rubricSha256: RUBRIC_SHA256,
            labeler: 'model', model: parsed.model, batchId: batch.batchId, ...label
          });
        });
        return;
      }
      if (attempt === 1) stats.failedBatches.push({ batchId: batch.batchId, error: parsed.error ?? `exit ${result.status}` });
    }
  };
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < batches.length && !stats.stopped) {
      const batch = batches[next];
      next += 1;
      await runBatch(batch);
    }
  });
  try {
    await Promise.all(workers);
    stats.dataRootWrites = readdirSync(dataRoot);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  return { ...stats, models: [...stats.models].sort(), costUsd: Math.round(stats.costUsd * 1e6) / 1e6 };
}
