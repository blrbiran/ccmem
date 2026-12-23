import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { assertDbUnchanged, dbBytes, frozenStore, isolatedEnv, latestShippedVersion, scriptsCopy } from '../helpers/frozen-store.mjs';

/**
 * #593 follow-up: the CLI's read-only verbs (`store: 'read'` in the command table) open a store the code is ahead of and print a
 * "read-only view" banner. That view used to be a read-WRITE connection, and some of those verbs wrote anyway: `stats`
 * and six `admin diagnose` flags ran tier-1.5 maintenance (a lease INSERT in task_runs, DELETEs on recent_injections),
 * `list` and `show` tried to. A "read-only view" that writes to the old schema is the very thing the migration gate
 * exists to prevent. Now the view is a SQLite read-only connection (a forgotten write fails loudly), and each verb skips
 * its incidental writes while a migration is pending, so it still answers.
 *
 * Criterion: every read-only verb, and every diagnose flag, exits 0 on a store with a migration pending -- additive or
 * not, DELETE-mode or with WAL frames not yet checkpointed -- and global.db + its WAL are byte-for-byte what they were
 * (spec 2026-12-03-read-on-pending-migration-design.md §6's definition, `assertDbUnchanged`).
 */
const additive = scriptsCopy({ after: (fn) => test.after(fn) });
const next = latestShippedVersion() + 1;
const rewriting = scriptsCopy({ after: (fn) => test.after(fn) }, {
  extraMigration: {
    name: `${String(next).padStart(3, '0')}_test_rewrite.sql`,
    // Not additive (it rewrites existing values): the hooks refuse it, the CLI's read-only view still answers.
    sql: `UPDATE memories SET trust_score = trust_score;\nUPDATE schema_meta SET version = ${next};\n`
  }
});

const VERBS = [
  ['stats'],
  ['stats', '--json'],
  ['stats', '--buckets'],
  ['list'],
  ['list', '--json'],
  ['list', '--quarantined'],
  ['list', '--never-injected'],
  ['list', 'zebracornical', '--score'],
  ['show', '{id}'],
  ['show', '{id}', '--json'],
  ['export', '--json'],
  ['export', '--json', '--scope', 'project'],
  ['audit', 'show', '1'],
  ['admin', 'recall-report'],
  ['admin', 'recall-report', '--by-agent', '--json'],
  ['admin', 'daemon', 'status'],
  ['admin', 'daemon', 'status', '--json'],
  ['admin', 'diagnose'],
  ['admin', 'diagnose', '--json'],
  ...['--migrations', '--key', '--sessions', '--security', '--tuning', '--metrics', '--retrieval', '--restart-history',
    '--synthesis', '--injections', '--context-history', '--feedback', '--cost'].map((flag) => ['admin', 'diagnose', flag]),
  ['admin', 'diagnose', '--embedding-circuit', 'status']
];

for (const [kind, copy] of [['additive', additive], ['non-additive', rewriting]]) {
  for (const journal of ['delete', 'wal-frames']) {
    test(`every read-only verb answers and writes nothing on a store with a ${kind} migration pending (${journal})`, (t) => {
      // No tier-1.5 lease for today: the store-building `stats` claimed one, and a taken lease would hide a verb that
      // still runs maintenance (it would skip as 'lease_taken' and write nothing).
      const { root, project, memoryId } = frozenStore(t, { journal, seed: (db) => db.exec('DELETE FROM task_runs') });
      const env = isolatedEnv(root);
      const failures = [];
      for (const template of VERBS) {
        const args = template.map((arg) => arg.replace('{id}', String(memoryId)));
        const before = dbBytes(root);
        const out = spawnSync(process.execPath, ['--no-warnings', copy.cli, ...args], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
        const label = `\`ccmem ${args.join(' ')}\``;
        const fileOnly = args[0] === 'admin' && args[1] === 'diagnose' && args.some((arg) => ['--feedback', '--cost'].includes(arg));
        // mutation: open the CLI's view read-write -> tier-1.5 is still skipped, but closing the connection checkpoints
        // the WAL frames into global.db: red (wal-frames)
        if (out.status !== 0) failures.push(`${label} exited ${out.status}: ${out.stderr}`);
        else if (fileOnly && /read-only view/.test(out.stderr)) failures.push(`${label} opened a store for a file-only report: ${out.stderr}`);
        else if (!fileOnly && !/read-only view/.test(out.stderr)) failures.push(`${label} printed no read-only banner: ${out.stderr}`);
        try {
          assertDbUnchanged(before, dbBytes(root), label);
        } catch (error) {
          failures.push(error.message);
        }
      }
      assert.deepEqual(failures, []);
    });
  }
}

for (const journal of ['delete', 'wal-frames']) {
  test(`stats says tier-1.5 maintenance was skipped, not "already up to date", while a migration is pending (${journal})`, (t) => {
    const { root, project } = frozenStore(t, { journal, seed: (db) => db.exec('DELETE FROM task_runs') });
    const env = isolatedEnv(root);
    const before = dbBytes(root);
    const run = (...args) => spawnSync(process.execPath, ['--no-warnings', additive.cli, ...args], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    // mutation: drop the pendingMigration guard in maybeRunTier15 -> on the read-only connection the lease INSERT fails
    // inside tryClaimLease and maintenance reports 'lease_taken' / "already up to date", a false all-clear: red
    const json = run('stats', '--json');
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).tier15, { ran: false, skipped: 'pending_migration' });
    const text = run('stats');
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Tier 1\.5 : ok opportunistic maintenance skipped \(read-only view until migrated\)/);
    assertDbUnchanged(before, dbBytes(root), `(${journal})`);
  });
}
