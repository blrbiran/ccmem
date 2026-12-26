import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-resurrect-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const env = {
  ...process.env,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot
};

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdSave } = await import('../../scripts/lib/cmd/save.mjs');
const { cmdResurrect } = await import('../../scripts/lib/cmd/resurrect.mjs');
const { resolveProjectKey } = await import('../../scripts/lib/project-key.mjs');

function resetResurrectTables(db) {
  db.prepare(`DELETE FROM task_runs`).run();
  db.prepare(`DELETE FROM audit_log_targets`).run();
  db.prepare(`DELETE FROM audit_log`).run();
  db.prepare(`DELETE FROM injection_cache`).run();
  db.prepare(`DELETE FROM memories`).run();
}

async function seedQuarantinedMemory(db, now = Date.now()) {
  const saved = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Quarantined project note',
    scope: 'project'
  });
  const quarantinedAt = now - (26 * 86400000);

  db.prepare(
    `UPDATE memories
     SET decay_status = 'quarantine', quarantined_at = ?, trust_score = ?
     WHERE id = ?`
  ).run(quarantinedAt, 0.12, saved.id);

  const audit = db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'security_quarantine_in', ?, ?)`
  ).run(
    quarantinedAt,
    JSON.stringify([saved.id]),
    JSON.stringify({ reason: 'tier3_auto' })
  );

  db.prepare(
    `INSERT INTO audit_log_targets (audit_id, mem_id)
     VALUES (?, ?)`
  ).run(Number(audit.lastInsertRowid), saved.id);

  return saved.id;
}

async function seedRevalidationFlaggedMemory(db, now = Date.now()) {
  const saved = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Potentially stale SSH note',
    scope: 'project',
    type: 'fact'
  });

  db.prepare(`UPDATE memories SET trust_score = ?, pinned = ? WHERE id = ?`).run(0.72, 1, saved.id);

  const audit = db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'revalidation_flagged', ?, ?)`
  ).run(
    now - 3600000,
    JSON.stringify([saved.id]),
    JSON.stringify({ trigger_pattern: 'ssh-key', reason: 'pattern changed meaning' })
  );

  db.prepare(
    `INSERT INTO audit_log_targets (audit_id, mem_id)
     VALUES (?, ?)`
  ).run(Number(audit.lastInsertRowid), saved.id);

  return saved.id;
}

test('cmdResurrect records the local calendar day lease at early-morning local times', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const fixedNow = new Date(2026, 5, 8, 2, 17, 0, 0);
  const fixedNowMs = fixedNow.getTime();
  const OriginalDate = global.Date;

  class FixedDate extends OriginalDate {
    constructor(...args) {
      super(...(args.length ? args : [fixedNow]));
    }

    static now() {
      return fixedNowMs;
    }

    static parse(value) {
      return OriginalDate.parse(value);
    }

    static UTC(...args) {
      return OriginalDate.UTC(...args);
    }
  }

  global.Date = FixedDate;

  try {
    const result = await cmdResurrect(db, {
      quarantined: true,
      limit: 1,
      decide: () => 's'
    });
    const lease = db.prepare(
      `SELECT date_key, status, completed_at
       FROM task_runs
       WHERE type = 'tier1_5_maintenance'
       ORDER BY id DESC
       LIMIT 1`
    ).get();

    assert.equal(result.tier15.ran, true);
    assert.equal(lease.date_key, '2026-06-08');
    assert.equal(lease.status, 'completed');
    assert.equal(typeof lease.completed_at, 'number');
  } finally {
    global.Date = OriginalDate;
    db.close();
  }
});

test('cli resurrect --quarantined restores quarantined memories', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const memId = await seedQuarantinedMemory(db);
  db.close();

  const startedAt = Date.now();
  const output = execFileSync(NODE, [CLI, 'resurrect', '--quarantined', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'k\n'
  });

  const verifyDb = openDb();
  const row = verifyDb.prepare(
    `SELECT decay_status, quarantined_at, trust_score, last_touched_at
     FROM memories
     WHERE id = ?`
  ).get(memId);
  const audit = verifyDb.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'security_quarantine_resurrect'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
  verifyDb.close();

  assert.match(output, /reason: tier3_auto/);
  assert.match(output, /ccmem: resurrected 1, archived 0, skipped 0/);
  assert.equal(row.decay_status, 'active');
  assert.equal(row.quarantined_at, null);
  assert.ok(row.last_touched_at >= startedAt, 'keeping it counts as a use');
  // #570: keeping a quarantined row restores its status only; trust is derived, not set by the person's verdict.
  assert.equal(row.trust_score, 0.12);
  assert.equal(JSON.parse(audit.details).user_action, 'keep');
});

