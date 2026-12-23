import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-w2-'));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { DEFAULT_CONFIG, loadConfig } = await import('../../scripts/lib/config.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

// eval.disable_scope_isolation lets the eval harness build a true control group: with the switch on, retrieval must cross
// project boundaries; with it off (the default), it must not. Both paths are pinned: by words, and by vector (rows that
// share no word with the prompt, so only the vector read can find them).
function seed(content) {
  const db = openDb();
  db.exec("DELETE FROM memories; DELETE FROM config_kv WHERE key = 'embedding.enabled'");
  const now = Date.now();
  const labelById = new Map();
  for (const [label, scope, projectKey] of [['own', 'project', 'proj-a'], ['other', 'project', 'proj-b'], ['glob', 'global', null]]) {
    const result = db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES (?, ?, 'fact', ?, 'auto_inferred', 0.5, 'active', 'active', ?, ?, ?)`
    ).run(scope, projectKey, `${content} for ${label}`, now, now, now);
    labelById.set(Number(result.lastInsertRowid), label);
  }
  return { db, labels: (out) => out.rows.map((row) => labelById.get(Number(row.id))).sort() };
}

const configWith = (evalOverrides) => structuredClone({ ...DEFAULT_CONFIG, eval: { ...DEFAULT_CONFIG.eval, ...evalOverrides } });

/** Turns embedding on through config_kv, caches the prompt's vector so no provider is called, and gives every row one. */
function seedVectors(db, prompt) {
  const now = Date.now();
  db.prepare("INSERT INTO config_kv (key, value, set_at) VALUES ('embedding.enabled', 'true', ?)").run(now);
  const config = configWith({});
  const sig = currentEmbeddingSig(getProvider(config), config);
  const vec = vecToBlob(new Float32Array([1, 0, 0]));
  db.prepare(
    `INSERT OR REPLACE INTO query_embedding_cache (prompt_hash, embedding, model, prompt_len, created_at, hit_count)
     VALUES (?, ?, ?, ?, ?, 1)`
  ).run(createHash('sha256').update(`${sig}\n${prompt}`).digest('hex'), vec, sig, prompt.length, now);
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ?').run(vec, sig);
}

for (const [off, expected] of [[false, ['glob', 'own']], [true, ['glob', 'other', 'own']]]) {
  test(`by words, isolation ${off ? 'off' : 'on'}: ${expected.join(', ')}`, async () => {
    const { db, labels } = seed('a note about zebrafish');
    try {
      const out = await retrieveMemories(db, 'zebrafish', 'proj-a', configWith({ disable_scope_isolation: off }));
      assert.equal(out.retrievalPath, 'B-off');
      assert.deepEqual(labels(out), expected);
    } finally {
      db.close();
    }
  });

  test(`by vector, isolation ${off ? 'off' : 'on'}: ${expected.join(', ')}`, async () => {
    const { db, labels } = seed('unrelated elephant migration notes');
    try {
      seedVectors(db, 'zebrafish');
      const out = await retrieveMemories(db, 'zebrafish', 'proj-a', configWith({ disable_scope_isolation: off }));
      assert.equal(out.retrievalPath, 'A', 'must read the vectors, not fall back to words');
      assert.deepEqual(labels(out), expected);
    } finally {
      db.close();
    }
  });
}

// ============================================================
// Nothing pinned the required `=== true` read form over the forbidden
// `!== false` form. mergeConfig (scripts/lib/config.mjs) replaces the whole
// subtree on a scalar override: a user config containing "eval": true (a
// plausible one-token typo for this very key) makes config.eval a boolean,
// so config.eval.disable_scope_isolation is undefined.
//   `=== true`  -> false (isolation stays ON — correct, fail-safe)
//   `!== false` -> true  (isolation silently OFF machine-wide)
// Going through the real loadConfig()/CCMEM_CONFIG_PATH path (not a
// hand-built object) proves the malformed value actually survives
// mergeConfig rather than being rejected or normalised earlier.
// ============================================================

const malformedEvalCases = [
  ['boolean typo', true],
  ['string typo', 'true']
];

for (const [label, malformedEval] of malformedEvalCases) {
  test(`retrieveMemories keeps isolation when config.eval is malformed (${label})`, async () => {
    const { db, labels } = seed('a note about zebrafish');
    const configPath = path.join(
      process.env.CCMEM_DATA_ROOT,
      `retrieval-malformed-eval-${label.replace(/\s+/g, '-')}.json`
    );
    writeFileSync(configPath, JSON.stringify({ eval: malformedEval }));
    const previousConfigPath = process.env.CCMEM_CONFIG_PATH;
    process.env.CCMEM_CONFIG_PATH = configPath;
    try {
      const config = loadConfig();
      assert.equal(config.eval, malformedEval, 'malformed eval value must survive mergeConfig unmodified');
      const out = await retrieveMemories(db, 'zebrafish', 'proj-a', config);
      assert.deepEqual(labels(out), ['glob', 'own']);
    } finally {
      if (previousConfigPath === undefined) {
        delete process.env.CCMEM_CONFIG_PATH;
      } else {
        process.env.CCMEM_CONFIG_PATH = previousConfigPath;
      }
      db.close();
    }
  });
}

test.after(() => {
  rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true });
});
