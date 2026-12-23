#!/usr/bin/env node
/**
 * Which governance stages help? Replays the owner's real prompts against the store as it stood when each was asked, with
 * one stage switched off at a time (spec: ccmem_paper docs/superpowers/specs/2026-12-23-historical-replay-evaluation-
 * design.md). Reads the production store read-only and only in `freeze`; writes only under CCMEM_EVAL_DIR (0700/0600).
 *
 *   freeze    --name <b>                    private copy of the store, prompts and credential-free config (skips what exists)
 *   build     --name <b>                    cases + query vectors + missing row vectors (local provider), no judge
 *   replay    --name <b> [--jobs 4]         every arm, each in its own process and scratch copy
 *   selfcheck --name <b>                    were delivered rows visible; does `full` find what production injected
 *   field     --name <b>                    what the deployment itself recorded: flow, use by age, cost, latency
 *   judge     --name <b> --max-cost-usd <n> [--model sonnet] [--limit <cases>] [--out judge.jsonl]
 *   sheet     --name <b> [--n 100]          human-sheet.html: an offline page for a person to label pairs blind
 *   report    --name <b> [--judge judge.jsonl] [--compare other.jsonl] [--human human.jsonl]
 *                                           aggregates only: no text, ids or project names
 */
import { spawn } from 'node:child_process';
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { defaultDataRoot, getEvalDir } from '../lib/paths.mjs';
import { dedupe, readCandidates, shuffled } from './eval-corpus/cases.mjs';
import { ensurePrivateDir, resolveCaseProject, stripSecrets, writePrivate } from './eval-corpus/snapshot.mjs';
import { fieldReport } from './history-eval/field.mjs';
import { judgeSets, readJudgments, RUBRIC_SHA256, setHash } from './history-eval/judge.mjs';
import { ARMS, readFacts, replayArm } from './history-eval/replay.mjs';
import { clusterBootstrap, holm, kappa, MARGIN, sameFactTable, scoreList, STAGE_ARMS, verdict } from './history-eval/score.mjs';
import { samplePairs, sheetHtml } from './history-eval/sheet.mjs';
import { intervalsFor, visibleAt } from './history-eval/visibility.mjs';

