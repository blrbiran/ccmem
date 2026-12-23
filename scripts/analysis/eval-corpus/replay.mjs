/**
 * Replay both arms of the AND-vs-OR decision on a fresh copy of a frozen bundle (spec 2026-12-02-eval-corpus-pooled-
 * model-labels-design.md, Revision 1: R1.1, R1.4, MUST 1). Arm A is the frozen owner config with `fts.mode "and"`; arm B
 * the same with `fts.mode "or"` and `lexical_rescue: true` -- nothing else differs. Both run the REAL retrieveMemories
 * at the injection limit with the relevance floor on, against each case's frozen query vector (no provider call).
 *
 * The caller must already have pointed CCMEM_DATA_ROOT at `dataRoot` before importing the store modules: getDataRoot()
 * is read at call time, and the replay checks it rather than trusting it.
 */
import { closeSync, constants, copyFileSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultDataRoot } from '../../lib/paths.mjs';

import { sha256File } from './snapshot.mjs';

export class EvalError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** The production store, or anything that is not a dedicated directory, is refused by name. */
export function assertIsolatedRoot(root) {
  const production = defaultDataRoot();
  if (!root || path.resolve(root) === path.resolve(homedir()) || path.resolve(root) === production || path.resolve(root) === defaultDataRoot(path.dirname(path.dirname(path.resolve(root))))) {
    throw new EvalError('E_EVAL_DATA_ROOT', 'CCMEM_DATA_ROOT must name an isolated directory, never the production store');
  }
  if (process.env.CCMEM_DATA_ROOT !== root) {
    throw new EvalError('E_EVAL_DATA_ROOT', `CCMEM_DATA_ROOT is ${process.env.CCMEM_DATA_ROOT ?? 'unset'}, the replay was given ${root}`);
  }
  if (existsSync(root) && readdirSync(root).length > 0) {
    throw new EvalError('E_EVAL_DATA_ROOT', `${root} is not empty; each replay starts from a fresh copy`);
  }
}

/** Hash, schema and signature checks of the frozen files, each a named refusal before anything is scored. */
function verifyBundleFiles(bundleDir, manifest, latestSchema) {
  for (const [name, expected] of Object.entries(manifest.files ?? {})) {
    const file = path.join(bundleDir, name);
    if (!existsSync(file)) throw new EvalError('E_EVAL_BUNDLE', `${name} is missing`);
    const actual = sha256File(file);
    if (actual !== expected) throw new EvalError('E_EVAL_BUNDLE', `${name} sha256 ${actual} does not match the manifest's ${expected}`);
  }
  if (!manifest.files?.['snapshot.db'] || !manifest.files?.['config.json']) throw new EvalError('E_EVAL_BUNDLE', 'manifest does not hash snapshot.db and config.json');
  if (Number(manifest.schemaVersion) > latestSchema) {
    throw new EvalError('E_EVAL_BUNDLE', `snapshot schema ${manifest.schemaVersion} is newer than this code's ${latestSchema}`);
  }
}

export const GAP2_EXPERIMENT = 'gap2-segmented-and';
export const GAP2_INPUTS = Object.freeze(['snapshot.db', 'config.json', 'cases.jsonl']);

