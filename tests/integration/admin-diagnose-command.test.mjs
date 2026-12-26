import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelAnswering, seedSummarizeTask } from '../helpers/summarize-task.mjs';
import { latestMigrationVersion as latestShippedMigration } from '../../scripts/lib/db.mjs';
const LATEST_SCHEMA = latestShippedMigration();
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-admin-diagnose-'));
const diagnoseCwd = mkdtempSync(path.join(tmpdir(), 'ccmem-diagnose-cwd-'));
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
const { cmdSave, insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { cmdAdminAlias } = await import('../../scripts/lib/admin/alias.mjs');
const { cmdAdminDiagnose } = await import('../../scripts/lib/admin/diagnose.mjs');
const { fallbackProjectKey } = await import('../../scripts/lib/project-key.mjs');
const { handleSessionStart } = await import('../../scripts/handlers/session-start.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');
const { recordMetric } = await import('../../scripts/lib/metrics.mjs');
const { getMetricsDiagnostics } = await import('../../scripts/lib/admin/metrics-report.mjs');
const { probeFile } = await import('../../scripts/daemon/tasks/embed-latency-probe.mjs');

test('unknown top-level admin verb is rejected before opening the database', () => {
  const result = spawnSync(NODE, [CLI, 'admin', '--', 'bogus'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.equal(result.status, 64);
  assert.ok(result.stderr.endsWith(
    'ccmem: unknown admin verb: bogus\nusage: ccmem admin <daemon|migrate|repair-legacy-schema|tasks-prune|cron|llm|semantic|retrieval-check|recall-report|db-stats|diagnose|alias|release|store>\n'
  ));
  assert.equal(existsSync(path.join(dataRoot, 'global.db')), false, 'rejecting bad input must not create/open the database');
});

function runDiagnoseFeedbackWithProbeFile(content, decisionContent) {
  writeFileSync(probeFile({}), content, 'utf8');
  writeFileSync(path.join(dataRoot, 'l25-probe.jsonl'), decisionContent, 'utf8');
  return execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--feedback'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
}

function resetDiagnoseTables(db) {
  db.prepare(`DELETE FROM daemon_lock`).run();
  db.prepare(`DELETE FROM task_runs`).run();
  db.prepare(`DELETE FROM tasks`).run();
  db.prepare(`DELETE FROM memory_feedback`).run();
  db.prepare(`DELETE FROM recent_injections`).run();
  db.prepare(`DELETE FROM session_context`).run();
  db.prepare(`DELETE FROM injection_cache`).run();
  db.prepare(`DELETE FROM cross_scope_alerts`).run();
  db.prepare(`DELETE FROM audit_log_targets`).run();
  db.prepare(`DELETE FROM audit_log`).run();
  db.prepare(`DELETE FROM context_write_log`).run();
  db.prepare(`DELETE FROM context_snapshots`).run();
  db.prepare(`DELETE FROM config_kv`).run();
  db.prepare(`DELETE FROM memories`).run();
}

function seedSessionDiagnostics(db, now = Date.now()) {
  db.prepare(
    `INSERT INTO session_context (
      session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at
     ) VALUES
      ('s-1', 'demo/repo', 2, 5, 1200, 9, ?),
      ('s-2', 'demo/other', 1, 2, 300, 4, ?)`
  ).run(now, now - 1000);

  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at)
     VALUES
      ('s-1', 2, 'user_prompt_submit', '[1,2]', ?),
      ('s-1', 0, 'session_start', '[3]', ?),
      ('s-2', 1, 'user_prompt_submit', '[4]', ?)`
  ).run(now, now - 100, now - 1000);
}

function seedAliveDaemon(db, now = Date.now()) {
  db.prepare(
    `INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
     VALUES (1, ?, ?, ?, ?, 1)`
  ).run(2468, 'diagnose-host', now - 4000, now - 600);
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_schema_version', '12', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(now - 4000);
}

/** One audit row on each of the last `days` local days, today included. */
function seedAuditDays(db, days) {
  const now = new Date();
  for (let back = 0; back < days; back += 1) {
    db.prepare(`INSERT INTO audit_log (ts, action, details) VALUES (?, 'fixture', '{}')`)
      .run(back === 0 ? now.getTime() : new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12).getTime());
  }
}

async function seedSecurityDiagnostics(db, now = Date.now()) {
  const globalMem = await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Global safety rule',
    scope: 'global',
    type: 'rule'
  });
  const projectMem = await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Project shell alias note',
    scope: 'project',
    type: 'fact'
  });

  db.prepare(
    `UPDATE memories
     SET decay_status = 'quarantine', quarantined_at = ?, trust_score = ?
     WHERE id = ?`
  ).run(now - (26 * 86400000), 0.2, projectMem.id);

  const quarantineAudit = db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'security_quarantine_in', ?, ?)`
  ).run(
    now - (26 * 86400000),
    JSON.stringify([projectMem.id]),
    JSON.stringify({ reason: 'tier3_auto' })
  );
  db.prepare(
    `INSERT INTO audit_log_targets (audit_id, mem_id)
     VALUES (?, ?)`
  ).run(Number(quarantineAudit.lastInsertRowid), projectMem.id);

  db.prepare(
    `INSERT INTO cross_scope_alerts (
      global_mem_id, project_mem_id, project_key, similarity, evidence, detected_at
     ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(globalMem.id, projectMem.id, 'demo/repo', 0.91, 'shared shell command', now - 3600000);

  db.prepare(
    `INSERT INTO cross_scope_alerts (
      global_mem_id, project_mem_id, project_key, similarity, evidence, detected_at,
      acknowledged_at, acknowledged_action
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    globalMem.id,
    projectMem.id,
    'demo/repo',
    0.88,
    'older duplicate',
    now - 7200000,
    now - 1800000,
    'keep_global'
  );

  db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'security_audit_run', NULL, ?)`
  ).run(
    now - 600000,
    JSON.stringify({
      pattern_version: '2026-06-04-v03',
      candidates_scanned: 4,
      quarantined: 1,
      alerts_emitted: 2,
      llm_calls: 1,
      duration_ms: 1234,
      pool_a: 1,
      pool_b: 2,
      pool_c: 1
    })
  );

  return { globalMem, projectMem };
}

test('cmdAdminDiagnose returns db health, daemon status, and fallback project key', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  seedAliveDaemon(db);

  const result = await cmdAdminDiagnose(db, { cwd: diagnoseCwd });

  assert.equal(result.db.health, 'ok');
  assert.equal(result.db.schema_version, LATEST_SCHEMA);
  assert.equal(result.daemon.startup_schema_version, 12);
  assert.equal(typeof result.daemon.uptime_sec, 'number');
  assert.equal(result.daemon.alive, true);
  assert.equal(result.daemon.pid, 2468);
  assert.equal(result.project_key.value, fallbackProjectKey(diagnoseCwd));
  assert.equal(result.project_key.source, 'fallback');
  assert.equal(result.project_key.cwd, null);
  assert.equal(result.project_key.fallback_value, null);
  assert.equal(result.tier2.available, true);
  assert.equal(result.migrations, null);
  db.close();
});

test('cmdAdminDiagnose returns migration history when requested', async () => {
  const db = openDb();
  resetDiagnoseTables(db);

  const result = await cmdAdminDiagnose(db, { cwd: diagnoseCwd, migrations: true });

  assert.equal(Array.isArray(result.migrations), true);
  assert.equal(result.migrations.length >= 7, true);
  assert.deepEqual(result.migrations[0], {
    from_version: 0,
    to_version: 1,
    description: 'v0.1 initial schema',
    applied_at: result.migrations[0].applied_at,
    applied_by: 'ccmem-cli'
  });
  assert.equal(result.migrations.at(-1).to_version, LATEST_SCHEMA);
  db.close();
});

test('cmdAdminDiagnose returns session diagnostics when requested', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  seedSessionDiagnostics(db);

  const result = await cmdAdminDiagnose(db, { cwd: diagnoseCwd, sessions: true });

  assert.equal(Array.isArray(result.sessions), true);
  assert.equal(result.sessions.length, 2);
  assert.equal(result.sessions[0].session_id, 's-1');
  assert.equal(result.sessions[0].message_count, 5);
  assert.deepEqual(result.sessions[0].recent_injections[0].mem_ids, [1, 2]);
  assert.equal(result.sessions[0].recent_injections[1].inject_source, 'session_start');
  assert.equal(result.sessions[1].session_id, 's-2');
  assert.deepEqual(result.sessions[1].recent_injections[0].mem_ids, [4]);
  db.close();
});

test('cmdAdminDiagnose returns security diagnostics when requested', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const { projectMem } = await seedSecurityDiagnostics(db);

  const result = await cmdAdminDiagnose(db, { cwd: diagnoseCwd, security: true });

  assert.equal(result.security.pattern_version, '2026-06-04-v03');
  assert.equal(typeof result.security.last_run_at, 'number');
  assert.deepEqual(result.security.last_run, {
    candidates_scanned: 4,
    quarantined: 1,
    alerts_emitted: 2,
    llm_calls: 1,
    duration_ms: 1234,
    pool_b: 2
  });
  assert.equal(result.security.quarantine_pool.total, 1);
  assert.deepEqual(result.security.quarantine_pool.by_reason, [{ reason: 'tier3_auto', count: 1 }]);
  assert.equal(result.security.quarantine_pool.oldest.id, projectMem.id);
  assert.equal(result.security.alerts.pending, 1);
  assert.equal(result.security.alerts.acknowledged, 1);
  db.close();
});

test('cli admin diagnose prints default diagnostics', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  seedAliveDaemon(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, new RegExp(`ccmem: db ok schema=${LATEST_SCHEMA}`));
  assert.match(output, /ccmem: daemon alive pid=2468 host=diagnose-host/);
  assert.match(output, /startup_schema=12/);
  assert.match(output, /uptime_sec=\d+/);
  assert.match(output, /ccmem: project_key path:/);
  assert.match(output, /ccmem: tier2 available/);
});

test('cli admin diagnose prints daemon unavailable when lock is absent', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: daemon unavailable/);
  assert.match(output, /ccmem: tier2 unavailable/);
});

test('cli admin diagnose --migrations prints schema migration history', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--migrations'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /migration 0->1 by=ccmem-cli desc=v0\.1 initial schema/);
  assert.match(output, /migration 1->2 by=ccmem-cli desc=v0\.2 schema/);
  assert.match(output, /migration 2->3 by=ccmem-cli desc=v0\.3 schema/);
  assert.match(output, /migration 3->4 by=ccmem-cli desc=v0\.4: metrics_daily_rollup \+ revalidation audit actions/);
  assert.match(output, /migration 4->5 by=ccmem-cli desc=v0\.4 compat schema version alignment/);
  assert.match(output, /migration 5->6 by=ccmem-cli desc=v0\.5: self-restart, cron config, and backup hygiene/);
});

test('cli admin diagnose --restart-history prints daemon self-restart history', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'daemon_self_restart', NULL, ?)`
  ).run(
    1717812000000,
    JSON.stringify({
      from_version: 5,
      to_version: 6,
      daemon_pid: 2468,
      waited_ms: 1200,
      in_flight_task_type: 'summarize_pending',
      in_flight_task_id: 12
    })
  );
  db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details)
     VALUES (?, 'daemon_self_restart', NULL, ?)`
  ).run(
    1717811990000,
    JSON.stringify({
      from_version: 4,
      to_version: 6,
      daemon_pid: 1357,
      waited_ms: 800,
      in_flight_task_type: 'security_audit',
      in_flight_task_id: 7
    })
  );
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--restart-history'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: restart_history 2/);
  assert.match(output, /restart ts=1717812000000 from=5 to=6 pid=2468 waited_ms=1200 task=summarize_pending#12/);
  assert.match(output, /restart ts=1717811990000 from=4 to=6 pid=1357 waited_ms=800 task=security_audit#7/);
});

test('cli admin diagnose --key prints focused project key diagnostics', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--key'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: project_key path:/);
  assert.match(output, new RegExp(`ccmem: cwd .*${path.basename(diagnoseCwd).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const projectKey = output.match(/ccmem: project_key (path:[0-9a-f]{16}) source=fallback/)?.[1];
  assert.equal(typeof projectKey, 'string');
  assert.match(output, new RegExp(`ccmem: fallback ${projectKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('cli admin diagnose --sessions prints active sessions and recent injections', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  seedSessionDiagnostics(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--sessions'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: sessions 2/);
  assert.match(output, /session s-1 msgs=5 tools=2 last_seq=9/);
  assert.match(output, /inject prompt=2 source=user_prompt_submit mems=1,2/);
  assert.match(output, /inject prompt=0 source=session_start mems=3/);
  assert.match(output, /session s-2 msgs=2 tools=1 last_seq=4/);
});

test('cli admin diagnose --sessions reflects hook-produced session diagnostics', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const globalMem = await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Prefer concise answers',
    scope: 'global',
    type: 'rule'
  });
  const projectMem = await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'API routes live under /app/api',
    scope: 'project',
    type: 'fact'
  });
  // #566: a stable memory and a per-prompt memory arrive through separate sections.
  const retrieved = await insertMemory(db, { cwd: diagnoseCwd, content: 'Extra app api route guidance', type: 'fact', tags: ['retrieval_only'], embedSync: false });
  db.close();

  await handleSessionStart({ cwd: diagnoseCwd, session_id: 's-hook' });
  await handlePromptSubmit({
    cwd: diagnoseCwd,
    session_id: 's-hook',
    prompt: 'app api route guidance'
  });

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--sessions'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: sessions 1/);
  assert.match(output, /session s-hook msgs=0 tools=0 last_seq=0/);
  assert.match(output, new RegExp(`inject prompt=1 source=user_prompt_submit mems=${retrieved.id}`));
  assert.match(output, new RegExp(`inject prompt=0 source=window_start mems=${globalMem.id},${projectMem.id}`));
});

test('cli admin diagnose --security prints security diagnostics', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  await seedSecurityDiagnostics(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--security'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /Security audit:/);
  assert.match(output, /pattern version\s+: 2026-06-04-v03/);
  assert.match(output, /last scan stats\s+: 4 candidates \/ 1 quarantined \/ 2 alerts \/ 1 LLM calls \/ 1234ms/);
  assert.match(output, /pool yields\s+: B=2\n/);
  assert.match(output, /Quarantine pool\s+: 1 memories/);
  assert.match(output, /tier3_auto : 1/);
  assert.match(output, /Cross-scope alerts: 1 pending \/ 1 acknowledged/);
});

test('cli admin diagnose --tuning reports insufficient data before 7 days of audit rows', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  seedAuditDays(db, 6);
  seedAuditDays(db, 1); // a second row on one day is not another day
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--tuning'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: insufficient data \(have 6 days, need >=7\)/);
});

test('the latency probe does not count as LLM calls', () => {
  // 探针每 5 分钟一次 ≈ 288 行/天。若被计进 llm_calls / llm_total_duration_ms，
  // 这三个字段会从个位数变成三位数、并混入探针自己的延迟，而报告里看不出来 ——
  // 一个新仪器扰动了旧的测量面（#144 守的正是同一类失效）。
  const db = openDb();
  resetDiagnoseTables(db);
  rmSync(path.join(dataRoot, 'metrics.jsonl'), { force: true });

  const now = new Date();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayStart = dayEnd - 86400000;
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, started_at, finished_at, outcome)
     VALUES (?, '{}', ?, ?, ?, ?, ?, ?)`
  );
  insert.run('summarize_pending', dayStart, dayStart, 'success', dayStart + 1000, dayStart + 3000, 'success');
  insert.run('embed_latency_probe', dayStart, dayStart, 'success', dayStart + 4000, dayStart + 4700, 'success');
  insert.run('embed_latency_probe', dayStart, dayStart, 'failed', dayStart + 5000, dayStart + 15000, 'failure');
  const { llm } = getMetricsDiagnostics(db, { days: 2 });
  assert.equal(llm.total, 1, 'probe rows are not LLM calls; counting them makes this field meaningless once the probe is on');
  assert.equal(llm.duration_ms, 2000, 'the probe\'s own latency must not be summed into the LLM duration trend');
  assert.equal(llm.failures, 0, 'a probe timeout is the sample being collected, not an LLM task failure');
  db.close();
});

