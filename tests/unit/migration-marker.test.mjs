import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { failedForThisCode, liveRunningMigration, RUNNING_MAX_AGE_MS } from '../../scripts/daemon/migration-marker.mjs';
import { MIGRATION_REMEDY } from '../../scripts/lib/db.mjs';

// Spec docs/superpowers/specs/2026-12-20-daemon-applies-migrations-design.md rev3, C4 and C6.
const now = 1_900_000_000_000;
const running = { state: 'running', pid: process.pid, hostname: 'h', from: 25, to: 26, code: { root: '/a' }, started_at: now - 1000 };

test('C4: a running record is live only on this host, with a pid that exists, and under an hour old', () => {
  assert.equal(liveRunningMigration(running, { now, host: 'h' }), running);
  // mutation: drop the hostname check -> a record from another machine holds release verify and admin migrate, red
  assert.equal(liveRunningMigration(running, { now, host: 'other' }), null);
  // mutation: drop the age bound -> a reused pid keeps "migrating" forever, red
  assert.equal(liveRunningMigration({ ...running, started_at: now - RUNNING_MAX_AGE_MS }, { now, host: 'h' }), null);
  // A pid that no longer exists (a crash).
  assert.equal(liveRunningMigration({ ...running, pid: 2 ** 22 + 12345 }, { now, host: 'h' }), null);
  assert.equal(liveRunningMigration({ ...running, state: 'failed' }, { now, host: 'h' }), null);
  assert.equal(liveRunningMigration(null, { now, host: 'h' }), null);
});

test('C3/C4: a failed record blocks only the same migration on the same code', () => {
  const failed = { ...running, state: 'failed', error: 'x' };
  assert.equal(failedForThisCode(failed, { from: 25, to: 26, code: { root: '/a' } }), failed);
  assert.equal(failedForThisCode(failed, { from: 25, to: 26, code: { root: '/b' } }), null);
  assert.equal(failedForThisCode(failed, { from: 25, to: 27, code: { root: '/a' } }), null);
  assert.equal(failedForThisCode(running, { from: 25, to: 26, code: { root: '/a' } }), null);
});

test('C6: the remedy for a pending migration is written once, in db.mjs', () => {
  const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (/\.(mjs|js|ts)$/.test(name)) files.push(file);
    }
  };
  walk(scripts);
  // mutation: put the old two-step text back into any message -> red
  const stale = files.filter((file) => readFileSync(file, 'utf8').includes('daemon stop && ccmem admin migrate'));
  assert.deepEqual(stale, []);
  const literal = files.filter((file) => readFileSync(file, 'utf8').includes(MIGRATION_REMEDY));
  assert.deepEqual(literal.map((file) => path.relative(scripts, file)), ['lib/db.mjs']);
});
