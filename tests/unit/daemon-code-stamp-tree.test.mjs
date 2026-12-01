import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #581 (narrowed by the 2026-12-01 audit): the stamp was main.mjs's mtime+size alone, so a fix in
// loop.mjs or lib/ (exactly what #496 shipped) left status reporting a fresh daemon running old code.
// The stamp now covers every file the daemon loads: scripts/daemon, scripts/lib, scripts/migrations
// and config.default.json.
const { daemonCodeStamp } = await import('../../scripts/daemon/self-restart.mjs');
const { describeCodeFreshness } = await import('../../scripts/lib/admin/daemon.mjs');

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'ccmem-stamp-'));
  for (const dir of ['scripts/daemon', 'scripts/lib/cmd', 'scripts/migrations', 'scripts/analysis']) mkdirSync(join(root, dir), { recursive: true });
  const files = ['scripts/daemon/main.mjs', 'scripts/daemon/loop.mjs', 'scripts/lib/cmd/save.mjs', 'scripts/migrations/001.sql', 'config.default.json', 'scripts/analysis/eval.mjs'];
  for (const f of files) { writeFileSync(join(root, f), 'x'); utimesSync(join(root, f), 1000, 1000); }
  return root;
}
const fresh = (a, b) => describeCodeFreshness({ recorded: a, current: b, startupSchema: 23, latestMigration: 23 }).code_stale;

test('a change to loop.mjs, a nested lib file, a migration or the default config makes the code stale (#581)', () => {
  for (const changed of ['scripts/daemon/loop.mjs', 'scripts/lib/cmd/save.mjs', 'scripts/migrations/001.sql', 'config.default.json']) {
    const root = tree();
    try {
      const before = daemonCodeStamp(root);
      utimesSync(join(root, changed), 2000, 2000);
      // mutation: stamp main.mjs alone again -> loop.mjs / lib / migration / config changes read fresh, red
      assert.equal(fresh(before, daemonCodeStamp(root)), true, changed);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('an untouched tree, or a file the daemon does not load, stays fresh (#581)', () => {
  const root = tree();
  try {
    const before = daemonCodeStamp(root);
    assert.equal(fresh(before, daemonCodeStamp(root)), false);
    utimesSync(join(root, 'scripts/analysis/eval.mjs'), 3000, 3000);
    // mutation: stamp every file under scripts/ -> the offline analysis script makes the daemon look stale, red
    assert.equal(fresh(before, daemonCodeStamp(root)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an added file under lib/ makes the code stale even with an older mtime (#581)', () => {
  const root = tree();
  try {
    const before = daemonCodeStamp(root);
    writeFileSync(join(root, 'scripts/lib/new.mjs'), 'y'); utimesSync(join(root, 'scripts/lib/new.mjs'), 500, 500);
    assert.equal(fresh(before, daemonCodeStamp(root)), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
