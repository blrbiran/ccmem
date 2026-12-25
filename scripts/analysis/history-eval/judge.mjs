/**
 * Set-level blind labels (spec: ccmem_paper 2026-12-23-historical-replay-evaluation-design.md §6.3). One call sees one
 * prompt and every memory any arm delivered for it, so duplicates and superseded facts can be told apart from merely
 * related ones. It never sees which arm delivered a row.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { claudeBackend, ISOLATION_ARGS } from '../../daemon/backends/claude.mjs';
import { shuffled } from './cases.mjs';
import { writePrivate } from './snapshot.mjs';

const RUBRIC = [
  'You judge whether stored memories would help an AI coding agent answer a user prompt.',
  'All memories below are candidates for the same prompt. For each one give:',
  'label:',
  '- relevant: an agent answering this prompt would act better for having this memory in its context.',
  '- irrelevant: it would not help with this prompt (off-topic, or only shares words, or is about another project only).',
  '- uncertain: it depends on context that is not in the prompt.',
  'duplicate_of: the ref of another memory in the list that states the same fact or advice, so that having both adds',
  'nothing; null otherwise. A shorter, longer or reworded version of the same statement is a duplicate.',
  'outdated: true only when a later-dated memory in the list shows that this one is no longer true. A restatement is a',
  'duplicate, never outdated. An old date alone is not a reason.',
  'The date is when the fact was first recorded; "same project", "other project" and "global" say where it was recorded.',
  'The order of the memories means nothing. Label every ref exactly once.'
].join('\n');

const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          label: { type: 'string', enum: ['relevant', 'irrelevant', 'uncertain'] },
          duplicate_of: { type: ['string', 'null'] },
          outdated: { type: 'boolean' }
        },
        required: ['ref', 'label', 'duplicate_of', 'outdated'],
        additionalProperties: false
      }
    }
  },
  required: ['items'],
  additionalProperties: false
};
export const RUBRIC_SHA256 = createHash('sha256').update(`${RUBRIC}\n${JSON.stringify(SCHEMA)}`).digest('hex');

// The daemon's own isolated argv (one list, backends/claude.mjs), spelled out so neither CCMEM_CLAUDE_P_ARGS_JSON nor
// configured per-task extra args can change what the judge runs; the model is the judge's own, never inherited.
const JUDGE_ARGS = ['-p', ...ISOLATION_ARGS, '--model'];

function spawnCall(invocation, cwd, timeoutMs) {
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

export const setHash = (ids) => createHash('sha256').update([...ids].sort((a, b) => a - b).join(',')).digest('hex').slice(0, 16);
const keyOf = (row) => [row.caseId, row.setHash, row.rubricSha256, row.seed, row.requested].join('|');

export function readJudgments(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

export function promptText(prompt, rows) {
  const listed = rows.map((row, index) => `[m${index + 1}] (${row.date}, ${row.where}) ${row.content}`).join('\n\n');
  return `${RUBRIC}\n\nUSER PROMPT:\n${prompt}\n\nMEMORIES:\n${listed}\n`;
}

function parse(stdout, rows) {
  let envelope;
  try { envelope = JSON.parse(String(stdout ?? '').trim()); } catch { return { error: 'not-json', costUsd: null }; }
  const costUsd = claudeBackend.extractUsage({ stdout, outputFormat: 'json' }).total_cost_usd ?? null;
  const items = envelope?.structured_output?.items;
  if (envelope?.is_error === true || !Array.isArray(items)) return { error: 'no-structured-output', costUsd };
  const idOf = new Map(rows.map((row, index) => [`m${index + 1}`, row.memoryId]));
  const labels = {};
  for (const item of items) {
    if (!idOf.has(item?.ref) || labels[idOf.get(item.ref)] || (item.duplicate_of !== null && !idOf.has(item.duplicate_of))) return { error: 'malformed-item', costUsd };
    labels[idOf.get(item.ref)] = { label: item.label, duplicateOf: item.duplicate_of === item.ref ? null : idOf.get(item.duplicate_of) ?? null, outdated: item.outdated === true };
  }
  if (Object.keys(labels).length !== rows.length) return { error: 'missing-item', costUsd };
  return { labels, costUsd, model: Object.keys(envelope.modelUsage ?? {}).sort().join(',') || null };
}

/**
 * Judge every (case, seed) without a cached result. `maxCostUsd` covers everything ever spent into `file`, failed calls
 * included, so rerunning cannot exceed it by more than the calls in flight. Stops on a call without a cost or a usage limit.
 */
export async function judgeSets({ work, seeds, file, model, maxCostUsd, concurrency = 3, timeoutMs = 300_000, command, call = spawnCall }) {
  const previous = readJudgments(file);
  const done = new Set(previous.filter((row) => row.labels).map(keyOf));
  const stats = { calls: 0, judged: 0, cached: 0, failed: 0, costUsd: previous.reduce((sum, row) => sum + (row.costUsd ?? 0), 0), stopped: null };
  const jobs = [];
  for (const seed of seeds) {
    for (const item of work) {
      const head = { caseId: item.caseId, setHash: setHash(item.rows.map((row) => row.memoryId)), rubricSha256: RUBRIC_SHA256, seed, requested: model };
      if (done.has(keyOf(head))) { stats.cached += 1; continue; }
      const order = (seed ^ Number.parseInt(createHash('sha256').update(item.caseId).digest('hex').slice(0, 8), 16)) >>> 0;
      jobs.push({ head, prompt: item.prompt, rows: shuffled([...item.rows].sort((a, b) => a.memoryId - b.memoryId), order) });
    }
  }
  const append = (row) => (existsSync(file) ? appendFileSync(file, `${JSON.stringify(row)}\n`) : writePrivate(file, `${JSON.stringify(row)}\n`));
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-judge-root-'));
  const run = async (job) => {
    for (let attempt = 0; attempt < 2 && !stats.stopped; attempt += 1) {
      const invocation = claudeBackend.buildInvocation(promptText(job.prompt, job.rows), { jsonSchema: SCHEMA, command, args: [...JUDGE_ARGS, model] });
      const env = { ...process.env, ...invocation.env, CCMEM_INTERNAL: '1', CCMEM_DATA_ROOT: dataRoot };
      delete env.CCMEM_CONFIG_PATH;
      const result = await call({ ...invocation, env }, dataRoot, timeoutMs);
      stats.calls += 1;
      if (claudeBackend.classifyExhaustion({ stderr: result.stderr, stdout: result.stdout }).exhausted) { stats.stopped = 'usage limit'; return; }
      const parsed = parse(result.stdout, job.rows);
      append({ ...job.head, ...parsed });
      if (parsed.costUsd === null) stats.stopped = 'a call reported no cost; the cap cannot be enforced';
      else stats.costUsd += parsed.costUsd;
      if (stats.costUsd >= maxCostUsd) stats.stopped = `cost cap ${maxCostUsd} USD reached`;
      if (parsed.labels) { stats.judged += 1; return; }
    }
    if (!stats.stopped) stats.failed += 1;
  };
  if (stats.costUsd >= maxCostUsd) stats.stopped = `cost cap ${maxCostUsd} USD reached`;
  let next = 0;
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < jobs.length && !stats.stopped) await run(jobs[next++]);
    }));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
  return { needed: jobs.length, ...stats };
}