test('the LLM calls exclude a 41,218-row backfill burst and other non-LLM work (#507)', () => {
  const db = openDb();
  try {
    resetDiagnoseTables(db);
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
    db.prepare(`WITH RECURSIVE burst(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM burst WHERE n < 41218)
      INSERT INTO tasks (type, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, outcome)
      SELECT 'vec_backfill', ?, ?, ?, ?, 'failed', 3, 'failure' FROM burst`).run(start, start, start, start + 17_000);
    const insert = db.prepare(`INSERT INTO tasks (type, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, outcome)
      VALUES (?, ?, ?, ?, ?, ?, 3, ?)`);
    for (const type of ['embed_fixture', 'daily_maintenance', 'revalidation_audit', 'cross_project_patterns']) {
      insert.run(type, start, start, start, start + 250, 'failed', 'failure');
    }
    insert.run('summarize_pending', start, start, start, start + 2_000, 'success', 'success');
    for (const [status, outcome] of [['skipped', 'skip'], ['superseded', null]]) {
      insert.run('summarize_pending', start, start, start, start + 250, status, outcome);
    }
    const { llm } = getMetricsDiagnostics(db, { days: 2 });
    assert.equal(llm.total, 1, 'only a generative task is an LLM call');
    assert.equal(llm.failures, 0);
    assert.equal(llm.dead_letters, 0);
    assert.equal(llm.duration_ms, 2_000);
  } finally {
    db.close();
  }
});

