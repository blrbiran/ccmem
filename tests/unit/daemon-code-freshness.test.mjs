import test from 'node:test';
import assert from 'node:assert/strict';

// #581: the daemon's self-restart checks only the schema version, so a pure code fix with no
// migration (#524-style) never takes effect on a long-running daemon — status reports
// plist=in_sync, failed_24h=0, and looks healthy while the running process is on old code.
// This pins the pure freshness decision the status will report.
const { describeCodeFreshness } = await import('../../scripts/lib/admin/daemon.mjs');

const stamp = (mtimeMs, size) => ({ mtime_ms: mtimeMs, size });

test('equal code stamps and equal schema report not stale (#581)', () => {
  const r = describeCodeFreshness({
    recorded: stamp(100, 2000),
    current: stamp(100, 2000),
    startupSchema: 21,
    latestMigration: 21
  });
  assert.deepEqual(r, { code_stale: false, schema_stale: false, code_reason: null, schema_reason: null });
});

test("a changed mtime marks the running daemon's code stale (#581)", () => {
  const r = describeCodeFreshness({
    recorded: stamp(100, 2000),
    current: stamp(200, 2000),
    startupSchema: 21,
    latestMigration: 21
  });
  assert.equal(r.code_stale, true);
  assert.equal(r.schema_stale, false);
});

test("a changed size marks the running daemon's code stale even at the same mtime (#581)", () => {
  const r = describeCodeFreshness({
    recorded: stamp(100, 2000),
    current: stamp(100, 2001),
    startupSchema: 21,
    latestMigration: 21
  });
  assert.equal(r.code_stale, true);
});

test('startup schema behind a new migration marks the schema stale (#581)', () => {
  const r = describeCodeFreshness({
    recorded: stamp(100, 2000),
    current: stamp(100, 2000),
    startupSchema: 20,
    latestMigration: 21
  });
  assert.equal(r.code_stale, false);
  assert.equal(r.schema_stale, true);
});

test('a missing startup stamp reports stale with an explicit reason, not a silent false (#581)', () => {
  const r = describeCodeFreshness({
    recorded: null,
    current: stamp(100, 2000),
    startupSchema: 21,
    latestMigration: 21
  });
  assert.equal(r.code_stale, true);
  assert.equal(r.code_reason, 'unknown-startup-stamp');
});

test('a missing startup schema stamp is not misread as schema staleness (#581)', () => {
  // If we cannot tell the running schema, the schema verdict must not flip to stale on a
  // guess — that would send an operator to a migration that is not needed.
  const r = describeCodeFreshness({
    recorded: stamp(100, 2000),
    current: stamp(100, 2000),
    startupSchema: null,
    latestMigration: 21
  });
  assert.equal(r.schema_stale, false);
  assert.equal(r.schema_reason, 'unknown-startup-schema');
});
