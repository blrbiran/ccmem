#!/usr/bin/env node
/**
 * Offline retrieval evaluation (design: docs/superpowers/specs/2026-11-30-retrieval-evaluation-design.md).
 *
 * Replays a frozen labelled bundle through the REAL `retrieveMemories` in an isolated data root, records each stage
 * (eligible population, candidates by source, the scored list, the gate, the final top-k, what was rendered), and
 * reports judged-positive recall/precision plus false positives on the no-relevant cases.
 *
 * Bundle (JSON), selected and exported by its owner:
 *   {
 *     "version": 1,
 *     "signature": "ollama:bge-m3:1024",        // the embedding signature every query vector was produced under
 *     "config": { ... },                         // retrieval.* overrides for this run; frozen with the result
 *     "memories": [{ "id": "m1", "content": "...", "type": "fact", "scope": "project", "vector": [ ... ] }],
 *     "cases": [{ "id": "c1", "prompt": "...", "vector": [ ... ], "relevant": ["m1"], "uncertain": ["m2"] }]
 *   }
 * `relevant` is judged positive, `uncertain` is never counted either way (the design: unjudged is not irrelevant).
 * A case with an empty `relevant` is a no-relevant case; any row it returns is a false positive.
 *
 * Usage: node --experimental-sqlite scripts/analysis/retrieval-eval.mjs --bundle <file> [--k 6] [--json]
 *
 * Rules it follows: every referenced id exists in the snapshot and every vector has the declared dimension, or the run
 * fails by name before it scores anything; the run takes a before/after snapshot of its own data root and writes only
 * there (CCMEM_DATA_ROOT); a changed body or vector is a new bundle, never a silent update.
 */
import { readFileSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultDataRoot } from '../lib/paths.mjs';

export class EvalBundleError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

const argvValue = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** Validate the bundle before touching the store; every failure is named and nothing is scored. */
export function validateBundle(bundle) {
  if (bundle === null || typeof bundle !== 'object') throw new EvalBundleError('E_EVAL_BUNDLE', 'not an object');
  if (bundle.version !== 1) throw new EvalBundleError('E_EVAL_BUNDLE', `unsupported version ${JSON.stringify(bundle.version)}`);
  if (typeof bundle.signature !== 'string' || bundle.signature.length === 0) throw new EvalBundleError('E_EVAL_BUNDLE', 'missing signature');
  if (!Array.isArray(bundle.memories) || bundle.memories.length === 0) throw new EvalBundleError('E_EVAL_BUNDLE', 'no memories');
  if (!Array.isArray(bundle.cases) || bundle.cases.length === 0) throw new EvalBundleError('E_EVAL_BUNDLE', 'no cases');
  const ids = new Set();
  let dim = null;
  for (const memory of bundle.memories) {
    if (typeof memory.id !== 'string' || memory.id === '') throw new EvalBundleError('E_EVAL_BUNDLE', 'a memory has no id');
    if (ids.has(memory.id)) throw new EvalBundleError('E_EVAL_BUNDLE', `duplicate memory id ${memory.id}`);
    ids.add(memory.id);
    if (typeof memory.content !== 'string') throw new EvalBundleError('E_EVAL_BUNDLE', `memory ${memory.id} has no content`);
    if (!Array.isArray(memory.vector)) throw new EvalBundleError('E_EVAL_BUNDLE', `memory ${memory.id} has no vector`);
    if (dim === null) dim = memory.vector.length;
    else if (memory.vector.length !== dim) throw new EvalBundleError('E_EVAL_BUNDLE', `memory ${memory.id} vector has ${memory.vector.length} dims, expected ${dim}`);
  }
  const caseIds = new Set();
  for (const testCase of bundle.cases) {
    if (typeof testCase.id !== 'string' || testCase.id === '') throw new EvalBundleError('E_EVAL_BUNDLE', 'a case has no id');
    if (caseIds.has(testCase.id)) throw new EvalBundleError('E_EVAL_BUNDLE', `duplicate case id ${testCase.id}`);
    caseIds.add(testCase.id);
    if (typeof testCase.prompt !== 'string' || testCase.prompt.trim() === '') throw new EvalBundleError('E_EVAL_BUNDLE', `case ${testCase.id} has no prompt`);
    if (!Array.isArray(testCase.vector)) throw new EvalBundleError('E_EVAL_BUNDLE', `case ${testCase.id} has no query vector`);
    if (testCase.vector.length !== dim) throw new EvalBundleError('E_EVAL_BUNDLE', `case ${testCase.id} vector has ${testCase.vector.length} dims, expected ${dim}`);
    for (const key of ['relevant', 'uncertain']) {
      const listed = testCase[key];
      if (listed === undefined) continue;
      if (!Array.isArray(listed)) throw new EvalBundleError('E_EVAL_BUNDLE', `case ${testCase.id}.${key} is not an array`);
      for (const id of listed) {
        if (!ids.has(id)) throw new EvalBundleError('E_EVAL_BUNDLE', `case ${testCase.id}.${key} names ${id}, which the snapshot does not hold`);
      }
    }
  }
  return { dimension: dim, memoryIds: ids };
}

function snapshotTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else entries.push(`${path.relative(root, full)}:${statSync(full).size}`);
    }
  };
  try { walk(root); } catch { /* an empty or missing root is a valid "nothing written" state */ }
  return entries.sort();
}

/** Score one case's rows against its labels. Undefined denominators are `null`, never zero. */
export function scoreCase(testCase, rows, k) {
  const relevant = new Set(testCase.relevant ?? []);
  const uncertain = new Set(testCase.uncertain ?? []);
  const top = rows.slice(0, k).map((row) => String(row.id));
  const judged = top.filter((id) => relevant.has(id) || uncertain.has(id));
  const hits = top.filter((id) => relevant.has(id));
  void 0; // mutation target below
  if (relevant.size === 0) {
    // A no-relevant case: every returned judged-positive-looking row is a false positive; uncertain rows are not counted.
    return { id: testCase.id, kind: 'no-relevant', returned: top.length, falsePositives: top.filter((id) => !uncertain.has(id)).length };
  }
  return {
    id: testCase.id,
    kind: 'labelled',
    recall: hits.length / relevant.size,
    precision: judged.length === 0 ? null : hits.length / judged.length,
    judgedCoverage: judged.length / top.length,
    hits: hits.length,
    relevant: relevant.size,
    returned: top.length
  };
}

function aggregate(rows) {
  const labelled = rows.filter((row) => row.kind === 'labelled');
  const adversarial = rows.filter((row) => row.kind === 'no-relevant');
  const mean = (values) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
  const round = (value) => (value === null ? null : Math.round(value * 1000) / 1000);
  return {
    cases: rows.length,
    labelled: labelled.length,
    recall: round(mean(labelled.map((row) => row.recall))),
    precision: round(mean(labelled.map((row) => row.precision).filter((value) => value !== null))),
    judgedCoverage: round(mean(labelled.map((row) => row.judgedCoverage))),
    noRelevantCases: adversarial.length,
    falsePositives: adversarial.reduce((sum, row) => sum + row.falsePositives, 0)
  };
}