// #570: bare `resurrect` ran the grey-zone mode (trust 0.1-0.2), which went with the accumulator. It must not silently do
// nothing or fall into another mode: it exits 64 naming the modes that remain.
test('cli bare resurrect is a usage error that lists the remaining modes (#570)', () => {
  let failure = null;
  try {
    execFileSync(NODE, [CLI, 'resurrect'], { cwd: REPO_ROOT, env, encoding: 'utf8', input: '', stdio: 'pipe' });
  } catch (error) {
    failure = error;
  }

  assert.equal(failure?.status, 64);
  assert.match(String(failure?.stderr), /resurrect needs a mode: --quarantined \| --revalidation\n/);
});

test('cli resurrect --revalidation applies keep and quarantine decisions', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const memId = await seedRevalidationFlaggedMemory(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--revalidation', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'q\n'
  });

  const verifyDb = openDb();
  const row = verifyDb.prepare(
    `SELECT decay_status, quarantined_at
     FROM memories
     WHERE id = ?`
  ).get(memId);
  const audit = verifyDb.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'revalidation_resurrect'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
  verifyDb.close();

  assert.match(output, /flagged .* — ssh-key/);
  assert.match(output, /\[k\]eep \/ \[f\]orget \/ \[q\]uarantine \/ \[s\]kip:/);
  assert.match(output, /ccmem: revalidation keep=0 forget=0 quarantine=1 skipped=0/);
  assert.equal(row.decay_status, 'quarantine');
  assert.equal(typeof row.quarantined_at, 'number');
  assert.equal(JSON.parse(audit.details).user_action, 'quarantine');
});

test('cli resurrect --revalidation looks back 30 days unless --days says otherwise (#799)', async () => {
  const db = openDb();
  resetResurrectTables(db);
  await seedRevalidationFlaggedMemory(db);
  db.prepare("UPDATE audit_log SET ts = ? WHERE action = 'revalidation_flagged'").run(Date.now() - 40 * 86400000);
  db.close();
  const review = (...args) => execFileSync(NODE, [CLI, 'resurrect', '--revalidation', ...args], { cwd: REPO_ROOT, env, encoding: 'utf8', input: 's\n' });

  assert.equal(review(), 'ccmem: no revalidation flags pending\n');
  assert.match(review('--days', '60'), /skipped=1/);
  assert.throws(() => execFileSync(NODE, [CLI, 'resurrect', '--quarantined', '--days', '60'], { cwd: REPO_ROOT, env, encoding: 'utf8', stdio: 'pipe' }),
    (error) => error.status === 64 && /--days needs --revalidation/.test(error.stderr));
});

test('a row that changed while the person was deciding keeps that later change', async () => {
  const { cmdResurrect } = await import('../../scripts/lib/cmd/resurrect.mjs');
  const db = openDb();
  try {
    resetResurrectTables(db);
    const flagged = await seedRevalidationFlaggedMemory(db);
    const quarantined = await cmdSave(db, { cwd: REPO_ROOT, content: 'left the quarantine meanwhile', scope: 'project', type: 'fact' });
    const set = (id, state) => db.prepare('UPDATE memories SET decay_status = ? WHERE id = ?').run(state, id);
    const state = (id) => db.prepare('SELECT decay_status FROM memories WHERE id = ?').get(id).decay_status;
    set(quarantined.id, 'quarantine');
    const kept = await cmdResurrect(db, { cwd: REPO_ROOT, quarantined: true, decide: () => { set(quarantined.id, 'archived'); return 'k'; } });
    assert.deepEqual([kept.items[0].action, state(quarantined.id)], ['skip', 'archived']);
    const moved = await cmdResurrect(db, { cwd: REPO_ROOT, revalidation: true, decide: () => { set(flagged, 'archived'); return 'q'; } });
    assert.deepEqual([moved.items[0].action, state(flagged)], ['skip', 'archived']);
  } finally { db.close(); }
});

test('cli resurrect --revalidation prints no pending flags when empty', () => {
  const db = openDb();
  resetResurrectTables(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--revalidation'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: ''
  });

  assert.equal(output, 'ccmem: no revalidation flags pending\n');
});

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));