test('a historical reclaimed task contributes no wall time to the LLM calls (#507)', () => {
  const db = openDb();
  try {
    resetDiagnoseTables(db);
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime() + 1_000;
    const age = 7359 * 3_600_000;
    db.prepare(`INSERT INTO tasks (type, scheduled_for, enqueued_at, started_at, finished_at, status, duration_ms, error_excerpt, outcome)
      VALUES ('summarize_pending', ?, ?, ?, ?, 'failed', ?, 'daemon exited while this task was running', 'reclaimed')`)
      .run(yesterday - age, yesterday - age, yesterday - age, yesterday, age);
    assert.equal(getMetricsDiagnostics(db, { days: 2 }).llm.duration_ms, 0,
      'time waiting for a new daemon is not model runtime');
  } finally {
    db.close();
  }
});

test('the LLM calls read the stored outcome for failures, calls, duration and dead letters', () => {
  const db = openDb();
  try {
    resetDiagnoseTables(db);
    const now = new Date();
    const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayStart = dayEnd - 86400000;
    const insert = db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, duration_ms, error_excerpt, outcome)
       VALUES (?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let offset = 1000;
    const add = ({ type = 'summarize_pending', status, attempts = 1, error = null, outcome, duration = 500 }) => {
      const start = dayStart + offset;
      offset += 10000;
      insert.run(type, start, start, start, start + duration, status, attempts, duration, error, outcome);
    };
    const legacy = (reason) => `skipped: ${reason} (this tasks.status CHECK cannot store 'skipped')`;

    add({ status: 'success', outcome: 'success', duration: 2000 });
    add({ status: 'failed', attempts: 3, error: 'provider exit 2', outcome: 'failure', duration: 3000 });
    add({ status: 'failed', attempts: 3, error: 'daemon exited while this task was running', outcome: 'reclaimed', duration: 4000 });
    add({ status: 'failed', attempts: 3, error: 'interrupted later', outcome: 'reclaimed', duration: 1000 });
    add({ status: 'skipped', error: 'skipped: chunk_retry: exit 9', outcome: 'chunk_retry' });
    add({ status: 'failed', attempts: 3, error: legacy('chunk_retry: legacy exit 9'), outcome: 'chunk_retry' });
    add({ status: 'skipped', attempts: 3, error: 'skipped: chunk_failed: exhausted', outcome: 'observation_gap' });
    add({ status: 'failed', attempts: 3, error: legacy('chunk_failed: legacy gap'), outcome: 'observation_gap' });
    add({ status: 'skipped', attempts: 3, error: 'skipped: deferred:short_chunk', outcome: 'deferred' });
    add({ status: 'failed', attempts: 3, error: legacy('deferred:short_chunk'), outcome: 'deferred' });
    add({ status: 'skipped', attempts: 3, error: 'skipped: no-transcript', outcome: 'skip' });
    add({ status: 'failed', attempts: 3, error: legacy('no-transcript'), outcome: 'skip' });
    add({ status: 'failed', attempts: 3, error: legacy('a real error worded like a skip'), outcome: 'failure' });
    add({ type: 'vec_backfill', status: 'failed', attempts: 3, error: 'unrelated task type', outcome: 'failure', duration: 900 });

    const { total, duration_ms, failures, dead_letters } = getMetricsDiagnostics(db, { days: 2 }).llm;
    assert.deepEqual({ total, duration_ms, failures, dead_letters }, { total: 9, duration_ms: 7500, failures: 6, dead_letters: 5 });
  } finally {
    db.close();
  }
});

