import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Tester #576: a memory derived from others (weekly/monthly synthesis, resurrect merge -- every `parentIds` caller)
// carries the agent its parents agree on; parents that disagree, or any parent with no agent, leave it NULL ("mixed or
// unknown"), never a guess. The rule lives once, in the single INSERT (memory-row.mjs).
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-consolidated-origin-'));
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');

const CWD = process.env.CCMEM_DATA_ROOT;
let n = 0;
const leaf = (db, originAgent) =>
  insertMemory(db, { cwd: CWD, content: `leaf fact number ${n += 1} about ${originAgent ?? 'nobody'}`, source: 'auto_inferred', embedSync: false, originAgent }).then((row) => row.id);
const derived = (db, parentIds, extra = {}) =>
  insertMemory(db, { cwd: CWD, content: `derived fact number ${n += 1}`, source: 'cron_consolidated', embedSync: false, parentIds, ...extra }).then((row) => row.id);
const originOf = (db, id) => db.prepare('SELECT origin_agent FROM memories WHERE id = ?').get(id).origin_agent;

test('a derived memory inherits the agent all its parents share', async () => {
  const db = openDb();
  try {
    const a = await leaf(db, 'codex');
    const b = await leaf(db, 'codex');
    assert.equal(originOf(db, await derived(db, [a, b])), 'codex');
  } finally {
    db.close();
  }
});

test('parents that disagree, or a parent with no agent, leave it NULL', async () => {
  const db = openDb();
  try {
    const codex = await leaf(db, 'codex');
    const claude = await leaf(db, 'claude-code');
    const unknown = await leaf(db, null);
    assert.equal(originOf(db, await derived(db, [codex, claude])), null);
    assert.equal(originOf(db, await derived(db, [codex, unknown])), null);
    assert.equal(originOf(db, await leaf(db, null)), null, 'no parents: NULL as before');
  } finally {
    db.close();
  }
});

test('an explicit originAgent wins over the parents', async () => {
  const db = openDb();
  try {
    const a = await leaf(db, 'codex');
    assert.equal(originOf(db, await derived(db, [a], { originAgent: 'pi' })), 'pi');
  } finally {
    db.close();
  }
});
