import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #583: the store runs FTS "and" (human ruling 2026-11-25) and the case for "or" was argued from one calibration set.
// The hook now measures, on every path-A prompt, what "or" with lexical_rescue off would have selected -- without
// changing what it injects, and without writing prompt text anywhere -- and `admin diagnose --retrieval` sums it up.
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-shadow-or-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = root;
const configPath = path.join(root, 'config.json');
process.env.CCMEM_CONFIG_PATH = configPath;
test.after(() => rmSync(root, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');
const { summarizeShadowOr, shadowOrLine } = await import('../../scripts/lib/admin/retrievalReadouts.mjs');

const PROJECT = 'shadow-or/repo';
const embedding = { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small' };
const writeConfig = (cfg) => writeFileSync(configPath, JSON.stringify(cfg));
writeConfig({ embedding });
const SIG = currentEmbeddingSig(getProvider(loadConfig()), loadConfig());
const BASE = { embedding, retrieval: { min_cosine_by_signature: { [SIG]: 0.6 }, like_fallback: { enabled: false } } };

const atCosine = (c) => new Float32Array([c, Math.sqrt(1 - (c * c)), 0]);
const FIXTURES = [
  ['The prompt cache TTL is five minutes for every hook invocation.', 0.9],
  ['Retrieval gate drops rows below the cosine floor of the embedding model.', 0.65],
  ['Daemon restart requires reading the plist environment first.', 0.55],
  ['Use sqlite backup to copy the database before any migration test.', 0.5],
  // Below the floor and outside the cosine top 2×limit: only a lexical lane can make it a candidate.
  ['Quokka marmalade recipe needs zebra stripes and walrus butter.', 0.45]
];
const ids = [];
{
  const db = openDb();
  for (const [index, [content, cos]] of FIXTURES.entries()) {
    ids.push((await insertMemory(db, {
      cwd: root, projectKey: PROJECT, content, scope: 'global', type: 'fact', embedSync: false,
      embeddingBlob: vecToBlob(atCosine(cos)), lastTouchedAt: 1_700_000_000_000 + index
    })).id);
  }
  db.close();
}
const QUOKKA = ids[4];
// "pasta" is in no memory, so the all-words AND query matches nothing; OR matches the quokka row on its own words.
const PROMPT = 'quokka marmalade with pasta tonight';

{
  const db = openDb();
  db.prepare(`INSERT OR REPLACE INTO query_embedding_cache (prompt_hash, embedding, model, prompt_len, created_at, hit_count) VALUES (?, ?, ?, ?, ?, 1)`)
    .run(createHash('sha256').update(`${SIG}\n${PROMPT}`).digest('hex'), vecToBlob(new Float32Array([1, 0, 0])), SIG, PROMPT.length, Date.now());
  db.close();
}

async function retrieve(cfg, options) {
  writeConfig(cfg);
  const db = openDb();
  try {
    return await retrieveMemories(db, PROMPT, PROJECT, loadConfig(), { relevanceFloor: true, limit: 2, ...options });
  } finally {
    db.close();
  }
}

test('the shadow names what OR would add, and the injected rows are byte-identical with it on (#583)', async () => {
  const plain = await retrieve(BASE, {});
  const shadowed = await retrieve(BASE, { shadowOr: true });
  assert.equal(shadowed.retrievalPath, 'A');
  assert.equal(JSON.stringify({ rows: shadowed.rows, total: shadowed.total, gated: shadowed.gated }),
    JSON.stringify({ rows: plain.rows, total: plain.total, gated: plain.gated }));
  assert.equal(plain.shadowOr, undefined);

  const shadow = shadowed.shadowOr;
  // mutation: never compute shadowOr in retrieveMemories -> red
  assert.ok(shadow && shadow.error === undefined, JSON.stringify(shadow));
  assert.deepEqual(shadow.added_ids, [QUOKKA]);
  assert.equal(shadow.or_candidates, shadow.and_candidates + 1);
  // lexical_rescue off: the quokka row is below the cosine floor, so it never reaches OR's top-k either.
  assert.deepEqual(shadow.or_top, shadow.and_top);
  assert.deepEqual(shadow.and_top, shadowed.rows.map((row) => row.id));
  assert.deepEqual(shadow.or_top_cosine, [0.9, 0.65]);
  assert.ok(shadow.terms >= 3 && Number.isFinite(shadow.df_ms) && Number.isFinite(shadow.ms));
});

test('no shadow when the store already runs OR (#583)', async () => {
  const out = await retrieve({ ...BASE, retrieval: { ...BASE.retrieval, fts: { mode: 'or' } } }, { shadowOr: true });
  // mutation: drop the `!ftsModeOr(config)` guard -> red
  assert.equal(out.shadowOr, undefined);
});

function metricLines() {
  try {
    return readFileSync(path.join(root, 'metrics.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('prompt-submit writes the shadow to metrics.jsonl without prompt or memory text when shadow_or is on; off by default (#583)', async () => {
  // 2026-12-02 (Orca session b1bc857e, human ruling): the shadow is off unless asked for -- it cost every prompt
  // p50 132 ms on the hook path. mutation: config.mjs default shadow_or back to true -> the default call carries a
  // shadow, red (prompt-submit's own test reads the merged config, so flipping only its `=== true` is masked)
  writeConfig(BASE);
  const byDefault = await handlePromptSubmit({ cwd: root, session_id: 'shadow-0', prompt: PROMPT });
  assert.equal(byDefault._metricFields.shadow_or, undefined);

  writeConfig({ ...BASE, retrieval: { ...BASE.retrieval, fts: { ...(BASE.retrieval?.fts ?? {}), shadow_or: true } } });
  const before = metricLines().length;
  const result = await handlePromptSubmit({ cwd: root, session_id: 'shadow-1', prompt: PROMPT });
  const shadow = result._metricFields.shadow_or;
  // mutation: prompt-submit stops passing shadowOr -> red
  assert.ok(shadow, 'the metrics fields carry shadow_or');
  // At the default limit (6) the cosine top 12 already holds all five rows, so OR adds nothing here.
  assert.deepEqual({ and: shadow.and_candidates, or: shadow.or_candidates, added: shadow.added }, { and: 5, or: 5, added: 0 });
  const serialized = JSON.stringify(shadow).toLowerCase();
  for (const word of ['quokka', 'pasta', 'marmalade', 'tonight']) assert.equal(serialized.includes(word), false, `"${word}" leaked`);
  assert.equal(metricLines().length, before, 'handlePromptSubmit itself writes nothing; hook-safety writes the line');

  writeConfig({ ...BASE, retrieval: { ...BASE.retrieval, fts: { shadow_or: false } } });
  const off = await handlePromptSubmit({ cwd: root, session_id: 'shadow-2', prompt: PROMPT });
  assert.equal(off._metricFields.shadow_or, undefined);
});

test('the diagnose readout counts candidate adds, top-k changes and df-scan percentiles (#583)', () => {
  const rows = [
    { hook: 'prompt_submit', shadow_or: { added: 2, and_top: [1, 2], or_top: [1, 2], df_ms: 1, ms: 3 } },
    { hook: 'prompt_submit', shadow_or: { added: 1, and_top: [1, 2], or_top: [1, 9], df_ms: 2, ms: 4 } },
    { hook: 'prompt_submit', shadow_or: { added: 0, and_top: [3], or_top: [], df_ms: 3, ms: 5 } },
    { hook: 'prompt_submit', shadow_or: { added: 0, and_top: [], or_top: [], df_ms: 40, ms: 50 } },
    { hook: 'prompt_submit', shadow_or: { error: 'boom', ms: 1 } },
    { hook: 'prompt_submit' }
  ];
  const readout = summarizeShadowOr(rows);
  // mutation: stop counting top-k changes (changed stays 0) -> red
  assert.deepEqual(readout, {
    prompts: 4,
    errors: 1,
    or_adds_candidates_share: 0.5,
    top_changed_share: 0.5,
    entered_per_prompt: 0.25,
    or_emptied: 1,
    or_filled: 0,
    df_ms_p50: 3,
    df_ms_p95: 40,
    ms_p50: 5,
    ms_p95: 50
  });
  assert.match(shadowOrLine(readout), /^shadow OR \(lexical_rescue off\) over 4 prompts: adds candidates 50\.0%, changes the top-k 50\.0%/);
  assert.match(shadowOrLine(summarizeShadowOr([])), /no shadow lines in the window/);
});
