import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveFacts, intervalsFor, visibleAt } from '../../scripts/analysis/history-eval/visibility.mjs';

// A replay is only a fair comparison if every arm sees the store as it stood when the prompt was asked, and each arm
// undoes exactly one governance stage. Each case below pins one rule that would otherwise bias a verdict.
const DAY = 86_400_000;
const FROZEN = 100 * DAY;
const row = (id, over = {}) => ({
  id, created_at: 10 * DAY, updated_at: 10 * DAY, status: 'active', decay_status: 'active', expires_at: null,
  source: 'auto_inferred', root_id: null, ...over
});
const audit = (action, ts, ids, details = {}) => ({ action, ts, affected_ids: JSON.stringify(ids), details: JSON.stringify(details) });
const merge = (ts, product, sources, version = 2) => audit('synthesis_dedup_merged', ts, [product], { superseded_ids: sources, ...(version ? { version } : {}) });
const facts = (rows, audits = [], deliveries = []) => deriveFacts({ rows, audits, deliveries, frozenAt: FROZEN, archiveWaitMs: 30 * DAY });
const seen = (f, id, day, population) => visibleAt(intervalsFor(f, population), id, day * DAY);

test('a memory is invisible before it was written', () => {
  const f = facts([row(1)]);
  assert.equal(seen(f, 1, 9), false);
  assert.equal(seen(f, 1, 10), true);
});

test('expiry hides at the date, but never before expiry existed as a feature', () => {
  const f = facts(
    [row(1, { decay_status: 'archived', expires_at: 20 * DAY }), row(2, { decay_status: 'archived', expires_at: 60 * DAY }), row(3, { expires_at: 200 * DAY })],
    [audit('memory_expired', 50 * DAY, [1]), audit('memory_expired', 60 * DAY + 5, [2])]
  );
  assert.equal(seen(f, 1, 49), true, 'date passed before the feature shipped: production still showed it');
  assert.equal(seen(f, 1, 50), false);
  assert.equal(seen(f, 2, 60), false, 'read paths drop the row at its date, not at the later archive step');
  assert.equal(seen(f, 3, 99), true, 'a future date hides nothing yet');
});

test('a row judged stale is hidden from that moment, about the archive wait before it was archived', () => {
  const f = facts([row(1, { decay_status: 'archived', updated_at: 80 * DAY }), row(2, { decay_status: 'candidate_expire', updated_at: 70 * DAY })]);
  assert.equal(seen(f, 1, 49), true);
  assert.equal(seen(f, 1, 51), false);
  assert.equal(seen(f, 2, 69), true);
  assert.equal(seen(f, 2, 71), false);
  assert.ok(f.approximate.has(1));
});

test('a row judged stale before it expired has lost that time; it is counted, not guessed', () => {
  const f = facts([row(1, { decay_status: 'archived', expires_at: 80 * DAY })], [audit('memory_expired', 80 * DAY, [1], { previous_decay_status: 'candidate_expire' })]);
  assert.equal(seen(f, 1, 79), true);
  assert.deepEqual([...f.staleBeforeExpiry], [1]);
});

test('the earliest applicable exit wins', () => {
  const f = facts([row(1, { decay_status: 'archived', expires_at: 75 * DAY, updated_at: 80 * DAY })]);
  assert.equal(seen(f, 1, 60), false);
});

test('no-aging brings back aged rows but never quarantined ones', () => {
  const f = facts(
    [row(1, { decay_status: 'archived', updated_at: 80 * DAY }), row(2, { decay_status: 'quarantine' }), row(3, { decay_status: 'archived', updated_at: 80 * DAY })],
    [audit('security_quarantine_in', 20 * DAY, [2]), audit('revalidation_quarantine_in', 20 * DAY, [3]), audit('security_quarantine_sunset', 80 * DAY, [3])]
  );
  assert.equal(seen(f, 1, 90, { aging: false }), true);
  for (const population of [{}, { aging: false }, { aging: false, merge: false, abstract: false }]) {
    assert.equal(seen(f, 2, 90, population), false);
    assert.equal(seen(f, 3, 90, population), false);
  }
  assert.equal(seen(f, 2, 19), true);
});

test('a released quarantine is a gap, not an exit', () => {
  const f = facts([row(1)], [audit('security_quarantine_in', 20 * DAY, [1]), audit('security_quarantine_released', 30 * DAY, [1])]);
  assert.deepEqual([19, 25, 31].map((day) => seen(f, 1, day)), [true, false, true]);
});

