import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_TEST_MODE = '1';
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-stable-'));
process.env.CCMEM_DATA_ROOT = dataRoot;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const { selectStableRows } = await import('../../scripts/lib/stable-section.mjs');
const { cmdOrcaCorrectionUpsert } = await import('../../scripts/lib/cmd/orca-correction.mjs');

process.on('exit', () => rmSync(dataRoot, { recursive: true, force: true }));

function seedProjectRule(db, projectKey, content, extra = '') {
  const now = Date.now();
  const row = db.prepare(
    `INSERT INTO memories (
      scope, project_key, type, content, pinned, source,
      trust_score, decay_status, helpful_count, unhelpful_count,
      last_touched_at, created_at, updated_at
    ) VALUES ('project', ?, 'rule', ?, 0, 'user_explicit', 0.9, 'active', 0, 0, ?, ?, ?)`
  ).run(projectKey, content + extra, now, now, now);
  return Number(row.lastInsertRowid);
}

function archivedIds(db, projectKey) {
  return selectStableRows(db, projectKey).map((row) => row.id).sort((a, b) => a - b);
}

// #588/#585: selectStableRows reads the injection cache's member_ids with a bare `id IN (...)`, so a row the cache
// still names is injected even after it was archived or expired. rebuildInjectionCache (the cache writer) filters
// status/decay_status; the reader did not, so a stale cache leaked non-injectable rows into every new session.
test('selectStableRows drops rows the cache still names but which are no longer injectable', async () => {
  const db = openDb();
  try {
    db.prepare('DELETE FROM memories').run();
    db.prepare('DELETE FROM injection_cache').run();
    const key = 'github.com/blrbiran/stable-status';
    const active = seedProjectRule(db, key, 'keep this one');
    const stale = seedProjectRule(db, key, 'this one was forgotten');
    rebuildInjectionCache(db, key);

    assert.deepEqual(archivedIds(db, key), [active, stale]);

    // The archive that would normally come with a rebuild (cmdForget does it): without the reader filter this row
    // survives into the stable section.
    db.prepare(`UPDATE memories SET decay_status = 'archived', updated_at = ? WHERE id = ?`).run(Date.now(), stale);
    assert.deepEqual(archivedIds(db, key), [active]);
  } finally {
    db.close();
  }
});

// An Orca correction is retrieval_only by design, so it never enters the stable section (the earlier orca-correction
// criteria pin that). What this one measures is the leak the reader filter closes: the same project's ordinary rule
// survives a stale cache, and an archived sibling does not.
test('an archived sibling row leaves the stable section while the live rule stays', async () => {
  const db = openDb();
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-corr-'));
  try {
    db.prepare('DELETE FROM memories').run();
    db.prepare('DELETE FROM injection_cache').run();
    await cmdOrcaCorrectionUpsert(db, { cwd, input: { version: 1, id: 'c1', content: 'first correction text' } });
    const key = 'github.com/blrbiran/correction-sibling';
    const live = seedProjectRule(db, key, 'a live project rule');
    const gone = seedProjectRule(db, key, 'a rule the person forgot');
    rebuildInjectionCache(db, key);
    assert.deepEqual(archivedIds(db, key), [live, gone]);
    db.prepare(`UPDATE memories SET decay_status = 'archived', updated_at = ? WHERE id = ?`).run(Date.now(), gone);
    assert.deepEqual(archivedIds(db, key), [live]);
  } finally {
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a stale cache row alone (no rebuild at all) is dropped by the reader', async () => {
  const db = openDb();
  try {
    db.prepare('DELETE FROM memories').run();
    db.prepare('DELETE FROM injection_cache').run();
    const key = 'github.com/blrbiran/stale-cache-only';
    const active = seedProjectRule(db, key, 'still active');
    const expired = seedProjectRule(db, key, 'candidate expired');
    db.prepare(`UPDATE memories SET decay_status = 'candidate_expire', updated_at = ? WHERE id = ?`).run(Date.now(), expired);
    // Insert the cache as the daemon would, but do not rebuild (that is the whole failure mode).
    db.prepare(
      `INSERT INTO injection_cache (scope, rendered_text, member_ids, rendered_at) VALUES (?, 'x', ?, ?)`
    ).run(`project:${key}`, JSON.stringify([active, expired]), Date.now());
    assert.deepEqual(archivedIds(db, key), [active]);
  } finally {
    db.close();
  }
});

// Tester #585, third round: the reader's hand-copied WHERE had two of the writer's three terms, so a retrieval-only row
// that a stale cache still named stayed injectable from the reader while the writer had already dropped it. The three
// callers now share `injectableWhere`, and this pins the term the copy was missing.
test('a retrieval-only row a stale cache still names is dropped by the reader', async () => {
  const db = openDb();
  try {
    db.prepare('DELETE FROM memories').run();
    db.prepare('DELETE FROM injection_cache').run();
    const key = 'github.com/blrbiran/retrieval-only-stale';
    const live = seedProjectRule(db, key, 'an ordinary rule');
    const correction = seedProjectRule(db, key, 'an Orca correction', '');
    db.prepare(`UPDATE memories SET source = 'external', tags = ? WHERE id = ?`).run(JSON.stringify(['retrieval_only']), correction);
    // The writer would never put it in member_ids; a cache written before the tag, or by any other path, can.
    assert.deepEqual(rebuildInjectionCache(db, key) ?? null, null);
    db.prepare(`DELETE FROM injection_cache`).run();
    db.prepare(
      `INSERT INTO injection_cache (scope, rendered_text, member_ids, rendered_at) VALUES (?, 'x', ?, ?)`
    ).run(`project:${key}`, JSON.stringify([live, correction]), Date.now());
    assert.deepEqual(archivedIds(db, key), [live]);
  } finally {
    db.close();
  }
});

// And the writer itself: the same two rows through a real rebuild never name the correction.
test('a rebuild never projects a retrieval-only row, so the reader predicate and the writer agree', async () => {
  const db = openDb();
  try {
    db.prepare('DELETE FROM memories').run();
    db.prepare('DELETE FROM injection_cache').run();
    const key = 'github.com/blrbiran/retrieval-only-rebuild';
    const live = seedProjectRule(db, key, 'an ordinary rule');
    const correction = seedProjectRule(db, key, 'an Orca correction');
    db.prepare(`UPDATE memories SET source = 'external', tags = ? WHERE id = ?`).run(JSON.stringify(['retrieval_only']), correction);
    rebuildInjectionCache(db, key);
    const cached = db.prepare(`SELECT member_ids FROM injection_cache WHERE scope = ?`).get(`project:${key}`);
    assert.deepEqual(JSON.parse(cached.member_ids), [live]);
    assert.deepEqual(archivedIds(db, key), [live]);
  } finally {
    db.close();
  }
});