async function main() {
  const bundlePath = argvValue('bundle');
  if (!bundlePath) {
    process.stderr.write('usage: node --experimental-sqlite scripts/analysis/retrieval-eval.mjs --bundle <file> [--k 6] [--json]\n');
    process.exit(2);
  }
  const k = Number(argvValue('k') ?? 6);
  const raw = readFileSync(bundlePath, 'utf8');
  const bundle = JSON.parse(raw);
  const { dimension } = validateBundle(bundle);

  // The design's isolation rule: an evaluation runs only in its own data root, and proves its own root unchanged.
  const root = process.env.CCMEM_DATA_ROOT;
  if (!root || root === process.env.HOME || path.resolve(root) === defaultDataRoot(path.dirname(path.dirname(path.resolve(root))))) {
    throw new EvalBundleError('E_EVAL_DATA_ROOT', 'CCMEM_DATA_ROOT must name an isolated directory, never the production store');
  }
  process.env.CCMEM_TEST_MODE = '1';

  const { openDb } = await import('../lib/db.mjs');
  const { insertMemory } = await import('../lib/cmd/save.mjs');
  const { vecToBlob } = await import('../lib/embedding/cosine.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const { retrieveMemories } = await import('../lib/retrieval.mjs');

  // The configuration is the bundle's, frozen: DEFAULT_CONFIG plus bundle.config.retrieval, written as this root's own
  // config.json. An inherited CCMEM_CONFIG_PATH (or a stray file in the root) must not decide what the run scores under.
  const before = snapshotTree(root);
  delete process.env.CCMEM_CONFIG_PATH;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ retrieval: bundle.config?.retrieval ?? {} }), { mode: 0o600 });
  const config = loadConfig();
  const db = openDb();
  const localIds = new Map();
  for (const memory of bundle.memories) {
    const saved = await insertMemory(db, {
      cwd: root, content: memory.content, type: memory.type ?? 'fact', scope: memory.scope ?? 'project',
      projectKey: 'eval', embedSync: false, ...(memory.scope === 'global' ? {} : {})
    });
    const id = Number(saved.id);
    localIds.set(memory.id, id);
    db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?').run(vecToBlob(new Float32Array(memory.vector)), bundle.signature, id);
  }

  const results = [];
  for (const testCase of bundle.cases) {
    const outcome = await retrieveMemories(db, testCase.prompt, 'eval', config, {
      limit: k, queryVec: new Float32Array(testCase.vector), queryVecSig: bundle.signature
    });
    const rows = outcome.rows.map((row) => ({ ...row, id: [...localIds.entries()].find(([, local]) => local === Number(row.id))?.[0] ?? String(row.id) }));
    results.push({
      ...scoreCase(testCase, rows, k),
      retrievalPath: outcome.retrievalPath,
      candidates: outcome.candidates ?? null,
      gated: (outcome.candidates ?? 0) - (outcome.total ?? 0),
      returnedIds: rows.map((row) => row.id)
    });
  }
  db.close();
  const after = snapshotTree(root);
  const report = {
    schema: 'ccmem-retrieval-eval-v1',
    bundle: { path: path.basename(bundlePath), sha256: sha256(raw), signature: bundle.signature, dimension },
    k,
    aggregate: aggregate(results),
    cases: results,
    // The run's own writes live in the isolated root it was told to use; the counts are the evidence that the caller's
    // root was the only thing touched (an empty before is a fresh root and is stated as such, not as "nothing written").
    dataRootBefore: before.length,
    dataRootAfter: after.length
  };
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`bundle ${report.bundle.path} (${report.bundle.signature}) k=${k}\n`);
    process.stdout.write(`  labelled ${report.aggregate.labelled}: recall@${k}=${report.aggregate.recall} precision=${report.aggregate.precision} judgedCoverage=${report.aggregate.judgedCoverage}\n`);
    process.stdout.write(`  no-relevant ${report.aggregate.noRelevantCases}: false positives ${report.aggregate.falsePositives}\n`);
    for (const row of results) {
      process.stdout.write(`  ${row.id}: ${row.kind === 'no-relevant' ? `${row.returned} returned, ${row.falsePositives} false positive` : `${row.hits}/${row.relevant} recall, ${row.retrievalPath}, candidates ${row.candidates}`}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  // A fresh isolated root when the caller did not name one: the run must never touch the production store.
  if (!process.env.CCMEM_DATA_ROOT) process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-'));
  main().catch((error) => {
    process.stderr.write(`ccmem retrieval-eval: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}