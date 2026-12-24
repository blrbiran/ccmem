import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-24-session-scoped-recall-design.md §4: one score, one selection rule.
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-score-'));
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { rankMemories, retrieveMemories, scoreRows, selectRanked } = await import('../../scripts/lib/retrieval.mjs');

const SIG = 'ollama:bge-m3:4';
const DAY = 86400000;
const NOW = Date.now();
const KEY = 'example/score';
const config = {
  ...DEFAULT_CONFIG,
  embedding: { enabled: true, provider: 'ollama', ollama_model: 'bge-m3', ollama_dim: 4 },
  retrieval: { calibration: { [SIG]: { min_score: 0.6, same_cosine: 0.88 } } }
};
const at = (cos) => Float32Array.from([cos, Math.sqrt(1 - cos * cos), 0, 0]);
const QUERY = { queryVec: Float32Array.from([1, 0, 0, 0]), queryVecSig: SIG, now: NOW };

function store(rows) {
  const db = openDb();
  db.exec('DELETE FROM memories');
  const insert = db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, status, decay_status, expires_at, embedding, embedding_sig, last_touched_at, created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'user_explicit', ?, 'active', ?, ?, ?, 1, ?, 1)`);
  const ids = rows.map((row) => Number(insert.run(row.global ? 'global' : 'project', row.global ? null : row.key ?? KEY, row.content,
    row.status ?? 'active', row.expires ?? null, row.vec ? vecToBlob(row.vec) : null, row.vec ? SIG : null,
    row.created ?? NOW).lastInsertRowid));
  return { db, ids };
}

test('the score is cosine, plus the weighted share of the words held, minus age', () => {
  const rows = [
    { id: 1, content: 'Alpha beta', created_at: NOW, cosine: 0.5 },
    { id: 2, content: 'alpha', created_at: NOW - 10 * DAY, cosine: 0.5 }
  ];
  const [both, one] = scoreRows(rows, ['alpha', 'beta'], NOW);
  const alpha = Math.log(4 / 3);
  const beta = Math.log(4 / 2);
  assert.equal(both.lexical, 1);
  assert.ok(Math.abs(both.score - 0.74) < 1e-12);
  assert.ok(Math.abs(one.lexical - alpha / (alpha + beta)) < 1e-12, 'a word fewer rows hold weighs more');
  assert.ok(Math.abs(one.score - (0.5 + 0.24 * one.lexical - 0.014 * Math.log(11))) < 1e-12);
  const [alone] = scoreRows([rows[0]], ['alpha'], NOW);
  assert.equal(alone.lexical, 1, 'a word every row holds still counts');
  assert.equal(scoreRows([{ ...rows[0], created_at: NOW + DAY }], ['alpha'], NOW)[0].score, alone.score, 'a clock behind the row is age 0');
});

test('with an embedding: down to the calibrated minimum, never padded to the limit', async (t) => {
  const { db, ids } = store([
    { content: 'near', vec: at(0.7) }, { content: 'nearer', vec: at(-0.8).map((v, i) => (i === 0 ? 0.8 : -v)) }, { content: 'far', vec: Float32Array.from([0.55, 0, 0, Math.sqrt(1 - 0.55 ** 2)]) }
  ]);
  t.after(() => db.close());
  const result = await retrieveMemories(db, 'unrelated words', KEY, config, QUERY);
  assert.deepEqual(result.rows.map((row) => row.id), [ids[1], ids[0]]);
  assert.deepEqual([result.total, result.candidates, result.retrievalPath], [2, 3, 'A']);
  assert.deepEqual(Object.keys(result.rows[0].score), ['fused', 'semantic', 'lexical']);
  const uncalibrated = await retrieveMemories(db, 'unrelated words', KEY, { ...config, retrieval: {} }, QUERY);
  assert.equal(uncalibrated.rows.length, 3, 'a model with no record has no minimum');
  const words = await retrieveMemories(db, 'far words', KEY, config, QUERY);
  assert.ok(words.rows.some((row) => row.id === ids[2]), 'a held word lifts a row over the minimum');
});

test('without an embedding: rows holding a word of the prompt, case-insensitively and literally, most of the words first', async (t) => {
  const { db, ids } = store([
    { content: 'Rotate the ZEBRA_KEY 100% of the time' }, { content: 'zebraXkey is something else' }, { content: 'nothing here' }
  ]);
  t.after(() => db.close());
  const result = await retrieveMemories(db, 'zebra_key', KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(result.rows.map((row) => row.id), [ids[0]]);
  assert.equal(result.retrievalPath, 'B-lexical-only');
  const two = await retrieveMemories(db, 'time zebraXkey something', KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(two.rows.map((row) => row.id), [ids[1], ids[0]]);
  const none = await retrieveMemories(db, '!!! ??', KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(none.rows, []);
});

test('short Chinese words match without an embedding', async (t) => {
  const { db, ids } = store([{ content: '部署之前先跑冒烟测试' }, { content: '无关内容' }]);
  t.after(() => db.close());
  const result = await retrieveMemories(db, '部署', KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(result.rows.map((row) => row.id), [ids[0]]);
});

// Issue 801: ICU cuts a word its dictionary lacks into single characters, and a one-character piece is no token, so such a
// word matched nothing. Without an embedding, a run of those pieces is matched by its pairs.
test('without an embedding, a Chinese word the segmenter does not know still matches', async (t) => {
  const { db, ids } = store([{ content: '弹窗要能用键盘关闭' }, { content: '处理超时' }, { content: '处理完成' }, { content: '窗弹' }]);
  t.after(() => db.close());
  const lexical = await rankMemories(db, '弹窗', KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(lexical.rows.map((row) => row.id), [ids[0]]);
  const mixed = await rankMemories(db, '请处理弹窗问题', KEY, config, { forceLexical: true, now: NOW });
  assert.equal(mixed.rows[0].id, ids[0], 'the rarer word weighs more than the common one');
});

// Issue 801: a prompt's words no memory holds used to shrink every row's share; without a cosine only age was left to rank.
test('without an embedding, words no row holds do not weigh against the ones that match', async (t) => {
  const { db, ids } = store([{ content: 'walrus', created: NOW - 400 * DAY }, { content: 'walrus tusk', created: NOW - 2000 * DAY }]);
  t.after(() => db.close());
  const noise = Array.from({ length: 60 }, (_, i) => `unheld${i}`).join(' ');
  const { rows } = await rankMemories(db, `walrus tusk ${noise}`, KEY, config, { forceLexical: true, now: NOW });
  assert.deepEqual(rows.map((row) => row.id), [ids[1], ids[0]]);
  assert.equal(rows[0].lexical, 1);
});

// Measured on 220 labelled pairs of lists of equal length: the same change made the ranking with an embedding worse.
test('with an embedding the words and their weights are what they were', async (t) => {
  const { db } = store([{ content: '弹窗 walrus', vec: at(0.9) }]);
  t.after(() => db.close());
  const [row] = (await rankMemories(db, '请处理弹窗问题 walrus', KEY, config, QUERY)).rows;
  // 处理 and 问题 are held by no row (weight ln 3), walrus by the one (ln 1.5); 弹窗 is no token here.
  assert.ok(Math.abs(row.lexical - Math.log(1.5) / (Math.log(1.5) + 2 * Math.log(3))) < 1e-9, String(row.lexical));
});

test('only visible rows of this project and global ones are pooled, on both paths', async (t) => {
  const vec = at(0.9);
  const { db, ids } = store([
    { content: 'walrus own', vec }, { content: 'walrus global', vec: Float32Array.from([0.9, -Math.sqrt(0.19), 0, 0]), global: true },
    { content: 'walrus foreign', vec, key: 'example/other' }, { content: 'walrus expired', vec, expires: 1 },
    { content: 'walrus superseded', vec, status: 'superseded' }
  ]);
  t.after(() => db.close());
  for (const options of [QUERY, { ...QUERY, union: true }, { forceLexical: true, now: NOW }]) {
    const { rows } = await rankMemories(db, 'walrus', KEY, config, options);
    assert.deepEqual(rows.map((row) => row.id).sort(), [ids[0], ids[1]].sort());
  }
});

test('a search also ranks rows that hold a word and are not near', async (t) => {
  const near = Array.from({ length: 60 }, (_, i) => ({ content: `row ${i}`, vec: at(0.9) }));
  const { db, ids } = store([...near, { content: 'ERR_QUILL_77 in the log', vec: at(0.1) }]);
  t.after(() => db.close());
  const has = async (options) => (await rankMemories(db, 'err_quill_77', KEY, config, options)).rows.some((row) => row.id === ids[60]);
  assert.equal(await has(QUERY), false, 'premise: it is outside the 60 nearest');
  assert.equal(await has({ ...QUERY, union: true }), true);
});

test('selection skips delivered rows and same-fact rows, but not a newer row close to a delivered one', async (t) => {
  const { db, ids } = store([
    { content: 'fact', vec: at(0.9), created: NOW - 5 * DAY },
    { content: 'fact restated', vec: at(0.89), created: NOW - 6 * DAY },
    { content: 'fact corrected', vec: at(0.88), created: NOW - DAY },
    { content: 'other', vec: at(-0.8).map((v, i) => (i === 0 ? 0.8 : -v)), created: NOW - 5 * DAY }
  ]);
  t.after(() => db.close());
  const ranking = await rankMemories(db, 'zzz', KEY, config, QUERY);
  const pick = (options) => selectRanked(db, ranking, { limit: 6, ...options });
  assert.deepEqual(pick({}).rows.map((row) => row.id).sort(), [ids[0], ids[3]].sort(), 'one row per fact');
  const after = pick({ delivered: new Map([[ids[0], NOW - 5 * DAY]]) });
  assert.deepEqual(after.rows.map((row) => row.id).sort(), [ids[2], ids[3]].sort(), 'the correction still gets through');
  assert.equal(after.repeated, 1);
  assert.deepEqual(pick({ delivered: new Map([[ids[2], NOW - DAY]]) }).rows.map((row) => row.id), [ids[3]], 'an older restatement does not');
  assert.equal(pick({ limit: 1 }).rows.length, 1);
  assert.deepEqual(pick({ limit: 0 }).rows, []);
});

test('ages are read against the given clock', async (t) => {
  const { db } = store([{ content: 'walrus', vec: at(0.9), created: NOW - 100 * DAY }]);
  t.after(() => db.close());
  const score = async (now) => (await rankMemories(db, 'x9 y9', KEY, config, { ...QUERY, now })).rows[0].score;
  assert.ok(Math.abs(await score(NOW - 100 * DAY) - 0.9) < 1e-6);
  assert.ok(await score(NOW) < 0.9 - 0.014 * Math.log(100));
});