test('admin tasks-prune previews by default and only applies the two explicit cutoffs (#507)', () => {
  const db = openDb();
  const now = Date.now();
  const ago = (days) => now - days * 86_400_000;
  const prune = (...options) => spawnSync(NODE, [CLI, 'admin', 'tasks-prune', ...options], {
    cwd: diagnoseCwd, env, encoding: 'utf8'
  });
  try {
    resetDiagnoseTables(db);
    const insert = db.prepare(`INSERT INTO tasks (type, scheduled_for, enqueued_at, finished_at, status)
      VALUES ('summarize_pending', ?, ?, ?, ?) RETURNING id`);
    const gone = [insert.get(ago(22), ago(22), ago(22), 'failed').id, insert.get(ago(8), ago(8), ago(8), 'success').id];
    const kept = [['failed', 20], ['success', 6], ['skipped', 70], ['completed', 70], ['queued', 70], ['running', 70], ['failed', null]]
      .map(([status, days]) => insert.get(ago(70), ago(70), days == null ? null : ago(days), status).id);
    const ids = () => db.prepare('SELECT id FROM tasks ORDER BY id').all().map((row) => row.id);
    const thresholds = ['--failed-days', '21', '--success-days', '7'];
    for (const options of [thresholds, [...thresholds, '--dry-run']]) {
      const preview = prune(...options);
      assert.equal(preview.status, 0, preview.stderr);
      assert.match(preview.stdout, /dry-run.*failed=1.*success=1/);
      assert.deepEqual(ids(), [...gone, ...kept], 'a preview must preserve all tasks');
    }
    for (const options of [[], ['--apply'], ['--apply', '--failed-days', '21'], [...thresholds, '--apply', '--dry-run'],
      ['--apply', '--failed-days', '0', '--success-days', '7'], [...thresholds, '--apply', '--typo']]) {
      const refused = prune(...options);
      assert.equal(refused.status, 64, `must refuse ${options.join(' ')}`);
      assert.deepEqual(ids(), [...gone, ...kept]);
    }
    const applied = prune('--apply', ...thresholds);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /applied.*failed=1.*success=1/);
    assert.deepEqual(ids(), kept, 'recent, unfinished and other-status tasks must remain');
    assert.match(applied.stdout, /backup=.*global\.db\.bak\.\d+/);
  } finally {
    db.close();
  }
});

