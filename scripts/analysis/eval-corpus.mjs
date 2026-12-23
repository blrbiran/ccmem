#!/usr/bin/env node
/**
 * Evaluation corpus for Orca's two memory reads (the default run bundle against ranked task recall); the prompt hook has
 * its own, history-eval.mjs. Pooled model labels: spec docs/superpowers/specs/2026-12-02-eval-corpus-pooled-model-labels-
 * design.md, Revision 1.
 *
 *   build  --name <b> [--n 100] [--seed 20261202] [--orca-root ~/.orca]
 *                                                     every confirmed Orca goal + prompts from ~/.claude/projects, and a
 *                                                     read-only snapshot
 *   replay --name <b>                                 both arms on a fresh copy (no provider, no judge)
 *   judge  --name <b> --max-calls <n> [--max-cost-usd 15] [--model sonnet] [--dry-run]
 *   report --name <b> [--json]                        the verdict, by code
 *   smoke                                             real canary: does --safe-mode keep a --settings hook from firing
 *
 * Everything is written under CCMEM_EVAL_DIR (default ~/.claude/ccmem-eval/<name>/): directories 0700, files 0600.
 * Nothing here writes the production store or its config; the judge is the only network call.
 * Usage: node --experimental-sqlite scripts/analysis/eval-corpus.mjs <command> ...
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultDataRoot, getEvalDir } from '../lib/paths.mjs';

import { dedupe, readCandidates, readOrcaGoals, sampleCases } from './eval-corpus/cases.mjs';
import { buildSnapshot, ensurePrivateDir, resolveCaseProject, sha256File, writePrivate } from './eval-corpus/snapshot.mjs';

import { ARMS } from './eval-corpus/replay.mjs';

const argv = process.argv.slice(2);
const command = argv[0];
const opt = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
const SEEDS = [20261202, 20261203];

const evalDir = getEvalDir;
const bundleDirOf = () => {
  const name = opt('name');
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('usage: --name <bundle> (letters, digits, . _ -)');
  return path.join(evalDir(), name);
};
const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const writeJsonl = (file, rows) => writePrivate(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
const out = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);

async function build() {
  const bundleDir = bundleDirOf();
  const n = Number(opt('n', 100));
  const seed = Number(opt('seed', 20261202));
  const projectsDir = opt('projects', path.join(homedir(), '.claude', 'projects'));
  const sourceRoot = opt('source-root', defaultDataRoot());
  ensurePrivateDir(evalDir());

  const { candidates, skipped } = readCandidates(projectsDir);
  const { kept, exact, near } = dedupe(candidates);
  const asOf = Date.now();
  const snap = buildSnapshot({ sourceDbPath: path.join(sourceRoot, 'global.db'), sourceConfigPath: path.join(sourceRoot, 'config.json'), bundleDir, asOf });

  // Cases whose project cannot be resolved are dropped and the sample is redrawn without them.
  const { DatabaseSync } = await import('node:sqlite');
  const snapshotDb = new DatabaseSync(snap.snapshotPath, { readOnly: true });
  let pool = kept;
  let chosen = [];
  const dropped = [];
  for (;;) {
    const sample = sampleCases(pool, { n, seed });
    const resolved = [];
    const unresolved = new Set();
    for (const testCase of sample) {
      const project = resolveCaseProject(snapshotDb, testCase);
      if (project) resolved.push({ ...testCase, ...project });
      else unresolved.add(testCase.id);
    }
    if (unresolved.size === 0) { chosen = resolved; break; }
    dropped.push(...unresolved);
    pool = pool.filter((testCase) => !unresolved.has(testCase.id));
  }
  // Every resolvable confirmed Orca goal, then the transcript sample above as goal-shaped proxies.
  const orcaGoals = [];
  let orcaUnresolved = 0;
  for (const testCase of readOrcaGoals(opt('orca-root', path.join(homedir(), '.orca')))) {
    const project = testCase.cwd ? resolveCaseProject(snapshotDb, testCase) : null;
    if (project) orcaGoals.push({ ...testCase, ...project });
    else orcaUnresolved += 1;
  }
  snapshotDb.close();
  chosen = [...orcaGoals, ...chosen];

  writeJsonl(path.join(bundleDir, 'cases.jsonl'), chosen);
  const manifest = {
    version: 2, arms: ARMS, schemaVersion: snap.schemaVersion, asOf, seeds: { sample: seed, judge: SEEDS },
    files: { 'snapshot.db': sha256File(snap.snapshotPath), 'config.json': sha256File(snap.configPath), 'cases.jsonl': sha256File(path.join(bundleDir, 'cases.jsonl')) },
    counts: {
      candidates: candidates.length, skipped, exactDuplicates: exact, nearDuplicates: near, deduped: kept.length,
      droppedNoProject: dropped.length, real: chosen.length,
      realByScript: { cjk: chosen.filter((c) => c.script === 'cjk').length, latin: chosen.filter((c) => c.script === 'latin').length },
      projectKeySource: { 'session-memories': chosen.filter((c) => c.projectKeySource === 'session-memories').length, cwd: chosen.filter((c) => c.projectKeySource === 'cwd').length },
      expiredDropped: snap.expiredDropped,
      orcaGoals: orcaGoals.length, orcaGoalsUnresolved: orcaUnresolved
    }
  };
  writePrivate(path.join(bundleDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  out({ bundle: bundleDir, ...manifest.counts, schemaVersion: snap.schemaVersion });
}

const loadBundle = () => {
  const bundleDir = bundleDirOf();
  const manifest = JSON.parse(readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
  return { bundleDir, manifest, cases: readJsonl(path.join(bundleDir, 'cases.jsonl')) };
};

async function replay() {
  const { bundleDir, manifest, cases } = loadBundle();
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-replay-'));
  process.env.CCMEM_DATA_ROOT = dataRoot;
  try {
    const { replayBundle } = await import('./eval-corpus/replay.mjs');
    const rows = await replayBundle({ bundleDir, manifest, cases, dataRoot });
    writeJsonl(path.join(bundleDir, 'replay.jsonl'), rows);
    out({
      cases: rows.length, differing: rows.filter((r) => r.onlyA.length + r.onlyB.length > 0).length,
      rowsToJudge: rows.reduce((sum, r) => sum + r.onlyA.length + r.onlyB.length, 0),
      excludedRows: rows.reduce((sum, r) => sum + r.excluded.length, 0),
      paths: Object.fromEntries(['A', 'B'].map((arm) => [arm, rows.reduce((acc, r) => ({ ...acc, [r[`path${arm}`]]: (acc[r[`path${arm}`]] ?? 0) + 1 }), {})]))
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

async function judge() {
  const { bundleDir, cases } = loadBundle();
  const rows = readJsonl(path.join(bundleDir, 'replay.jsonl'));
  const { readMemories } = await import('./eval-corpus/replay.mjs');
  const { judgeAll, pendingBatches, readLabels, cacheKey } = await import('./eval-corpus/judge.mjs');
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const ids = [...new Set(rows.flatMap((r) => [...r.onlyA, ...r.onlyB]))];
  const memories = readMemories(path.join(bundleDir, 'snapshot.db'), ids);
  const work = rows.filter((r) => r.onlyA.length + r.onlyB.length > 0).map((r) => ({
    caseId: r.id, prompt: caseById.get(r.id).prompt,
    rows: [...r.onlyA, ...r.onlyB].map((id) => ({ memoryId: id, ...memories.get(id) }))
  }));
  const labelsFile = path.join(bundleDir, 'labels.jsonl');
  if (flag('dry-run')) {
    const cached = new Set(readLabels(labelsFile).map(cacheKey));
    out({ callsNeeded: pendingBatches(work, SEEDS, cached).length, cases: work.length, rows: ids.length });
    return;
  }
  const maxCalls = Number(opt('max-calls'));
  if (!Number.isFinite(maxCalls)) throw new Error('usage: judge --max-calls <n> (required)');
  const stats = await judgeAll({ work, seeds: SEEDS, labelsFile, maxCalls, maxCostUsd: Number(opt('max-cost-usd', 15)), model: opt('model', 'sonnet') });
  out(stats);
  if (stats.dataRootWrites.length > 0) throw new Error(`E_EVAL_JUDGE_ISOLATION: the judge wrote ${stats.dataRootWrites.join(', ')} into its CCMEM_DATA_ROOT`);
}

async function report() {
  const { bundleDir, cases } = loadBundle();
  const { decide } = await import('./eval-corpus/decide.mjs');
  const { readMemories } = await import('./eval-corpus/replay.mjs');
  const { readLabels, RUBRIC_SHA256 } = await import('./eval-corpus/judge.mjs');
  const rows = readJsonl(path.join(bundleDir, 'replay.jsonl'));
  const ids = [...new Set(rows.flatMap((r) => [...r.onlyA, ...r.onlyB]))];
  const labelRows = readLabels(path.join(bundleDir, 'labels.jsonl'));
  const result = decide({ replay: rows, cases, labelRows, seeds: SEEDS, rubricSha256: RUBRIC_SHA256, memories: readMemories(path.join(bundleDir, 'snapshot.db'), ids) });
  const models = [...new Set(labelRows.map((row) => row.model))].sort();
  const full = { header: `labels: model-judged (${models.join(', ') || 'none'}, rubric ${RUBRIC_SHA256.slice(0, 12)}), human-reviewed 0`, ...result };
  writePrivate(path.join(bundleDir, 'report.json'), `${JSON.stringify(full, null, 2)}\n`);
  if (flag('json')) { out(full); return; }
  out(full.header);
  out(`verdict: ${full.verdict}${full.reasons.length ? ` (${full.reasons.join('; ')})` : ''}`);
  out({ numbers: full.numbers, selfAgreement: full.selfAgreement, byClass: full.byClass, excludedRows: full.excludedRows, unjudged: full.unjudged.length, relevantDifferingRows: full.relevantDifferingRows });
  for (const row of full.flipRows) out(`  [${row.side}] case ${row.caseId} memory ${row.memoryId}\n    prompt: ${row.prompt}\n    memory: ${row.memory}\n    judge: ${row.reason}`);
}

/** Revision 1, MUST 11: the real binary, a canary hook via --settings, with and without --safe-mode. */
function smoke() {
  const work = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-smoke-'));
  const result = {};
  try {
    for (const arm of ['without', 'with']) {
      const canary = path.join(work, `canary-${arm}`);
      const settings = path.join(work, `settings-${arm}.json`);
      writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `/usr/bin/touch '${canary}'` }] }] } }));
      const root = path.join(work, `root-${arm}`);
      const cwd = path.join(work, `cwd-${arm}`);
      mkdirSync(root);
      mkdirSync(cwd);
      const args = ['-p', ...(arm === 'with' ? ['--safe-mode'] : []), '--no-session-persistence', '--tools', '', '--model', opt('model', 'sonnet'), '--settings', settings, '--output-format', 'json'];
      const env = { ...process.env, CCMEM_INTERNAL: '1', CCMEM_DATA_ROOT: root };
      delete env.CCMEM_CONFIG_PATH;
      const run = spawnSync(opt('claude', 'claude'), args, { cwd, env, input: 'Reply with the single word OK.', encoding: 'utf8', timeout: 180_000 });
      let cost = null;
      try { cost = JSON.parse(run.stdout).total_cost_usd ?? null; } catch { /* reported as null */ }
      result[arm] = { exit: run.status, canary: existsSync(canary), total_cost_usd: cost, rootEntries: existsSync(root) ? readdirSync(root) : [] };
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  result.verdict = !result.without.canary ? 'inconclusive (the hook did not fire without --safe-mode)'
    : result.with.canary ? 'FAIL (the hook fired under --safe-mode)' : 'pass';
  out(result);
  if (result.verdict !== 'pass') process.exitCode = 1;
}

const commands = { build, replay, judge, report, smoke };
Promise.resolve().then(() => {
  if (!commands[command]) {
    process.stderr.write('usage: eval-corpus.mjs build|replay|judge|report|smoke --name <bundle> ...\n');
    process.exit(2);
  }
  return commands[command]();
}).catch((error) => {
  process.stderr.write(`ccmem eval-corpus: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
