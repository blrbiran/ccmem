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
  db.prepare(`DELETE FROM contradiction_alerts`).run();
  db.prepare(`DELETE FROM cross_scope_alerts`).run();
  db.prepare(`DELETE FROM promote_candidates`).run();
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

async function seedCrossScopeAlert(db, now = Date.now()) {
  const globalMem = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Global safety rule',
    scope: 'global'
  });
  const projectMem = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Project shell alias note',
    scope: 'project'
  });

  db.prepare(`UPDATE memories SET trust_score = ? WHERE id = ?`).run(0.9, globalMem.id);
  db.prepare(`UPDATE memories SET trust_score = ? WHERE id = ?`).run(0.6, projectMem.id);

  const alert = db.prepare(
    `INSERT INTO cross_scope_alerts (
      global_mem_id, project_mem_id, project_key, similarity, evidence, detected_at
     ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(globalMem.id, projectMem.id, 'demo/repo', 0.91, 'shared shell command', now - 3600000);

  return {
    alertId: Number(alert.lastInsertRowid),
    globalMemId: globalMem.id,
    projectMemId: projectMem.id
  };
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

async function seedPromoteCandidate(db, { dangerous = false, candidateProjectKey = null, similarProjectKey = 'demo/other' } = {}) {
  const cwd = REPO_ROOT;
  const saved = await cmdSave(db, {
    cwd,
    content: dangerous ? 'sudo rm -rf /tmp/cache' : 'Use feature folders across repos',
    scope: 'project',
    type: dangerous ? 'episode' : 'fact'
  });

  if (dangerous) {
    db.prepare(`UPDATE memories SET tags = ? WHERE id = ?`).run('["dangerous_command"]', saved.id);
  }

  const inserted = db.prepare(
    `INSERT INTO promote_candidates (mem_id, project_key, similar_in, trigger, detected_at)
     VALUES (?, ?, ?, 'cosine_cross_project', ?)`
  ).run(
    saved.id,
    candidateProjectKey ?? resolveProjectKey(cwd),
    JSON.stringify([{ project_key: similarProjectKey, mem_id: 999, cosine: 0.923 }]),
    Date.now() - 120000
  );

  return {
    candidateId: Number(inserted.lastInsertRowid),
    memId: saved.id
  };
}

async function seedContradictionAlert(db, now = Date.now()) {
  const memA = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Use 4 spaces for indentation',
    scope: 'project',
    type: 'rule'
  });
  const memB = await cmdSave(db, {
    cwd: REPO_ROOT,
    content: 'Use 2 spaces for indentation',
    scope: 'project',
    type: 'rule'
  });

  const inserted = db.prepare(
    `INSERT INTO contradiction_alerts (
      mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at
     ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    memA.id,
    memB.id,
    resolveProjectKey(REPO_ROOT),
    0.88,
    JSON.stringify({ llm_reason: 'indentation guidance conflicts' }),
    now - 1800000
  );

  return {
    alertId: Number(inserted.lastInsertRowid),
    memAId: memA.id,
    memBId: memB.id
  };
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

  const output = execFileSync(NODE, [CLI, 'resurrect', '--quarantined', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'k\n'
  });

  const verifyDb = openDb();
  const row = verifyDb.prepare(
    `SELECT decay_status, quarantined_at, trust_score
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
  // #570: keeping a quarantined row restores its status only; trust is derived, not set by the person's verdict.
  assert.equal(row.trust_score, 0.12);
  assert.equal(JSON.parse(audit.details).user_action, 'keep');
});

test('cli resurrect --alerts acknowledges alerts and keeps the global memory', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const { alertId, projectMemId } = await seedCrossScopeAlert(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--alerts', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'g\n'
  });

  const verifyDb = openDb();
  const alert = verifyDb.prepare(
    `SELECT acknowledged_at, acknowledged_action
     FROM cross_scope_alerts
     WHERE id = ?`
  ).get(alertId);
  const projectRow = verifyDb.prepare(
    `SELECT decay_status
     FROM memories
     WHERE id = ?`
  ).get(projectMemId);
  const audit = verifyDb.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'security_alert_acknowledged'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
  verifyDb.close();

  assert.match(output, /shared shell command/);
  assert.match(output, /ccmem: alerts keep_global=1 keep_project=0 keep_both=0 forget_both=0 skipped=0/);
  assert.equal(typeof alert.acknowledged_at, 'number');
  assert.equal(alert.acknowledged_action, 'keep_global');
  assert.equal(projectRow.decay_status, 'archived');
  assert.equal(JSON.parse(audit.details).alert_id, alertId);
  assert.equal(JSON.parse(audit.details).action, 'keep_global');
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
  assert.match(String(failure?.stderr), /resurrect needs a mode: --quarantined \| --alerts \| --revalidation \| --contradictions \| --promote-candidates/);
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

test('cli resurrect --contradictions acknowledges contradictions and keeps memory A', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const { alertId, memAId, memBId } = await seedContradictionAlert(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--contradictions', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'a\n'
  });

  const verifyDb = openDb();
  const alert = verifyDb.prepare(
    `SELECT acknowledged_at, acknowledged_action
     FROM contradiction_alerts
     WHERE id = ?`
  ).get(alertId);
  const memB = verifyDb.prepare(
    `SELECT status, superseded_by, decay_status
     FROM memories
     WHERE id = ?`
  ).get(memBId);
  const audit = verifyDb.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'contradiction_acknowledged'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
  verifyDb.close();

  assert.match(output, /indentation guidance conflicts/);
  assert.match(output, /ccmem: contradictions keep_a=1 keep_b=0 keep_both=0 merged=0 skipped=0/);
  assert.equal(typeof alert.acknowledged_at, 'number');
  assert.equal(alert.acknowledged_action, 'keep_a');
  // Fact supersession: keep_a supersedes B by A (revertible), it no longer archives B.
  assert.deepEqual({ ...memB }, { status: 'superseded', superseded_by: memAId, decay_status: 'active' });
  assert.equal(JSON.parse(audit.details).alert_id, alertId);
  assert.equal(JSON.parse(audit.details).action, 'keep_a');
});

test('cli resurrect --promote-candidates promotes a candidate to global', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const { candidateId, memId } = await seedPromoteCandidate(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--promote-candidates', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'p\n'
  });

  const verifyDb = openDb();
  const mem = verifyDb.prepare(`SELECT scope, project_key, type FROM memories WHERE id = ?`).get(memId);
  const candidate = verifyDb.prepare(`SELECT acknowledged_action FROM promote_candidates WHERE id = ?`).get(candidateId);
  const audit = verifyDb.prepare(
    `SELECT details FROM audit_log WHERE action = 'cross_project_acknowledged' ORDER BY id DESC LIMIT 1`
  ).get();
  verifyDb.close();

  assert.match(output, /Similar in 1 other project\(s\)/);
  assert.match(output, /ccmem: promote_candidates promote=1 dismiss=0 blocked=0 skipped=0/);
  assert.equal(mem.scope, 'global');
  assert.equal(mem.project_key, null);
  assert.equal(mem.type, 'rule');
  assert.equal(candidate.acknowledged_action, 'promote');
  assert.equal(JSON.parse(audit.details).action, 'promote');
});

test('cli resurrect --promote-candidates blocks dangerous candidates', async () => {
  const db = openDb();
  resetResurrectTables(db);
  const { candidateId, memId } = await seedPromoteCandidate(db, { dangerous: true });
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--promote-candidates', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'p\n'
  });

  const verifyDb = openDb();
  const mem = verifyDb.prepare(`SELECT scope, project_key FROM memories WHERE id = ?`).get(memId);
  const candidate = verifyDb.prepare(`SELECT acknowledged_action, acknowledged_at FROM promote_candidates WHERE id = ?`).get(candidateId);
  verifyDb.close();

  assert.match(output, /ccmem: promote_candidates promote=0 dismiss=0 blocked=1 skipped=0/);
  assert.equal(mem.scope, 'project');
  assert.equal(typeof mem.project_key, 'string');
  assert.equal(candidate.acknowledged_action, null);
  assert.equal(candidate.acknowledged_at, null);
});

test('cli resurrect --promote-candidates filters out unrelated current-project candidates', async () => {
  const db = openDb();
  resetResurrectTables(db);
  await seedPromoteCandidate(db, {
    candidateProjectKey: 'demo/unrelated',
    similarProjectKey: 'demo/other'
  });
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--promote-candidates', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 'p\n'
  });

  assert.equal(output, 'ccmem: no cross-project patterns detected\n');
});

test('cli resurrect --promote-candidates --all includes unrelated candidates', async () => {
  const db = openDb();
  resetResurrectTables(db);
  await seedPromoteCandidate(db, {
    candidateProjectKey: 'demo/unrelated',
    similarProjectKey: 'demo/other'
  });
  db.close();

  const output = execFileSync(NODE, [CLI, 'resurrect', '--promote-candidates', '--all', '--limit', '1'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    input: 's\n'
  });

  assert.match(output, /candidate#/);
  assert.match(output, /demo\/unrelated/);
  assert.match(output, /ccmem: promote_candidates promote=0 dismiss=0 blocked=0 skipped=1/);
});

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));