test('cli admin diagnose --retrieval reports the candidate denominator (#584)', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const metricsPath = path.join(dataRoot, 'metrics.jsonl');
  rmSync(metricsPath, { force: true });
  rmSync(`${metricsPath}.1`, { force: true });
  const now = Date.now();
  // The candidate-set size is recorded on prompt_submit metrics. Row 1 carries the
  // explicit count; row 3's matched+gated (25) differs from its recorded count (30),
  // so the median 30 proves the explicit field was used; row 2 predates the field
  // and falls back to matched+gated (20).
  const t = Date.now();
  recordMetric({ hook: 'prompt_submit', ts: t, ms_total: 12, retrieval_path: 'A', retrieval_candidates: 40, matched: 6, retrieval_gated: 34, retrieval_pool: 40 });
  recordMetric({ hook: 'prompt_submit', ts: t + 1, ms_total: 13, retrieval_path: 'A', matched: 2, retrieval_gated: 18, retrieval_pool: 20 });
  recordMetric({ hook: 'prompt_submit', ts: t + 2, ms_total: 14, retrieval_path: 'A', retrieval_candidates: 30, matched: 10, retrieval_gated: 15, retrieval_pool: 30 });
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--retrieval'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.doesNotMatch(output, /Minimum score/, 'embedding is off');
  // Candidate denominator is the recorded set size, named, not left to be derived.
  assert.match(output, /candidates: 30 of 30/);
  assert.match(output, /rows scored, of the vectors held/);
});

