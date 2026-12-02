/**
 * Replay both arms of the AND-vs-OR decision on a fresh copy of a frozen bundle (spec 2026-12-02-eval-corpus-pooled-
 * model-labels-design.md, Revision 1: R1.1, R1.4, MUST 1). Arm A is the frozen owner config with `fts.mode "and"`; arm B
 * the same with `fts.mode "or"` and `lexical_rescue: true` -- nothing else differs. Both run the REAL retrieveMemories
 * at the injection limit with the relevance floor on, against each case's frozen query vector (no provider call).
 *
 * The caller must already have pointed CCMEM_DATA_ROOT at `dataRoot` before importing the store modules: getDataRoot()
 * is read at call time, and the replay checks it rather than trusting it.
 */
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { sha256File } from './snapshot.mjs';

export class EvalError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** The production store, or anything that is not a dedicated directory, is refused by name. */
export function assertIsolatedRoot(root) {
  const production = path.join(homedir(), '.claude', 'ccmem');
  if (!root || path.resolve(root) === path.resolve(homedir()) || path.resolve(root) === production || root.endsWith('/.claude/ccmem')) {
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
export function verifyBundleFiles(bundleDir, manifest, latestSchema) {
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

export const armConfig = (config, arm) => ({
  ...config,
  retrieval: {
    ...config.retrieval,
    fts: { ...(config.retrieval?.fts ?? {}), mode: arm === 'B' ? 'or' : 'and', shadow_or: false },
    gate: { ...(config.retrieval?.gate ?? {}), lexical_rescue: true }
  }
});

/**
 * Every case of `cases` replayed under both arms. Returns per case the two top-k id lists, the same-session rows
 * (excluded: extracted from the conversation the prompt came from), and the two one-sided differences without them.
 */
export async function replayBundle({ bundleDir, manifest, cases, dataRoot }) {
  assertIsolatedRoot(dataRoot);
  const { latestMigrationVersion, openDb } = await import('../../lib/db.mjs');
  const { loadConfig } = await import('../../lib/config.mjs');
  const { retrieveMemories } = await import('../../lib/retrieval.mjs');
  const { getProvider } = await import('../../lib/embedding/provider.mjs');
  const { currentEmbeddingSig } = await import('../../lib/embedding/signature.mjs');
  verifyBundleFiles(bundleDir, manifest, latestMigrationVersion());

  copyFileSync(path.join(bundleDir, 'snapshot.db'), path.join(dataRoot, 'global.db'));
  copyFileSync(path.join(bundleDir, 'config.json'), path.join(dataRoot, 'config.json'));
  delete process.env.CCMEM_CONFIG_PATH;
  const config = loadConfig();
  const provider = getProvider(config);
  const sig = provider ? currentEmbeddingSig(provider, config) : null;
  if (sig !== manifest.signature) {
    throw new EvalError('E_EVAL_VECTOR_SIGNATURE', `the frozen config's provider is ${sig}, the bundle's vectors are ${manifest.signature}`);
  }
  const k = Number(config.inject?.max_per_prompt ?? 6);
  const arms = { A: armConfig(config, 'A'), B: armConfig(config, 'B') };

  const db = openDb();
  const results = [];
  try {
    const sessionOf = db.prepare('SELECT session_id FROM memories WHERE id = ?');
    for (const testCase of cases) {
      const out = { id: testCase.id, k };
      for (const arm of ['A', 'B']) {
        const outcome = await retrieveMemories(db, testCase.prompt, testCase.projectKey, arms[arm], {
          limit: k, relevanceFloor: true, queryVec: new Float32Array(testCase.vector), queryVecSig: manifest.signature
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