test('a reverted trust-floor archive hides only after the last recorded delivery', () => {
  const f = facts([row(1)], [audit('trust_floor_archive_reverted', 50 * DAY, [1])], [{ id: 1, ts: 30 * DAY }, { id: 1, ts: 55 * DAY }]);
  assert.deepEqual([30, 40, 50].map((day) => seen(f, 1, day)), [true, false, true]);
});

test('no-merge restores leaves through a chain and removes every product; an unversioned merge stays as it was', () => {
  const f = facts(
    [
      row(1, { status: 'superseded' }), row(2, { status: 'superseded' }), row(3, { status: 'superseded', created_at: 20 * DAY, root_id: 1 }),
      row(4, { status: 'superseded' }), row(5, { created_at: 30 * DAY, root_id: 1 }),
      row(6, { status: 'superseded' }), row(7)
    ],
    [merge(20 * DAY, 3, [1, 2]), merge(30 * DAY, 5, [3, 4]), merge(15 * DAY, 7, [6], null)]
  );
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => seen(f, id, 40)), [false, false, false, false, true]);
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => seen(f, id, 40, { merge: false })), [true, true, false, true, false]);
  assert.deepEqual([6, 7].map((id) => seen(f, id, 40, { merge: false })), [false, true], 'the kept row was overwritten; there is no original to restore');
});

test('no-abstract removes synthesised rows and products made only of them, keeps mixed products', () => {
  const abstract = { source: 'cron_consolidated' };
  const f = facts(
    [
      row(1, abstract), row(2, { ...abstract, status: 'superseded' }), row(3, { ...abstract, status: 'superseded' }), row(4, { ...abstract, created_at: 20 * DAY }),
      row(5, { ...abstract, status: 'superseded' }), row(6, { status: 'superseded' }), row(7, { ...abstract, created_at: 20 * DAY })
    ],
    [merge(20 * DAY, 4, [2, 3]), merge(20 * DAY, 7, [5, 6])]
  );
  assert.deepEqual([1, 2, 4, 7].map((id) => seen(f, id, 40, { abstract: false })), [false, false, false, true]);
  assert.equal(seen(f, 6, 15, { abstract: false }), true);
  assert.equal(f.mixedProducts, 1);
});

test('the latest bound keeps an approximated exit visible until the row was archived', () => {
  const f = facts([row(1, { decay_status: 'archived', updated_at: 80 * DAY })]);
  const latest = intervalsFor(f, { latest: true });
  assert.equal(seen(f, 1, 60), false);
  assert.deepEqual([60, 81].map((day) => visibleAt(latest, 1, day * DAY)), [true, false]);
});

test('a recorded flag is the exit, to the moment; nothing is approximated', () => {
  const flag = audit('lifecycle_flagged', 45 * DAY, [1, 2]);
  const f = facts(
    [row(1, { decay_status: 'archived', updated_at: 90 * DAY }), row(2, { decay_status: 'candidate_expire', updated_at: 70 * DAY })],
    [flag]
  );
  for (const id of [1, 2]) assert.deepEqual([44, 45, 95].map((day) => seen(f, id, day)), [true, false, false]);
  assert.equal(seen(f, 1, 95, { aging: false }), true, 'the flag is part of the aging stage');
  assert.deepEqual([...f.approximate], []);
  const expired = facts([row(1, { decay_status: 'archived', expires_at: 80 * DAY })],
    [flag, audit('memory_expired', 80 * DAY, [1], { previous_decay_status: 'candidate_expire' })]);
  assert.equal(seen(expired, 1, 50), false);
  assert.deepEqual([...expired.staleBeforeExpiry], [], 'its time was recorded, not lost');
});

test('a reverted flag is a gap; reverting only the archive step brings nothing back', () => {
  const undo = (ts, to) => audit('lifecycle_reverted', ts, [1], { lifecycle: { from: {}, to } });
  const f = facts([row(1)], [audit('lifecycle_flagged', 40 * DAY, [1]), undo(50 * DAY, 'candidate_expire'), undo(60 * DAY, 'active')]);
  assert.deepEqual([39, 45, 55, 61].map((day) => seen(f, 1, day)), [true, false, false, true]);
});