test('cli admin diagnose --retrieval shows kv-aware embedding state and open circuit', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const now = Date.now();
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('embedding.enabled', 'false', ?), ('embedding.active_provider', 'openai', ?), ('embedding.circuit_open_until', ?, ?)`
  ).run(now, now, String(now + 60000), now);
  // Simulate a legacy (pre-v0.13) vector: embedding present, embedding_sig
  // NULL because it predates provenance tracking. It must be reported as
  // stale, not silently ignored.
  const legacyRow = await cmdSave(db, { cwd: diagnoseCwd, content: 'legacy pre-signature vector fixture' });
  db.prepare(`UPDATE memories SET embedding = ? WHERE id = ?`).run(Buffer.from(new Float32Array([1, 0, 0]).buffer), legacyRow.id);
  // A second row embedded under the *current* signature (embedding.enabled
  // is false here, so getProvider() is null and the sig falls back to the
  // config-only default) must NOT be counted — this is what makes the
  // assertion below discriminate a real signature comparison from a bare
  // `embedding IS NOT NULL` count, which would report 2, not 1.
  const currentRow = await cmdSave(db, { cwd: diagnoseCwd, content: 'current signature vector fixture' });
  db.prepare(`UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?`).run(
    Buffer.from(new Float32Array([0, 1, 0]).buffer),
    'transformers-local:Xenova/all-MiniLM-L6-v2:0',
    currentRow.id
  );
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--retrieval'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /Embedding: disabled \(openai\)/);
  assert.match(output, /Circuit: OPEN/);
  assert.match(output, /stale vectors:\s+1 \(signature mismatch/);
});

test('cli admin diagnose --embedding-circuit can open report and close circuit state', () => {
  let db = openDb();
  resetDiagnoseTables(db);
  db.close();

  const statusOutput = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--embedding-circuit', 'status'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
  assert.match(statusOutput, /Circuit: CLOSED/);

  const openOutput = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--embedding-circuit', 'open'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
  assert.match(openOutput, /Circuit: OPEN/);

  db = openDb();
  const openUntil = Number(db.prepare(`SELECT value FROM config_kv WHERE key = 'embedding.circuit_open_until'`).get()?.value ?? NaN);
  db.close();
  assert.equal(Number.isFinite(openUntil), true);
  assert.equal(openUntil > Date.now(), true);

  const closeOutput = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--embedding-circuit', 'close'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
  assert.match(closeOutput, /Circuit: CLOSED/);

  db = openDb();
  const circuitRow = db.prepare(`SELECT value FROM config_kv WHERE key = 'embedding.circuit_open_until'`).get();
  db.close();
  assert.equal(circuitRow ?? null, null);
});

test('cli admin retrieval-check prints recall and writes retrieval_check_run audit', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  await cmdSave(db, { cwd: diagnoseCwd, content: 'pnpm workspace install command', scope: 'project', type: 'fact' });
  await cmdSave(db, { cwd: diagnoseCwd, content: 'auth retry failures use bounded timeout handling', scope: 'project', type: 'fact' });
  const corpusPath = path.join(dataRoot, 'retrieval-corpus.json');
  writeFileSync(corpusPath, JSON.stringify([
    { prompt: 'pnpm workspace install command', expected_substring: 'pnpm workspace install command', note: 'workspace' },
    { prompt: 'auth retry failures', expected_substring: 'auth retry failures', note: 'auth' },
    { prompt: 'totally unrelated adversarial query', note: 'adversarial' }
  ]));
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'retrieval-check', '--corpus', corpusPath, '--k', '1,3'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /recall@1:/);
  assert.match(output, /precision@3:/);
  assert.match(output, /Corpus: 3 items \(1 adversarial\)/);

  const auditDb = openDb();
  const audit = auditDb.prepare(`SELECT action, details FROM audit_log WHERE action = 'retrieval_check_run' ORDER BY id DESC LIMIT 1`).get();
  auditDb.close();
  assert.equal(audit.action, 'retrieval_check_run');
  assert.equal(JSON.parse(audit.details).total, 3);

  const retrievalOutput = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--retrieval'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
  assert.match(retrievalOutput, /Benchmark: recall@3=/);
});

test('cli admin diagnose --metrics prints what the raw records say, with the days a part covers', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  rmSync(path.join(dataRoot, 'metrics.jsonl'), { force: true });
  const now = Date.now();
  recordMetric({ hook: 'session_start', ms_total: 45 });
  const audit = db.prepare('INSERT INTO audit_log (ts, action, details) VALUES (?, ?, ?)');
  audit.run(now - 20 * 86_400_000, 'fixture', '{}'); // the store is older than the window
  audit.run(now, 'security_audit_run', JSON.stringify({ quarantined: 2, alerts_emitted: 1 }));
  audit.run(now, 'revalidation_audit_run', JSON.stringify({ quarantined: 1, flagged: 3 }));
  audit.run(now, 'security_alert_acknowledged', '{}');
  audit.run(now, 'contradiction_detected', '{}');
  audit.run(now, 'vec_backfill_run', JSON.stringify({ embedded: 28 }));
  db.prepare(`INSERT INTO tasks (type, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, outcome)
    VALUES ('summarize_pending', ?, ?, ?, ?, 'success', 1, 'success')`).run(now, now, now - 2000, now);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--metrics', '--days', '14'], { cwd: diagnoseCwd, env, encoding: 'utf8' });

  assert.match(output, /Metrics \(last 14 days\)/);
  assert.match(output, /Hook latency \(ms, p50 \/ p95\) \(1 days\)/);
  assert.match(output, /SessionStart\s+45 \/ 45/);
  assert.match(output, /LLM calls\n\s+total:\s+1 /);
  assert.match(output, /security_audit quarantined:\s+2/);
  assert.match(output, /revalidation quarantined:\s+1\s+flagged: 3/);
  assert.match(output, /cross-scope alerts emitted:\s+1\s+acknowledged: 1/);
  assert.match(output, /contradictions detected:\s+1/);
  assert.match(output, /rate:\s+2\/day avg/);
  assert.match(output, /Memory pool \(now\)/);
});

test('cli admin diagnose --synthesis gives the gate a count of its own, not a share of another funnel (#817)', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  for (let i = 0; i < 3; i += 1) {
    db.prepare("INSERT INTO audit_log (ts, action, details) VALUES (?, 'quality_gate_reject', ?)").run(Date.now(), JSON.stringify({ reason: 'too_short' }));
  }
  db.close();
  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--synthesis'], { cwd: diagnoseCwd, env, encoding: 'utf8' });
  assert.match(output, /quality gate: +3 rejected\n +reject reasons: +too_short=3\n/);
});

test('cli admin diagnose --tuning prints actionable suggestions when signals are present', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const now = Date.now();
  seedAuditDays(db, 7);
  for (let i = 0; i < 10; i += 1) {
    db.prepare(
      `INSERT INTO audit_log (ts, action, affected_ids, details)
       VALUES (?, 'security_audit_run', NULL, ?)`
    ).run(
      now - ((i % 7) * 86400000),
      JSON.stringify({ pool_a: 0, pool_b: 10, pool_c: 0 })
    );
  }
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--tuning'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /Tuning suggestions \(based on last 30 days, 7 days of data\)/);
  assert.match(output, /security\.audit\.pool_b\.clusterMinSize/);
  assert.match(output, /current: 3  suggest: 5/);
  assert.match(output, /\(use \/ccmem:audit show \d+ for full signal breakdown\)/);
});

test('cli admin diagnose --injections prints injection observability summary', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const memA = await cmdSave(db, { cwd: diagnoseCwd, content: 'Injection memory A', scope: 'project', type: 'fact' });
  const memB = await cmdSave(db, { cwd: diagnoseCwd, content: 'Injection memory B', scope: 'project', type: 'fact' });
  const memC = await cmdSave(db, { cwd: diagnoseCwd, content: 'Injection memory C', scope: 'project', type: 'fact' });
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, scores, created_at)
     VALUES
     ('s1', 1, 'user_prompt_submit', ?, ?, ?),
     ('s2', 1, 'user_prompt_submit', '[]', NULL, ?)`
  ).run(
    JSON.stringify([memA.id, memB.id]),
    JSON.stringify([
      { id: memA.id, cos: 0.7, lex: 0.5, f: 0.82 },
      { id: memB.id, cos: 0.2, lex: 0.2, f: 0.25 }
    ]),
    Date.now(),
    Date.now()
  );
  const metricsPath = path.join(dataRoot, 'metrics.jsonl');
  rmSync(metricsPath, { force: true });
  recordMetric({ hook: 'prompt_submit', ts: Date.now(), delivered_bytes: 3072, retrieval_repeated: 2 });
  recordMetric({ hook: 'prompt_submit', ts: Date.now(), delivered_bytes: 0, retrieval_repeated: 0 });
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--injections', '--days', '14'], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /Injection overview \(last 14 days\)/);
  assert.match(output, /Volume/);
  assert.match(output, /Top 10 most injected/);
  assert.match(output, /prompts given memories: 1\/2\n\s+text:\s+3\.0 KB\n\s+not sent again:\s+2 rows/);
  assert.match(output, /Never injected \(30d, active\): 1 memories/);
  assert.match(output, new RegExp(`m${memA.id}`));
  assert.match(output, new RegExp(`m${memB.id}`));
  assert.match(output, /avg=0\.25/);
  assert.doesNotMatch(output, new RegExp(`m${memC.id}.*avg=`));
});