export function readGap2File(bundleDir, name) {
  if (realpathSync(bundleDir) !== bundleDir) throw new EvalError('E_EVAL_DATA_ROOT', 'GAP 2 bundle changed after validation');
  const fd = openSync(path.join(bundleDir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new EvalError('E_EVAL_DATA_ROOT', `GAP 2 refuses linked or non-file ${name}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function stageGap2Bundle(bundleDir, manifest, latestSchema, dataRoot) {
  if (manifest?.schemaVersion !== latestSchema) throw new EvalError('E_EVAL_BUNDLE', 'GAP 2 requires the current snapshot schema');
  for (const name of GAP2_INPUTS) {
    const expected = manifest.files?.[name];
    const bytes = readGap2File(bundleDir, name);
    if (typeof expected !== 'string' || createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw new EvalError('E_EVAL_BUNDLE', `${name} must match its manifest sha256`);
    }
    writeFileSync(path.join(dataRoot, name === 'snapshot.db' ? 'global.db' : name), bytes, { mode: 0o600, flag: 'wx' });
  }
}

function checkGap2Scratch(file, latestSchema, getSchemaVersion, hasUsableFts) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (getSchemaVersion(db) !== latestSchema) throw new Error('snapshot schema does not match the current schema');
    const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memories_fts' AND type = 'table'").get()?.sql;
    const normalized = ddl?.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\s*([(),=])\s*/g, '$1');
    if (normalized !== "create virtual table memories_fts using fts5(content,tokenize='trigram')" || !hasUsableFts(db)) {
      throw new Error('GAP 2 requires a usable trigram memories_fts table');
    }
    db.prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? LIMIT 1').get('"ccmem"');
    if (db.prepare('SELECT 1 FROM memories WHERE expires_at IS NOT NULL LIMIT 1').get()) {
      throw new Error('GAP 2 synthetic replay requires memories without expiration timestamps');
    }
    return db.prepare('SELECT value FROM config_kv WHERE key = ?').get('embedding.active_provider')?.value;
  } catch (error) {
    throw new EvalError('E_EVAL_BUNDLE', error.message);
  } finally {
    db.close();
  }
}

function checkGap2Cases(cases, dimension) {
  if (!cases.length) throw new EvalError('E_EVAL_BUNDLE', 'GAP 2 requires at least one case');
  const ids = new Set();
  return cases.map((row, index) => {
    if (typeof row?.id !== 'string' || !row.id.trim() || ids.has(row.id)
      || typeof row.prompt !== 'string' || typeof row.projectKey !== 'string') {
      throw new EvalError('E_EVAL_BUNDLE', `invalid or duplicate case at index ${index}`);
    }
    ids.add(row.id);
    const raw = row.vector;
    if (!Array.isArray(raw) || raw.length !== dimension || !raw.every(Number.isFinite)) {
      throw new EvalError('E_EVAL_BUNDLE', `invalid frozen vector at case index ${index}`);
    }
    const vector = Float32Array.from(raw);
    if (!vector.every(Number.isFinite) || !vector.some((value) => value !== 0)) {
      throw new EvalError('E_EVAL_BUNDLE', `nonfinite or zero Float32 vector at case index ${index}`);
    }
    return { ...row, vector };
  });
}

function gap2Query(prompt, segmenter) {
  const text = prompt.slice(0, 2000);
  if (!/\p{Script=Han}/u.test(text)) return { bucket: 'non-han' };
  const terms = new Set();
  for (const { segment, isWordLike } of segmenter.segment(text.toLowerCase())) {
    if (isWordLike && [...segment].length >= 3) terms.add(segment);
    if (terms.size === 20) break;
  }
  const query = Array.from(terms, (term) => `"${term.replaceAll('"', '""')}"`).join(' ');
  return { query, bucket: query ? 'han-eligible' : 'han-empty' };
}

const armConfig = (config, arm) => ({
  ...config,
  retrieval: {
    ...config.retrieval,
    fts: { ...(config.retrieval?.fts ?? {}), mode: arm === 'B' ? 'or' : 'and', shadow_or: false },
    gate: { ...(config.retrieval?.gate ?? {}), lexical_rescue: true }
  }
});

/**
 * Default-switch arm pairs (2026-12-18, #696/#700): A is the shipped default of one consumer, B its opt-in candidate.
 * The manifest names the pair, so a bundle is replayed under the arms it was built for.
 *   hook-replacement: A = the default hook read (retrieveMemories, relevance floor, stable rows removed);
 *                     B = `retrieval.applicable {enabled, mode:"replace"}` (selectTaskRecall replacement, strict stable
 *                     rows excluded) -- both exactly as prompt-submit.mjs delivers them, file-based injection.
 *   orca-ranked:      A = Orca's default bundle (orca-run-memory-v1, every visible row, Orca's selectMemoryRows);
 *                     B = ORCA_CCMEM_TASK_RECALL=1 (orca-task-memory-v1 in ccmem order), same token budget.
 */
export const ARM_PAIRS = Object.freeze(['hook-replacement', 'orca-ranked']);

// Mirror of Orca src/memory/bundle.ts (selectMemoryRows + estimateMemoryTokens + MEMORY_DEFAULT_BUDGET_TOKENS); the
// eval needs Orca's delivered ids, not ccmem's export, and Orca is not a dependency of ccmem.
const ORCA_BUDGET_TOKENS = 1200;
const ORCA_HEADER = '## ccmem context\n';
function orcaTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4) + other;
}
export function orcaSelect(rows, preserveRank) {
  const seen = new Set();
  const tagsOf = (row) => (row.tags ? JSON.parse(row.tags) : []);
  const ranked = rows
    .filter((row) => !tagsOf(row).includes('retrieval_only') || tagsOf(row).includes('orca-correction'))
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  if (!preserveRank) {
    ranked.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.trust_score ?? 0) - (a.trust_score ?? 0)
      || b.updated_at - a.updated_at || Number(a.id) - Number(b.id));
  }
  const lines = [];
  const selected = [];
  for (const row of ranked) {
    const line = `- (${row.type}) ${row.content}`;
    if (orcaTokens(`${ORCA_HEADER}${[...lines, line].join('\n')}\n`) > ORCA_BUDGET_TOKENS) continue;
    lines.push(line);
    selected.push(Number(row.id));
  }
  return selected;
}

