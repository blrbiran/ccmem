import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-09-trigram-fts-design.md §3.3 / §6 criterion 1. The LIKE fallback runs on almost every CJK prompt
// (110 of 110 real prompts measured), so its answer must not move when its SQL is made cheaper: these criteria hold
// likeSearch to the query it replaced -- `LOWER(content) LIKE`, ordered pinned, last_touched_at, then id -- row for row.
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-like-lower-'));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { likeSearch, extractShortTokens } = await import('../../scripts/lib/retrieval.mjs');

const PROJECT = 'github.com/example/proj';
const NOW = Date.now();
const db = openDb();
const insert = db.prepare(
  `INSERT INTO memories (id, scope, project_key, type, content, pinned, source, status, decay_status,
                         last_touched_at, created_at, updated_at, expires_at)
   VALUES (?, ?, ?, 'fact', ?, ?, 'user_explicit', ?, ?, ?, ?, ?, ?)`
);
function row(id, content, { scope = 'global', project = null, pinned = 0, status = 'active', decay = 'active', touched = id, expires = null } = {}) {
  insert.run(id, scope, project, content, pinned, status, decay, touched, NOW, NOW, expires);
}

// Ties on (pinned, last_touched_at): the probation row has the smallest id. With an index on decay_status the planner
// reads the 'active' rows first, so an ORDER BY without `id` returns [2, 3] here instead of [1, 2]
// (review script rv/red.mjs). The filler rows make that index the plan the planner picks.
row(1, 'tiekey one', { decay: 'probation', touched: 5 });
row(2, 'tiekey two', { touched: 5 });
row(3, 'tiekey three', { touched: 5 });
let id = 10;
for (const [content, opts] of [
  ['Hello World in ASCII', {}],
  ['HELLO upper only', {}],
  ['fooXbar wildcard target', {}],
  ['foo_bar literal underscore', {}],
  ['a%b and 100%b', {}],
  ['aXXb has no percent', {}],
  ['a\\_b backslash then underscore', {}],
  ['a\\Xb backslash then X', {}],
  ['数据迁移完成了', {}],
  ['迁移脚本', {}],
  ['数据库', { pinned: 1 }],
  ['ÉTÉ upper accents only', {}],
  ['été lower accents', {}],
  ['Straße und STRASSE', {}],
  ['😀 emoji row 😀x', {}],
  ['ΣΟΦΙΑ upper greek', {}],
  ['σοφια lower greek', {}],
  ['İstanbul dotted', {}],
  ['KELVIN K sign', {}],
  ['x́yz combining', {}],
  ['hello expired', { expires: NOW - 1000 }],
  ['hello archived', { status: 'archived' }],
  ['hello decayed', { decay: 'archived' }],
  ['hello other project', { scope: 'project', project: 'github.com/other/repo' }],
  ['hello this project', { scope: 'project', project: PROJECT }],
  ['hello later', { touched: 9999 }]
]) row(id++, content, opts);
for (let i = 1000; i < 3000; i += 1) row(i, 'filler zzz', { status: i % 3 ? 'archived' : 'active' });
db.exec('CREATE INDEX test_decay_status ON memories(decay_status)');

// The query likeSearch replaced, with the explicit tie-break and (spec 2026-12-09-hook-service-concurrency-design.md §8.2)
// literal `\` `%` `_`. Equality with it pins the LOWER() drop; the literal-matching test below pins the escaping itself.
const literal = (token) => token.replace(/[\\%_]/g, (c) => `\\${c}`);
function oracle(prompt, limit) {
  const tokens = extractShortTokens(prompt, 10);
  if (!tokens.length || limit <= 0) return [];
  return db.prepare(
    `SELECT id FROM memories
     WHERE (scope = 'global' OR project_key = ?) AND status = 'active' AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
       AND (${tokens.map(() => "LOWER(content) LIKE ? ESCAPE '\\'").join(' OR ')})
     ORDER BY pinned DESC, last_touched_at DESC, id ASC LIMIT ?`
  ).all(PROJECT, ...tokens.map((token) => `%${literal(token)}%`), limit).map((r) => r.id);
}
const ids = (prompt, limit) => likeSearch(db, prompt, PROJECT, limit).map((r) => r.id);