test('prompt-submit falls back to the words when the embedding provider fails', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Embedding fallback remembers app api routes',
    scope: 'project',
    type: 'fact'
  });
  db.close();

  const configPath = path.join(dataRoot, 'openai-fallback-config.json');
  const previous = process.env.CCMEM_CONFIG_PATH;
  const previousKey = process.env.OPENAI_API_KEY;
  writeFileSync(configPath, JSON.stringify({
    embedding: {
      enabled: true,
      provider: 'openai',
      openai_api_key: 'test-key',
      openai_timeout_ms: 1,
      openai_base_url: 'http://127.0.0.1:1'
    }
  }));
  process.env.CCMEM_CONFIG_PATH = configPath;
  process.env.OPENAI_API_KEY = 'test-key';

  try {
    const result = await handlePromptSubmit({
      cwd: diagnoseCwd,
      session_id: 's-embed-fallback',
      prompt: 'where are app api routes'
    });

    assert.match(result.additionalContext, /Embedding fallback remembers app api routes/);
    assert.equal(result._metricFields.retrieval_path, 'B-fail');
  } finally {
    if (previous == null) {
      delete process.env.CCMEM_CONFIG_PATH;
    } else {
      process.env.CCMEM_CONFIG_PATH = previous;
    }
    if (previousKey == null) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousKey;
    }
  }
});


test('summarize-pending accepts 500-char outputs under v0.11 parsing rules', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const transcriptPath = path.join(dataRoot, 'summary-v011-transcript.jsonl');
  const configPath = path.join(dataRoot, 'summary-v011-config.json');
  const previousConfigPath = process.env.CCMEM_CONFIG_PATH;
  writeFileSync(configPath, JSON.stringify({
    save: { max_chars_per_memory: 500 },
    summarize: {
      min_transcript_after_clean: 1,
      content_refiner: { enabled: false }
    }
  }));
  process.env.CCMEM_CONFIG_PATH = configPath;

  try {
    writeFileSync(
      transcriptPath,
      `{"type":"user","message":{"role":"user","content":[{"type":"text","text":${JSON.stringify('durable convention '.repeat(20))}}]}}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n`
    );
    const task = seedSummarizeTask(db, { sessionId: 's-summary-v011', transcriptPath, status: 'queued' });
    const callModel = modelAnswering({
        synthesized: [{
          // exactly max_chars_per_memory: stored whole, no refine needed.
          // Over-limit content is never sliced to fit (spec A2); that path is
          // covered by tests/integration/no-silent-truncation.test.mjs.
          content: `${'durable memory '.repeat(40).slice(0, 499)}.`,
          type: 'fact',
          scope: 'project',
          tags: ['summary']
        }]
      });
    const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
    await runSummarizePending(db, task, { callModel });
    const saved = db.prepare(`SELECT content FROM memories ORDER BY id DESC LIMIT 1`).get();

    assert.equal(Boolean(saved), true);
    assert.equal(saved.content, `${'durable memory '.repeat(40).slice(0, 499)}.`);
    assert.equal(saved.content.length, 500);
  } finally {
    if (previousConfigPath == null) {
      delete process.env.CCMEM_CONFIG_PATH;
    } else {
      process.env.CCMEM_CONFIG_PATH = previousConfigPath;
    }
    db.close();
  }
});