async function pairRunners(arms, { db, config, k, manifest }) {
  if (arms === 'orca-ranked') {
    const { cmdRunMemoryExport, cmdTaskMemoryExport } = await import('../../lib/cmd/export.mjs');
    return {
      A: (testCase) => ({ ids: orcaSelect(cmdRunMemoryExport(db, { projectKey: testCase.projectKey, asOf: manifest.asOf }).memories, false), path: 'orca-run-memory-v1' }),
      B: (testCase) => {
        const exported = cmdTaskMemoryExport(db, { projectKey: testCase.projectKey, query: testCase.prompt, asOf: manifest.asOf });
        return exported ? { ids: orcaSelect(exported.memories, true), path: 'orca-task-memory-v1' } : { ids: [], path: 'unavailable' };
      }
    };
  }
  const { retrieveMemories } = await import('../../lib/retrieval.mjs');
  const { selectTaskRecall } = await import('../../lib/recall-intent.mjs');
  const { buildStableSection, selectStableRows } = await import('../../lib/context-file.mjs');
  const stableIds = (projectKey, strictScope) => new Set(buildStableSection(projectKey,
    selectStableRows(db, projectKey, strictScope ? { strictScope, asOf: manifest.asOf } : {}), { quiet: true }).ids);
  return {
    A: async (testCase) => {
      const outcome = await retrieveMemories(db, testCase.prompt, testCase.projectKey, config, {
        limit: k, relevanceFloor: true, queryVec: new Float32Array(testCase.vector), queryVecSig: manifest.signature
      });
      const stable = stableIds(testCase.projectKey, false);
      return { ids: outcome.rows.map((row) => Number(row.id)).filter((id) => !stable.has(id)).slice(0, k), path: outcome.retrievalPath ?? null };
    },
    B: (testCase) => {
      const rows = selectTaskRecall(db, testCase.prompt, testCase.projectKey, {
        replacement: true, limit: Math.min(k, 6), excludeIds: stableIds(testCase.projectKey, true), asOf: manifest.asOf
      });
      return rows ? { ids: rows.map((row) => Number(row.id)), path: 'applicable-replacement' } : { ids: [], path: 'unavailable' };
    }
  };
}

/**
 * Every case of `cases` replayed under both arms. Returns per case the two top-k id lists, the same-session rows
 * (excluded: extracted from the conversation the prompt came from), and the two one-sided differences without them.
 */
