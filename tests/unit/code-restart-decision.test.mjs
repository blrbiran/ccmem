import test from 'node:test';
import assert from 'node:assert/strict';

process.env.CCMEM_TEST_MODE = '1';
const { codeRestartDecision, CODE_SETTLE_MS } = await import('../../scripts/daemon/self-restart.mjs');

// #581 (human ruling 2026-12-02: restart on its own, not only report STALE). The decision is pure; main.mjs feeds it the
// stamp it started with, the stamp on disk, and what the previous heartbeat saw.
const A = { mtime_ms: 1, size: 10, files: 3 };
const B = { mtime_ms: 2, size: 11, files: 3 };
const C = { mtime_ms: 3, size: 12, files: 3 };
const base = { startup: A, schemaVersion: 24, latestMigration: 24 };

test('unchanged code: nothing to do', () => {
  assert.deepEqual(codeRestartDecision({ ...base, current: A, now: 0 }), { restart: false, reason: null, seen: null });
});

test('changed code restarts only after it has stayed the same for the settle window', () => {
  const first = codeRestartDecision({ ...base, current: B, now: 1000 });
  // mutation: restart on first sight (settleMs 0) -> restart true here, red
  assert.deepEqual([first.restart, first.reason], [false, 'settling']);
  const early = codeRestartDecision({ ...base, current: B, seen: first.seen, now: 1000 + CODE_SETTLE_MS - 1 });
  assert.equal(early.restart, false);
  const settled = codeRestartDecision({ ...base, current: B, seen: early.seen, now: 1000 + CODE_SETTLE_MS });
  // mutation: never restart on code (return false) -> red
  assert.deepEqual([settled.restart, settled.reason], [true, 'code-changed']);
});

test('a checkout still being written restarts the settle clock on every change', () => {
  const first = codeRestartDecision({ ...base, current: B, now: 0 });
  const moved = codeRestartDecision({ ...base, current: C, seen: first.seen, now: CODE_SETTLE_MS + 5 });
  // mutation: keep the first sighting time when the stamp moves -> restart true onto a half-written tree, red
  assert.deepEqual([moved.restart, moved.reason, moved.seen.at], [false, 'settling', CODE_SETTLE_MS + 5]);
});

// Spec 2026-12-20-daemon-applies-migrations C2 (criterion rewritten under the 2026-12-20 human authorisation): new code
// that needs a migration is restarted onto like any other code; the new process applies the migration at start.
test('new code that needs a migration is restarted onto once it settles', () => {
  const first = codeRestartDecision({ ...base, current: B, latestMigration: 25, now: 0 });
  const later = codeRestartDecision({ ...base, current: B, latestMigration: 25, seen: first.seen, now: CODE_SETTLE_MS });
  // mutation: reinstate the migration-pending branch -> restart false, red
  assert.deepEqual([later.restart, later.reason], [true, 'code-changed']);
});

test('self_restart_on_code_change false keeps report-only', () => {
  const later = codeRestartDecision({ ...base, current: B, enabled: false, seen: { stamp: B, at: 0 }, now: CODE_SETTLE_MS });
  // mutation: ignore enabled -> restart true, red
  assert.equal(later.restart, false);
});

// #686: `current` moved to another (complete, published) tree. There is nothing to settle; a migration the target needs
// no longer holds the restart back (spec 2026-12-20 C2).
test('a root change restarts at once, also when the new tree needs a migration', () => {
  const startup = { ...A, root: '/data/releases/a' };
  const moved = codeRestartDecision({ ...base, startup, current: { root: '/data/releases/b' }, now: 0 });
  // mutation: drop the root branch -> the root-only stamp compares as different code and waits to settle, red
  assert.deepEqual(moved, { restart: true, reason: 'code-root-changed', seen: null });
  const pending = codeRestartDecision({ ...base, startup, current: { root: '/data/releases/b' }, latestMigration: 25, now: 0 });
  // mutation: reinstate the migration-pending branch on a root change -> restart false, red
  assert.deepEqual([pending.restart, pending.reason], [true, 'code-root-changed']);
  const same = codeRestartDecision({ ...base, startup, current: startup, now: 0 });
  assert.equal(same.restart, false);
});