test('summarize-pending writes summary_meta into memories', async () => {
  const previousConfigPath = process.env.CCMEM_CONFIG_PATH;
  const configPath = path.join(dataRoot, 'summarize-summary-meta-config.json');
  writeFileSync(configPath, JSON.stringify({
    summarize: {
      min_transcript_after_clean: 1,
      quality_gate: { enabled: false }
    }
  }));
  process.env.CCMEM_CONFIG_PATH = configPath;

  const db = openDb();
  resetDiagnoseTables(db);
  try {
  const transcriptPath = path.join(dataRoot, 'summarize-summary-meta.jsonl');
  writeFileSync(
    transcriptPath,
    `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"investigated auth retry timeout and bounded it"}]}}\n` +
    `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n`
  );
  const task = seedSummarizeTask(db, { sessionId: 's-summary-meta', transcriptPath, status: 'queued' });
  const callModel = modelAnswering({
      synthesized: [{
        content: 'Investigated auth retries and closed the timeout gap',
        type: 'episode',
        scope: 'project',
        tags: ['auth'],
        investigated: 'auth retry timeout',
        learned: 'openai timeout must be bounded',
        completed: 'bounded retry path',
        next_steps: 'dogfood with live endpoint',
        temporal_type: 'permanent'
      }]
    });
  const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
  await runSummarizePending(db, task, { callModel });
  const saved = db.prepare(`SELECT summary_meta, temporal_type FROM memories WHERE summary_meta IS NOT NULL ORDER BY id DESC LIMIT 1`).get();

  assert.equal(Boolean(saved), true);
  assert.equal(saved.temporal_type, 'permanent');
  assert.equal(JSON.parse(saved.summary_meta).learned, 'openai timeout must be bounded');
  } finally {
    db.close();
    if (previousConfigPath == null) {
      delete process.env.CCMEM_CONFIG_PATH;
    } else {
      process.env.CCMEM_CONFIG_PATH = previousConfigPath;
    }
  }
});

test('config default version is 0.14', () => {
  const raw = readFileSync(path.join(REPO_ROOT, 'config.default.json'), 'utf8');
  assert.match(raw, /"version": "0\.14"/);
});


test('config defaults include the openai timeout and the memory size', () => {
  const raw = readFileSync(path.join(ROOT, 'config.default.json'), 'utf8');
  assert.match(raw, /"openai_timeout_ms": 1200/);
  assert.match(raw, /"max_chars_per_memory": 500/);
});


test('migration 013 exists', () => {
  assert.equal(existsSync(path.join(REPO_ROOT, 'scripts/migrations/013_v011.sql')), true);
});


test('context history schema tables exist after openDb', () => {
  const db = openDb();
  resetDiagnoseTables(db);
  const snap = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='context_snapshots'").get();
  const log = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='context_write_log'").get();
  assert.equal(snap.name, 'context_snapshots');
  assert.equal(log.name, 'context_write_log');
  db.close();
});


test('cmdAdminAlias updates project keys, cache, and audit', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Alias project memory one',
    scope: 'project',
    type: 'fact'
  });
  await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Alias project memory two',
    scope: 'project',
    type: 'rule'
  });
  const oldKey = fallbackProjectKey(diagnoseCwd);
  const newKey = 'demo/aliased';

  const result = await cmdAdminAlias(db, {
    oldKey,
    newKey,
    confirm: () => 'ALIAS'
  });

  const updated = db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE project_key = ?`
  ).get(newKey);
  const oldCache = db.prepare(
    `SELECT COUNT(*) AS n
     FROM injection_cache
     WHERE scope = ?`
  ).get(`project:${oldKey}`);
  const newCache = db.prepare(
    `SELECT member_ids
     FROM injection_cache
     WHERE scope = ?`
  ).get(`project:${newKey}`);
  const audit = db.prepare(
    `SELECT details
     FROM audit_log
     WHERE action = 'alias_applied'
     ORDER BY id DESC
     LIMIT 1`
  ).get();

  assert.equal(result.status, 'applied');
  assert.equal(result.updated_count, 2);
  assert.equal(updated.n, 2);
  assert.equal(oldCache.n, 0);
  assert.deepEqual(JSON.parse(newCache.member_ids).length, 2);
  assert.deepEqual(JSON.parse(audit.details), {
    old_key: oldKey,
    new_key: newKey,
    updated_count: 2
  });
  db.close();
});

test('cli admin alias prints success after confirmation', async () => {
  const db = openDb();
  resetDiagnoseTables(db);
  await cmdSave(db, {
    cwd: diagnoseCwd,
    content: 'Alias CLI memory',
    scope: 'project',
    type: 'fact'
  });
  db.close();

  const oldKey = fallbackProjectKey(diagnoseCwd);
  const newKey = 'demo/aliased-cli';
  const output = execFileSync(NODE, [CLI, 'admin', '--', 'alias', oldKey, newKey], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8',
    input: 'ALIAS\n'
  });

  const verifyDb = openDb();
  const row = verifyDb.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE project_key = ?`
  ).get(newKey);
  verifyDb.close();

  assert.match(output, new RegExp(`Alias: "${oldKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" → "${newKey}"`));
  assert.match(output, /Type ALIAS to confirm:/);
  assert.match(output, /ccmem: aliased 1 memories from "/);
  assert.equal(row.n, 1);
});

test('diagnose --feedback reports the latency probe file size', async () => {
  // 造一个非空的探针文件，然后断言 --feedback 打印出它的字节数。
  // 同一段输出里 l25-probe.jsonl 的字节数就在隔壁。两份夹具刻意取不同长度
  // （探针 34、l25 28），且断言把数字绑在文件名上 —— 松散的 /embed-latency-probe\.jsonl \(28 bytes/ 会匹配到
  // 邻居那一行，于是探针字节数就算根本没打印，测试也照样绿。
  const out = await runDiagnoseFeedbackWithProbeFile('{"ts":1,"ms":500,"ok":true,"n":1}\n', '{"ts":1,"note":"filler-ok"}\n');
  assert.match(out, /embed-latency-probe\.jsonl \(34 bytes/, 'runtime cost must stay visible — and the number must be tied to the file it measures');
  assert.match(out, /l25-probe\.jsonl, 28 bytes/, 'the l25 fixture is exactly 28 bytes on purpose: it is what the old loose /\\b28\\b/ latched onto');
});

test.after(() => {
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(diagnoseCwd, { recursive: true, force: true });
});
