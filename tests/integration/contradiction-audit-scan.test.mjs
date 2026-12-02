import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 2026-11-29 (prod, read-only measurement): the weekly contradiction audit's candidate scan over the global scope
// (4,922 vectors, ~12.1M cosine pairs) ran synchronously for 48-61 min, copying each 4 KB embedding once per pair. The
// daemon is one process: for that hour no timer fired (the 180 s LLM timeout fired 53-61 min late, the lock heartbeat
// stalled) and summarize_pending waited 17-24 min. The scan must convert each vector once, read the person-settled
// pairs once per run instead of one full-table query per pair, and give the event loop a turn while it works -- without
// changing which pairs come out.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-audit-scan-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
const configPath = path.join(dataRoot, 'config.json');
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runContradictionAudit, candidatePairs } = await import('../../scripts/daemon/tasks/contradiction-audit.mjs');
const { acknowledgePair, isPairSettledByPerson, personSettledPairs } = await import('../../scripts/lib/contradiction-resolve.mjs');
const { writeAuditMany } = await import('../../scripts/lib/audit.mjs');
const { blobToVec, cosineSimilarity, vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

writeFileSync(configPath, JSON.stringify({
  embedding: { enabled: false },
  contradiction: { audit: { cosine_threshold: 0.999 }, auto_resolve: { mode: 'off' } }
}));

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'contradiction_alerts', 'task_runs', 'memories']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM config_kv WHERE key LIKE 'contradiction_audit%'");
}

/** Deterministic pseudo-random vectors (mulberry32), so a failure reproduces. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomVec(next, dims) {
  const vec = new Float32Array(dims);
  for (let i = 0; i < dims; i += 1) vec[i] = next() * 2 - 1;
  return vec;
}

function insertMemory(db, vec, i) {
  const at = Date.now() - 10 * 86400000 + i;
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags, embedding)
     VALUES ('global', NULL, 'rule', ?, 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]', ?)`
  ).run(`statement ${i}`, at, at, at, vecToBlob(vec)).lastInsertRowid);
}

/** The pre-fix scan, verbatim in behaviour: the reference the new one must reproduce pair for pair. */
function referencePairs(memories, threshold) {
  const pairs = [];
  for (let i = 0; i < memories.length; i += 1) {
    const leftVec = blobToVec(memories[i].embedding);
    for (let j = i + 1; j < memories.length; j += 1) {
      const sim = cosineSimilarity(leftVec, blobToVec(memories[j].embedding));
      if (sim >= threshold) pairs.push({ a: memories[i].id, b: memories[j].id, cosine: sim });
    }
  }
  return pairs;
}

test('a long candidate scan lets a timer that was due before it fire while it runs', async () => {
  const db = openDb();
  reset(db);
  const next = rng(7);
  // 300 memories = 44,850 comparisons: several times the scan's yield interval, and no pair reaches 0.999, so no LLM
  // call (itself an await) can be what hands the loop a turn.
  for (let i = 0; i < 300; i += 1) insertMemory(db, randomVec(next, 8), i);

  let finished = false;
  let timerFiredDuringScan = null;
  setTimeout(() => { timerFiredDuringScan = !finished; }, 0);
  const totals = await runContradictionAudit(db, { payload: JSON.stringify({ lease_key: 'scan-yield' }) }, {
    callLlm: async () => { throw new Error('no pair should reach the model'); }
  });
  finished = true;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(totals.llm_calls, 0, 'precondition: the scan, not an LLM await, is the only thing that could yield');
  // mutation: drop the periodic `await setImmediate` in candidatePairs -> the run finishes before the timer fires
  assert.equal(timerFiredDuringScan, true);
  db.close();
});