export async function replayBundle({ bundleDir, manifest, cases, dataRoot, experiment }) {
  assertIsolatedRoot(dataRoot);
  const gap2 = experiment === GAP2_EXPERIMENT;
  const { latestMigrationVersion, getSchemaVersion, hasUsableFts, openDb } = await import('../../lib/db.mjs');
  const { loadConfig } = await import('../../lib/config.mjs');
  const { retrieveMemories } = await import('../../lib/retrieval.mjs');
  const { getProvider } = await import('../../lib/embedding/provider.mjs');
  const { currentEmbeddingSig } = await import('../../lib/embedding/signature.mjs');
  const schema = latestMigrationVersion();
  let segmenter;
  let activeProvider;
  if (gap2) {
    stageGap2Bundle(bundleDir, manifest, schema, dataRoot);
    try {
      segmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
    } catch {
      throw new EvalError('E_EVAL_EXPERIMENT', 'GAP 2 requires Intl.Segmenter');
    }
    try {
      cases = readFileSync(path.join(dataRoot, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    } catch {
      throw new EvalError('E_EVAL_BUNDLE', 'GAP 2 cases are not readable JSONL');
    }
    activeProvider = checkGap2Scratch(path.join(dataRoot, 'global.db'), schema, getSchemaVersion, hasUsableFts);
  } else {
    verifyBundleFiles(bundleDir, manifest, schema);
    copyFileSync(path.join(bundleDir, 'snapshot.db'), path.join(dataRoot, 'global.db'));
    copyFileSync(path.join(bundleDir, 'config.json'), path.join(dataRoot, 'config.json'));
  }
  delete process.env.CCMEM_CONFIG_PATH;
  const config = loadConfig();
  if (gap2 && activeProvider && activeProvider !== config.embedding?.provider) {
    throw new EvalError('E_EVAL_VECTOR_SIGNATURE', 'GAP 2 snapshot active provider differs from the frozen config provider');
  }
  const provider = getProvider(config);
  const sig = provider ? currentEmbeddingSig(provider, config) : null;
  if (gap2 && (!sig || !Number.isInteger(manifest.dimension) || manifest.dimension <= 0 || manifest.dimension !== provider?.dim)) {
    throw new EvalError('E_EVAL_VECTOR_SIGNATURE', 'GAP 2 requires a resolved signature and matching vector dimension');
  }
  if (sig !== manifest.signature) {
    throw new EvalError('E_EVAL_VECTOR_SIGNATURE', `the frozen config's provider is ${sig}, the bundle's vectors are ${manifest.signature}`);
  }
  const k = Number(config.inject?.max_per_prompt ?? 6);
  if (gap2 && (!Number.isInteger(k) || k <= 0 || !Number.isFinite(config.retrieval?.min_cosine_by_signature?.[sig]))) {
    throw new EvalError('E_EVAL_BUNDLE', 'GAP 2 requires positive integer k and a finite cosine floor for the frozen signature');
  }
  if (gap2) cases = checkGap2Cases(cases, manifest.dimension);
  if (manifest.arms !== undefined && (gap2 || !ARM_PAIRS.includes(manifest.arms))) {
    throw new EvalError('E_EVAL_BUNDLE', `unknown arm pair ${JSON.stringify(manifest.arms)}`);
  }
  const A = armConfig(config, 'A');
  const arms = { A, B: gap2 ? A : armConfig(config, 'B') };

  const db = openDb();
  const results = [];
  try {
    const pair = manifest.arms === undefined ? null : await pairRunners(manifest.arms, { db, config, k, manifest });
    const sessionOf = db.prepare('SELECT session_id FROM memories WHERE id = ?');
    for (const testCase of cases) {
      const out = { id: testCase.id, k };
      const alternate = gap2 ? gap2Query(testCase.prompt, segmenter) : null;
      if (alternate) out.bucket = alternate.bucket;
      for (const arm of ['A', 'B']) {
        if (pair) {
          const outcome = await pair[arm](testCase);
          out[arm] = outcome.ids;
          out[`path${arm}`] = outcome.path;
          continue;
        }
        const outcome = await retrieveMemories(db, testCase.prompt, testCase.projectKey, arms[arm], {
          limit: k, relevanceFloor: true, queryVec: gap2 ? testCase.vector : new Float32Array(testCase.vector), queryVecSig: manifest.signature,
          ...(alternate && arm === 'B' ? { evalAndFtsQuery: alternate.query } : {})
        });
        out[arm] = outcome.rows.slice(0, k).map((row) => Number(row.id));
        out[`path${arm}`] = outcome.retrievalPath ?? null;
      }
      const excluded = [...new Set([...out.A, ...out.B])]
        .filter((id) => testCase.sessionId && sessionOf.get(id)?.session_id === testCase.sessionId)
        .sort((a, b) => a - b);
      const kept = (list) => list.filter((id) => !excluded.includes(id));
      out.excluded = excluded;
      out.onlyA = kept(out.A).filter((id) => !out.B.includes(id));
      out.onlyB = kept(out.B).filter((id) => !out.A.includes(id));
      results.push(out);
    }
  } finally {
    db.close();
  }
  return results;
}

/** Content of the given memory ids from the frozen snapshot (read-only), for the judge and the owner's flip rows. */
export function readMemories(snapshotPath, ids) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const get = db.prepare('SELECT id, type, scope, content FROM memories WHERE id = ?');
    return new Map(ids.map((id) => {
      const row = get.get(id);
      if (!row) throw new EvalError('E_EVAL_BUNDLE', `memory ${id} is not in the snapshot`);
      return [id, { id: Number(row.id), type: row.type, scope: row.scope, content: row.content }];
    }));
  } finally {
    db.close();
  }
}