const [command, ...argv] = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const DAY = 86_400_000;
/** Prompts a project needs before its own direction is reported. */
const LARGE_PROJECT = 20;
const SEEDS = [20261202, 20261203];
const name = opt('name');
if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('usage: history-eval.mjs <freeze|build|replay|selfcheck|field|judge|sheet|report> --name <bundle>');
const dir = path.join(getEvalDir(), name);
const file = (entry) => path.join(dir, entry);
const readJsonl = (entry) => readFileSync(file(entry), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const readJson = (entry) => JSON.parse(readFileSync(file(entry), 'utf8'));
const out = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const round = (value, digits = 3) => Number(value.toFixed(digits));
const COMPARED = Object.keys(ARMS).filter((arm) => arm !== 'touched' && arm !== 'latest');

function freeze() {
  ensurePrivateDir(dir);
  const root = defaultDataRoot();
  if (!existsSync(file('source.db'))) {
    const store = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
    const umask = process.umask(0o077);
    try { store.exec(`VACUUM INTO '${file('source.db').replaceAll("'", "''")}'`); } finally { process.umask(umask); store.close(); }
    writePrivate(file('frozen_at_ms.txt'), `${Date.now()}\n`);
  }
  for (const entry of ['daemon-cost.jsonl', 'metrics.jsonl', 'metrics.jsonl.1']) if (!existsSync(file(entry)) && existsSync(path.join(root, entry))) writePrivate(file(entry), readFileSync(path.join(root, entry), 'utf8'));
  if (!existsSync(file('config.json'))) writePrivate(file('config.json'), `${JSON.stringify(stripSecrets(JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'))), null, 2)}\n`);
  if (!readdirSync(dir).some((entry) => /^candidates.*\.jsonl$/.test(entry))) writePrivate(file('candidates.jsonl'), jsonl(readCandidates(path.join(homedir(), '.claude', 'projects')).candidates));
  out({ files: readdirSync(dir).sort() });
}

async function build() {
  const frozenAt = Number(readFileSync(file('frozen_at_ms.txt'), 'utf8'));
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-history-build-'));
  process.env.CCMEM_DATA_ROOT = root;
  delete process.env.CCMEM_CONFIG_PATH;
  copyFileSync(file('config.json'), path.join(root, 'config.json'));
  copyFileSync(file('source.db'), file('work.db'), constants.COPYFILE_FICLONE);
  const db = new DatabaseSync(file('work.db'));
  try {
    const { loadConfig } = await import('../lib/config.mjs');
    const { getProvider } = await import('../lib/embedding/provider.mjs');
    const { currentEmbeddingSig } = await import('../lib/embedding/signature.mjs');
    const { vecToBlob } = await import('../lib/embedding/cosine.mjs');
    const { retrievalQueryText } = await import('../lib/retrieval.mjs');
    const config = loadConfig();
    const provider = getProvider(config);
    if (!provider) throw new Error('the frozen config has no embedding provider');
    await provider.load(config);
    const signature = currentEmbeddingSig(provider, config);
    const archiveWaitMs = Number(config.adaptive_decay?.candidate_expire_archive_days ?? 30) * DAY;

    const candidates = readdirSync(dir).filter((entry) => /^candidates.*\.jsonl$/.test(entry)).sort().flatMap(readJsonl);
    const { kept, exact, near } = dedupe(candidates);
    const cases = kept.map((row) => ({ ...row, askedAt: Date.parse(row.timestamp), ...resolveCaseProject(db, row) }))
      .filter((row) => row.projectKey && row.askedAt <= frozenAt);
    const embed = async (texts) => {
      const vectors = [];
      for (let at = 0; at < texts.length; at += 8) {
        vectors.push(...await provider.embed(texts.slice(at, at + 8), config));
        // The live hooks share this provider: leave it room between small batches.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return vectors;
    };
    (await embed(cases.map((row) => retrievalQueryText(row.prompt)))).forEach((vector, index) => { cases[index].vector = Array.from(vector); });

    // Rows retired before the current embedding model lack its vector; without one retrieval could never return them.
    const from = Math.min(...cases.map((row) => row.askedAt));
    const facts = readFacts(db, { frozenAt, archiveWaitMs });
    const wanted = new Set(Object.values(ARMS).flatMap(({ population }) => [...intervalsFor(facts, population)].filter(([, spans]) => spans.some((span) => span.to > from)).map(([id]) => id)));
    const missing = db.prepare('SELECT id, content FROM memories WHERE embedding IS NULL OR embedding_sig IS NOT ?').all(signature).filter((row) => wanted.has(row.id));
    const vectors = await embed(missing.map((row) => row.content));
    const save = db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?');
    db.exec('BEGIN');
    missing.forEach((row, index) => save.run(vecToBlob(new Float32Array(vectors[index])), signature, row.id));
    db.exec('COMMIT');
    db.exec('PRAGMA journal_mode = DELETE');

    writePrivate(file('cases.jsonl'), jsonl(cases));
    const counts = { candidates: candidates.length, exact, near, deduped: kept.length, cases: cases.length, sessions: new Set(cases.map((row) => row.sessionId)).size,
      projects: new Set(cases.map((row) => row.projectKey)).size, reembedded: missing.length, mixedProducts: facts.mixedProducts };
    writePrivate(file('manifest.json'), `${JSON.stringify({ frozenAt, archiveWaitMs, signature, expiryLiveAt: facts.expiryLiveAt, k: Number(config.inject?.max_per_prompt ?? 6), counts }, null, 2)}\n`);
    out(counts);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function arm() {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-history-arm-'));
  process.env.CCMEM_DATA_ROOT = root;
  try {
    writePrivate(file(`replay.${opt('arm')}.jsonl`), jsonl(await replayArm({ bundleDir: dir, manifest: readJson('manifest.json'), cases: readJsonl('cases.jsonl'), arm: opt('arm'), dataRoot: root })));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function replay() {
  const queue = Object.keys(ARMS);
  const failed = [];
  await Promise.all(Array.from({ length: Number(opt('jobs', 4)) }, async () => {
    while (queue.length) {
      const next = queue.shift();
      const status = await new Promise((resolve) => {
        spawn(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), 'arm', '--name', name, '--arm', next], { stdio: ['ignore', 'ignore', 'inherit'] }).on('close', resolve);
      });
      if (status !== 0) failed.push(next);
    }
  }));
  if (failed.length) throw new Error(`arms failed: ${failed.join(', ')}`);
  out(changes());
}

const loadArms = () => Object.fromEntries(Object.keys(ARMS).map((entry) => [entry, new Map(readJsonl(`replay.${entry}.jsonl`).map((row) => [row.id, row]))]));
function changes(cases, arms = loadArms()) {
  const wanted = cases && new Set(cases.map((row) => row.id));
  return Object.fromEntries(Object.entries(arms).map(([entry, rows]) => {
    const all = [...rows.values()].filter((row) => !wanted || wanted.has(row.id));
    const differs = all.filter((row) => { const base = new Set(arms.full.get(row.id).ids); return base.size !== row.ids.length || row.ids.some((id) => !base.has(id)); });
    return [entry, { prompts: all.length, changed: round(differs.length / all.length), delivered: round(all.reduce((sum, row) => sum + row.ids.length, 0) / all.length), chars: Math.round(all.reduce((sum, row) => sum + row.chars, 0) / all.length), empty: round(all.filter((row) => row.ids.length === 0).length / all.length) }];
  }));
}

function selfcheck() {
  const manifest = readJson('manifest.json');
  const db = new DatabaseSync(file('source.db'), { readOnly: true });
  try {
    const intervals = intervalsFor(readFacts(db, manifest));
    const logged = db.prepare("SELECT session_id, mem_ids, created_at FROM recent_injections WHERE inject_source = 'user_prompt_submit' ORDER BY created_at").all().map((row) => ({ ...row, ids: JSON.parse(row.mem_ids).map(Number) }));
    const delivered = logged.flatMap((row) => row.ids.map((id) => ({ id, ts: row.created_at })));
    const full = new Map(readJsonl('replay.full.jsonl').map((row) => [row.id, row]));
    const ownSession = db.prepare('SELECT session_id FROM memories WHERE id = ?');
    const byDay = {};
    for (const testCase of readJsonl('cases.jsonl')) {
      const gap = (row) => Math.abs(row.created_at - testCase.askedAt);
      const [hit] = logged.filter((row) => row.session_id === testCase.sessionId && gap(row) < 60_000).sort((a, b) => gap(a) - gap(b));
      if (!hit) continue;
      const ids = hit.ids.filter((id) => ownSession.get(id)?.session_id !== testCase.sessionId);
      const found = new Set(full.get(testCase.id).ids);
      const entry = (byDay[testCase.timestamp.slice(0, 10)] ??= { prompts: 0, logged: 0, found: 0 });
      entry.prompts += 1; entry.logged += ids.length; entry.found += ids.filter((id) => found.has(id)).length;
    }
    const total = Object.values(byDay).reduce((sum, row) => ({ prompts: sum.prompts + row.prompts, logged: sum.logged + row.logged, found: sum.found + row.found }), { prompts: 0, logged: 0, found: 0 });
    out({ deliveredIds: delivered.length, notVisible: delivered.filter(({ id, ts }) => !visibleAt(intervals, id, ts)).length, recall: round(total.found / Math.max(1, total.logged)), total, byDay });
  } finally {
    db.close();
  }
}

function field() {
  const manifest = readJson('manifest.json');
  const db = new DatabaseSync(file('source.db'), { readOnly: true });
  try {
    out(fieldReport({ db, facts: readFacts(db, manifest), frozenAt: manifest.frozenAt, costRows: readJsonl('daemon-cost.jsonl'), metricRows: ['metrics.jsonl.1', 'metrics.jsonl'].flatMap(readJsonl) }));
  } finally {
    db.close();
  }
}

const sampled = () => shuffled(readJsonl('cases.jsonl').sort((a, b) => a.id.localeCompare(b.id)), SEEDS[0]).slice(0, Number(opt('limit', Infinity)));

/** Per sampled prompt, every row any arm delivered, as the judge (or a person) sees it. */
function candidateSets() {
  const arms = loadArms();
  const db = new DatabaseSync(file('source.db'), { readOnly: true });
  const rowOf = db.prepare(`SELECT m.content, m.scope, m.project_key, COALESCE(r.created_at, m.created_at) AS recorded
    FROM memories m LEFT JOIN memories r ON r.id = m.root_id WHERE m.id = ?`);
  const work = sampled().map((testCase) => ({
    caseId: testCase.id, prompt: testCase.prompt,
    rows: [...new Set(COMPARED.flatMap((entry) => arms[entry].get(testCase.id).ids))].map((memoryId) => {
      const row = rowOf.get(memoryId);
      return { memoryId, content: row.content, date: new Date(row.recorded).toISOString().slice(0, 10), where: row.scope === 'global' ? 'global' : row.project_key === testCase.projectKey ? 'same project' : 'other project' };
    })
  })).filter((item) => item.rows.length);
  db.close();
  return work;
}

async function judge() {
  const maxCostUsd = Number(opt('max-cost-usd'));
  if (!(maxCostUsd > 0)) throw new Error('judge needs --max-cost-usd <n>');
  const work = candidateSets();
  const { needed, ...stats } = await judgeSets({ work, seeds: SEEDS, file: file(opt('out', 'judge.jsonl')), model: opt('model', 'sonnet'), maxCostUsd });
  out({ needed, meanSetSize: round(work.reduce((sum, item) => sum + item.rows.length, 0) / work.length, 1), ...stats, costUsd: round(stats.costUsd, 2) });
}

function sheet() {
  const pairs = samplePairs(candidateSets(), { n: Number(opt('n', 100)), seed: SEEDS[1] });
  writePrivate(file('human-sheet.html'), sheetHtml(pairs));
  out({ pairs: pairs.length, page: file('human-sheet.html'), next: `put the exported human.jsonl in the bundle, then: report --human human.jsonl` });
}

/** Labels of the candidate sets as they are now: a set changed by a later replay is judged again, never half-matched. */
const labelsBy = (entry, arms) => {
  const found = new Map();
  const models = new Set();
  for (const row of readJudgments(file(entry))) {
    const current = arms.full.has(row.caseId) && setHash(new Set(COMPARED.flatMap((arm) => arms[arm].get(row.caseId).ids)));
    if (!row.labels || row.rubricSha256 !== RUBRIC_SHA256 || row.setHash !== current) continue;
    models.add(row.requested);
    found.set(`${row.caseId}|${row.seed}`, row);
  }
  if (models.size > 1) throw new Error(`${entry} mixes judges: ${[...models].join(', ')}`);
  return found;
};
/** Share of equal labels and Cohen's kappa over relevant/not, for two maps of comparable judgments. */
function agreement(pairs) {
  let same = 0; let n = 0; const table = [[0, 0], [0, 0]];
  for (const [a, b] of pairs) for (const id of Object.keys(a)) {
    if (!b[id]) continue;
    n += 1; if (a[id].label === b[id].label) same += 1;
    table[a[id].label === 'relevant' ? 1 : 0][b[id].label === 'relevant' ? 1 : 0] += 1;
  }
  return { items: n, sameLabel: round(same / n), kappaRelevant: round(kappa(table)), kappaSameFact: round(kappa(sameFactTable(pairs))) };
}

function report() {
  const manifest = readJson('manifest.json');
  const arms = loadArms();
  const labels = labelsBy(opt('judge', 'judge.jsonl'), arms);
  const all = readJsonl('cases.jsonl');
  // A prompt for which no arm delivered anything needs no judge: every arm scores zero.
  const nothing = (id) => COMPARED.every((entry) => arms[entry].get(id).ids.length === 0);
  const cases = all.filter((row) => nothing(row.id) || SEEDS.every((seed) => labels.has(`${row.id}|${seed}`)));
  const keys = ['useful', 'wasted', 'uncertain', 'irrelevant', 'outdated', 'duplicate', 'nothingUseful'];
  const score = (entry, id) => {
    const { ids } = arms[entry].get(id);
    const scores = SEEDS.map((seed) => scoreList(ids, labels.get(`${id}|${seed}`)?.labels ?? {})).map((row) => ({ ...row, nothingUseful: Number(row.useful === 0) }));
    return Object.fromEntries(keys.map((key) => [key, scores.reduce((sum, row) => sum + row[key], 0) / scores.length]));
  };
  const table = Object.fromEntries(COMPARED.map((entry) => [entry, new Map(cases.map((row) => [row.id, score(entry, row.id)]))]));
  const mean = (list) => list.reduce((sum, value) => sum + value, 0) / Math.max(1, list.length);
  const changed = changes(cases, arms);
  const raw = {};
  for (const entry of COMPARED.slice(1)) {
    raw[entry] = Object.fromEntries(['useful', 'wasted'].map((key) => [key, clusterBootstrap(cases.map((row) => ({ cluster: row.sessionId ?? row.id, value: table[entry].get(row.id)[key] - table.full.get(row.id)[key] })), { seed: SEEDS[0] })]));
  }
  // Only prompts asked once the stage had acted at least once can differ; the whole set dilutes them.
  const facts = (() => { const db = new DatabaseSync(file('source.db'), { readOnly: true }); try { return readFacts(db, manifest); } finally { db.close(); } })();
  const exposedFrom = { 'no-merge': Math.min(...[...facts.products.keys()].map((id) => facts.byId.get(id).created_at)), 'no-aging': facts.expiryLiveAt };
  const largeProjects = [...Map.groupBy(cases, (row) => row.projectKey).values()].filter((rows) => rows.length >= LARGE_PROJECT);
  const compare = (entry, rows) => ({ prompts: rows.length, ...Object.fromEntries(['useful', 'wasted'].map((key) => {
    const { mean: diff, ci95, ci90 } = clusterBootstrap(rows.map((row) => ({ cluster: row.sessionId ?? row.id, value: table[entry].get(row.id)[key] - table.full.get(row.id)[key] })), { seed: SEEDS[0] });
    return [key, { diff: round(diff), ci95: ci95.map((v) => round(v)), ci90: ci90.map((v) => round(v)) }];
  })) });
  const adjusted = holm(STAGE_ARMS.flatMap((entry) => ['useful', 'wasted'].map((key) => ({ key: `${entry}|${key}`, p: raw[entry][key].p }))));
  const results = {};
  for (const entry of COMPARED) {
    const rows = cases.map((row) => table[entry].get(row.id));
    results[entry] = {
      perPrompt: Object.fromEntries(keys.slice(0, -1).map((key) => [key, round(mean(rows.map((row) => row[key])))])),
      delivered: changed[entry].delivered, chars: changed[entry].chars, changedShare: changed[entry].changed, emptyShare: changed[entry].empty, noUsefulShare: round(mean(rows.map((row) => row.nothingUseful)))
    };
    if (entry === 'full') continue;
    const touched = cases.filter((row) => { const a = arms[entry].get(row.id).ids; const b = new Set(arms.full.get(row.id).ids); return a.length !== b.size || a.some((id) => !b.has(id)); });
    const stats = Object.fromEntries(['useful', 'wasted'].map((key) => {
      const { mean: diff, ci95, ci90, p } = raw[entry][key];
      return [key, { diff: round(diff), ci95: ci95.map((v) => round(v)), ci90: ci90.map((v) => round(v)), p: round(p, 4), ...(adjusted.has(`${entry}|${key}`) ? { pHolm: round(adjusted.get(`${entry}|${key}`), 4) } : {}),
        amongChanged: round(mean(touched.map((row) => table[entry].get(row.id)[key] - table.full.get(row.id)[key]))) }];
    }));
    results[entry].versusFull = { ...stats, changedPrompts: touched.length };
    if (exposedFrom[entry]) results[entry].exposed = compare(entry, cases.filter((row) => row.askedAt >= exposedFrom[entry]));
    if (entry === 'no-floor' || entry === 'no-scope') {
      const parts = largeProjects.map((rows) => compare(entry, rows));
      results[entry].byProject = { projects: parts.length, usefulSameSign: parts.filter((part) => part.useful.diff * stats.useful.diff > 0).length, wastedSameSign: parts.filter((part) => part.wasted.diff * stats.wasted.diff > 0).length };
    }
    if (STAGE_ARMS.includes(entry)) results[entry].verdict = verdict(Object.fromEntries(['useful', 'wasted'].map((key) => [key, { ...raw[entry][key], pHolm: adjusted.get(`${entry}|${key}`) }])));
  }
  const seedPairs = cases.filter((row) => !nothing(row.id)).map((row) => SEEDS.map((seed) => labels.get(`${row.id}|${seed}`).labels));
  const other = opt('compare') ? labelsBy(opt('compare'), arms) : null;
  const human = opt('human') ? readJsonl(opt('human')) : [];
  const spent = readJudgments(file(opt('judge', 'judge.jsonl')));
  out({
    window: [Math.min(...all.map((row) => row.askedAt)), manifest.frozenAt].map((ts) => new Date(ts).toISOString().slice(0, 10)), k: manifest.k, margin: MARGIN, counts: manifest.counts,
    judged: { prompts: cases.length, sessions: new Set(cases.map((row) => row.sessionId)).size, nothingDelivered: cases.filter((row) => nothing(row.id)).length, beforeExpiryShipped: cases.filter((row) => row.askedAt < manifest.expiryLiveAt).length,
      models: [...new Set(spent.map((row) => row.model).filter(Boolean))], costUsd: round(spent.reduce((sum, row) => sum + (row.costUsd ?? 0), 0), 2), rubricSha256: RUBRIC_SHA256, humanReviewed: human.length },
    agreement: { betweenSeeds: agreement(seedPairs), ...(other ? { betweenModels: agreement([...other].filter(([key]) => labels.has(key)).map(([key, row]) => [labels.get(key).labels, row.labels])) } : {}),
      ...(human.length ? { withPerson: SEEDS.map((seed) => agreement(human.filter((row) => labels.has(`${row.caseId}|${seed}`)).map((row) => [labels.get(`${row.caseId}|${seed}`).labels, { [row.memoryId]: row }]))) } : {}) },
    lastTouchedSensitivity: changed.touched.changed, latestExitSensitivity: changed.latest.changed, belowLimitShare: round(mean(cases.map((row) => Number(arms.full.get(row.id).ids.length < manifest.k)))),
    fullText: { noHit: cases.filter((row) => arms.full.get(row.id).fts === 0).length, belowThree: cases.filter((row) => arms.full.get(row.id).fts < 3).length },
    largeProjects: { atLeast: LARGE_PROJECT, projects: largeProjects.length, prompts: largeProjects.flat().length }, arms: results
  });
}

const commands = { freeze, build, arm, replay, selfcheck, field, judge, sheet, report };
if (!commands[command]) throw new Error(`unknown command ${command}`);
await commands[command]();