test('the one-conversion scan returns exactly the pairs and cosines the per-pair-copy scan did', async () => {
  const db = openDb();
  reset(db);
  const next = rng(42);
  // Low dimension and a mid threshold, so a good share of pairs pass and a good share do not; two exact duplicates and
  // a zero vector cover the ends of the cosine range.
  for (let i = 0; i < 60; i += 1) insertMemory(db, randomVec(next, 4), i);
  const dup = randomVec(next, 4);
  insertMemory(db, dup, 60);
  insertMemory(db, dup, 61);
  insertMemory(db, new Float32Array(4), 62);
  const memories = db.prepare('SELECT id, embedding FROM memories ORDER BY id').all();

  const expected = referencePairs(memories, 0.5);
  const actual = (await candidatePairs(memories, 0.5)).map((pair) => ({ a: pair.a.id, b: pair.b.id, cosine: pair.cosine }));
  assert.ok(expected.length > 100 && expected.length < 1500, `precondition: a mixed fixture (${expected.length} pairs)`);
  // Bit-for-bit, order included: the cursor is a position in this order and the alerts store the cosine.
  // mutation: compute the norms in float32 (Math.fround) -> cosines differ in the last bits and this fails
  assert.deepEqual(actual, expected);
  db.close();
});

test('the settled-pair set read once per run answers exactly what the per-pair query answered', () => {
  const db = openDb();
  reset(db);
  const next = rng(3);
  const m = [];
  for (let i = 0; i < 8; i += 1) m.push(insertMemory(db, randomVec(next, 3), i));
  const alertId = (a, b) => Number(db.prepare(
    `INSERT INTO contradiction_alerts (mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at)
     VALUES (?, ?, 'global', 0.9, '{}', ?)`
  ).run(a, b, Date.now()).lastInsertRowid);
  acknowledgePair(db, { alertId: alertId(m[0], m[1]), a: m[0], b: m[1], action: 'keep_both', by: 'person' });
  acknowledgePair(db, { alertId: alertId(m[2], m[3]), a: m[2], b: m[3], action: 'keep_both', by: 'contradiction_audit' });
  acknowledgePair(db, { alertId: alertId(m[4], m[5]), a: m[4], b: m[5], winnerId: m[4], by: 'person' });
  writeAuditMany(db, 'memory_replacement_reverted', [m[6], m[7]], { by: 'person' });
  writeAuditMany(db, 'memory_pinned', [m[0], m[2]], {});

  const settled = personSettledPairs(db);
  let positives = 0;
  for (const a of m) {
    for (const b of m) {
      if (a === b) continue;
      const old = isPairSettledByPerson(db, a, b);
      if (old) positives += 1;
      assert.equal(settled.has(a, b), old, `pair ${a},${b}`);
    }
  }
  // keep_both by a person and the revert, each in both orientations; not the resolver's own keep_both, not a keep_a,
  // not an unrelated action naming two memories.
  assert.equal(positives, 4);
  db.close();
});

test('a pair alerted within the dedup window is not sent again; one alerted before the window is', async () => {
  writeFileSync(configPath, JSON.stringify({
    embedding: { enabled: false },
    contradiction: { audit: { cosine_threshold: 0.7, max_pairs_per_batch: 1, dedup_window_days: 30 }, auto_resolve: { mode: 'off' } }
  }));
  const db = openDb();
  reset(db);
  try {
    const same = new Float32Array([1, 0, 0]);
    const [m1, m2, m3] = [0, 1, 2].map((i) => insertMemory(db, same, i));
    const alertAt = (a, b, at) => db.prepare(
      `INSERT INTO contradiction_alerts (mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at)
       VALUES (?, ?, 'global', 1, '{}', ?)`
    ).run(a, b, at);
    alertAt(m2, m1, Date.now() - 86400000); // reversed orientation, 1 day ago: inside the window
    alertAt(m1, m3, Date.now() - 40 * 86400000); // 40 days ago: outside
    const calls = [];
    await runContradictionAudit(db, { payload: JSON.stringify({ lease_key: 'scan-dedup' }) }, {
      callLlm: async (prompt) => {
        calls.push(`${/"id_a":(\d+)/.exec(prompt)[1]}_${/"id_b":(\d+)/.exec(prompt)[1]}`);
        return JSON.stringify({ contradictions: [], compatible: [] });
      }
    });
    // mutation: drop the recently-alerted filter (read once per run) -> m1_m2 is paid for again, red
    assert.deepEqual(calls, [`${m1}_${m3}`, `${m2}_${m3}`]);
  } finally {
    writeFileSync(configPath, JSON.stringify({
      embedding: { enabled: false },
      contradiction: { audit: { cosine_threshold: 0.999 }, auto_resolve: { mode: 'off' } }
    }));
    db.close();
  }
});
