import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'ccmem-never-injected-'));
process.env.CCMEM_DATA_ROOT = root;
const { openDb } = await import('../../scripts/lib/db.mjs');
const { NEVER_INJECTED_SQL, countNeverInjected, listNeverInjected } = await import('../../scripts/lib/recent-injections.mjs');
test.after(() => rmSync(root, { recursive: true, force: true }));

const DAY = 86400000;

test('never injected: neither injected nor judged inside the window, whatever form the id was stored in', () => {
  const db = openDb();
  const now = Date.now();
  const memory = db.prepare(`INSERT INTO memories (id, scope, type, source, last_touched_at, content, trust_score, status, decay_status, created_at, updated_at)
    VALUES (?, 'global', 'rule', 'auto_inferred', 0, ?, 0.5, ?, ?, ?, ?)`);
  const add = (id, status = 'active', decay = 'active') => memory.run(id, `m${id}`, status, decay, now + id, now);
  for (const id of [1, 2, 3, 4, 5]) add(id);
  add(6, 'active', 'quarantine');
  const inject = db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at) VALUES ('s', ?, 'test', ?, ?)`);
  inject.run(1, '[1, "2", null]', now - DAY); // a null must not empty the answer (NOT IN)
  inject.run(2, '[3]', now - 40 * DAY); // outside the window
  assert.equal(countNeverInjected(db, 30), 3);
  assert.deepEqual(listNeverInjected(db, { days: 30 }).map((row) => row.id), [3, 4, 5]);
  assert.deepEqual(listNeverInjected(db, { days: 60 }).map((row) => row.id), [4, 5]);
  // The cost: one pass over the injections, not one per memory.
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) ${NEVER_INJECTED_SQL}`).all(0, 0).map((row) => row.detail);
  assert.ok(!plan.some((step) => /CORRELATED/.test(step)), plan.join('\n'));
  db.close();
});