test('tied rows come back in id order, whatever plan the store gets', () => {
  assert.deepEqual(ids('tiekey', 2), [1, 2]);
  assert.deepEqual(ids('tiekey', 3), [1, 2, 3]);
});

const PROMPTS = [
  'hello', 'HELLO world', 'foo_bar', 'a%b', 'a\\_b', 'a\\xb', '数据迁移', '数据', '迁移', 'été', 'ÉTÉ', 'straße', 'strasse', '😀x', 'σοφια',
  'İstanbul', 'kelvin', 'x́y', 'tiekey hello 数据', 'nothing-matches-this'
];

test('likeSearch returns exactly the LOWER(content) LIKE rows, in order, at every limit', () => {
  for (const prompt of PROMPTS) {
    for (const limit of [1, 3, 18, 1e9]) {
      assert.deepEqual(ids(prompt, limit), oracle(prompt, limit), `prompt ${JSON.stringify(prompt)} limit ${limit}`);
    }
  }
  // The non-ASCII cases are where a Unicode-folding substitute (FTS MATCH, ICU) would differ: LIKE compares them exactly.
  assert.deepEqual(ids('été', 1e9), [22]);
  assert.deepEqual(ids('σοφια', 1e9), [26]);
});

// Spec 2026-12-09-hook-service-concurrency-design.md §8.2 (TFS §10 Q3, ruled): a prompt word is text, so `_`, `%` and `\`
// in it match themselves -- as legacySubstringSearch's includes() already did -- not one character / any run / an escape.
test('`_`, `%` and `\\` in a prompt word match only themselves', () => {
  const byContent = (prompt) => ids(prompt, 1e9).map((rowId) => db.prepare('SELECT content FROM memories WHERE id = ?').get(rowId).content).sort();
  assert.deepEqual(byContent('foo_bar'), ['foo_bar literal underscore'], '`_` is not one-character wildcard (fooXbar must not match)');
  assert.deepEqual(byContent('a%b'), ['a%b and 100%b'], '`%` is not an any-run wildcard (aXXb must not match)');
  assert.deepEqual(byContent('a\\_b'), ['a\\_b backslash then underscore'], '`\\` is a character, not the escape of what follows');
  assert.deepEqual(byContent('FOO_BAR'), ['foo_bar literal underscore'], 'ASCII case is still ignored');
});

// Runtime canary for the premise the change rests on (spec §2.2): with no ICU and no `case_sensitive_like`,
// `lower(c) LIKE p` and `c LIKE p` are one predicate when p is lowercased by JS. Not a proof; it goes red on a runtime
// or connection that breaks the premise. Fixed seed, so a failure reproduces.
test('premise canary: lower(c) LIKE p equals c LIKE p on this runtime', () => {
  let seed = 0x6444;
  const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const alphabet = ['A', 'a', 'Z', 'z', 'F', 'O', '_', '%', 'É', 'é', 'ß', 'İ', 'i', 'K', 'k', '数', '据', '😀', 'Σ', 'σ', 'ς', ' ', '́', 'ǅ', 'ǆ', '@', '[', '`'];
  const pick = (n) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
  const lowered = db.prepare('SELECT lower(?) LIKE ? AS r');
  const plain = db.prepare('SELECT ? LIKE ? AS r');
  for (let i = 0; i < 20000; i += 1) {
    const content = pick(1 + Math.floor(next() * 8));
    const pattern = `%${pick(1 + Math.floor(next() * 3)).toLowerCase()}%`;
    assert.equal(plain.get(content, pattern).r, lowered.get(content, pattern).r, `pair ${i}: ${JSON.stringify([content, pattern])}`);
  }
});
