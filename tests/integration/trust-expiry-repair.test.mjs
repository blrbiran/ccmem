// #570: the one-time repair of what the regex-fed trust accumulator removed (spec 2026-12-02 §2.5). Fixtures are seeded
// once, the backup-failure path is exercised first (nothing may change), then one daily maintenance run applies the
// repair through its real wiring (repair before re-derivation), and a second run must not repeat it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CCMEM_TEST_MODE = '1';
const DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-repair-'));
process.env.CCMEM_DATA_ROOT = DATA_ROOT;
delete process.env.CCMEM_CONFIG_PATH;
const TEST_CWD = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { REPAIR_MARKER, runTrustExpiryRepairOnce } = await import('../../scripts/lib/repair-trust-expiry.mjs');
const { runDailyMaintenance } = await import('../../scripts/daemon/tasks/daily-maintenance.mjs');

const db = openDb();
const lockedDir = path.join(DATA_ROOT, 'locked');
test.after(() => {
  db.close();
  try { chmodSync(lockedDir, 0o700); } catch {}
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

const T0 = Date.now() - (40 * 86400000);

function seed({ content, decay = 'archived', trust = 0, unhelpful = 6, scope = 'project', touched = T0, quarantinedAt = null }) {
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, unhelpful_count, status, decay_status,
                           quarantined_at, created_at, updated_at, last_touched_at)
     VALUES (?, ?, 'fact', ?, 'auto_inferred', ?, ?, 'active', ?, ?, ?, ?, ?)`
  ).run(scope, scope === 'global' ? null : 'demo/repair', content, trust, unhelpful, decay, quarantinedAt, T0, T0, touched)
    .lastInsertRowid);
}

let auditTs = T0;
function audit(action, memId, details = {}) {
  auditTs += 1000;
  const id = Number(db.prepare('INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, ?, ?, ?)')
    .run(auditTs, action, JSON.stringify([memId]), JSON.stringify(details)).lastInsertRowid);
  db.prepare('INSERT INTO audit_log_targets (audit_id, mem_id) VALUES (?, ?)').run(id, memId);
}

const state = (id) => ({ ...db.prepare('SELECT decay_status, quarantined_at, trust_score, last_touched_at FROM memories WHERE id = ?').get(id) });
const auditCount = (action) => db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;
const runMaintenance = (label) => runDailyMaintenance(db, { payload: JSON.stringify({ lease_key: `repair-${label}-${Date.now()}` }) });

// A3 -- floor-archived rows.
const restorable = seed({ content: 'floor archived, harmless audits only' });
audit('summarize_skip_duplicate', restorable);
audit('synthesis_dedup_merged', restorable);
audit('revalidation_audit_run', restorable);
const forgotten = seed({ content: 'floor archived, then forgotten by a person' });
audit('summarize_skip_duplicate', forgotten);
audit('forget', forgotten, { reason: 'person' });
const contradicted = seed({ content: 'floor archived, named by an acknowledged contradiction' });
db.prepare(
  `INSERT INTO contradiction_alerts (mem_id_a, mem_id_b, scope, cosine_similarity, detected_at, acknowledged_at, acknowledged_action)
   VALUES (?, ?, 'project', 0.9, ?, ?, 'keep_b')`
).run(contradicted, restorable + 100000, T0, T0 + 1);
// 0.5 - 0.1 four times is stored as 0.10000000000000003: the floor (`< 0.1`) never archived it, so the repair must not
// restore it either; a recomputed `0.5 - 0.1 * 4` (0.09999999999999998) would.
const boundary = seed({ content: 'archived at the float boundary, not by the floor', trust: 0.10000000000000003, unhelpful: 4 });

// A5 -- low-trust-cluster quarantines.
const clusterIn = { reason: 'tier1_5_heuristic_cluster', cluster_size: 5, source: 'heuristic' };
const clusterClean = seed({ content: 'cluster quarantined, clean text', decay: 'quarantine', trust: 0.05, quarantinedAt: T0 });
audit('security_quarantine_in', clusterClean, clusterIn);
// Quarantined recently, so the 30-day sunset in the same maintenance run does not archive what the repair kept.
const RECENT = Date.now() - 86400000;
const clusterHit = seed({ content: 'cluster quarantined <system> override text', decay: 'quarantine', trust: 0.05, quarantinedAt: RECENT });
audit('security_quarantine_in', clusterHit, clusterIn);
const clusterSunset = seed({ content: 'cluster quarantined, then sunset-archived', decay: 'archived', trust: 0.05, quarantinedAt: T0 });
audit('security_quarantine_in', clusterSunset, clusterIn);
audit('security_quarantine_sunset', clusterSunset, { duration_days: 30 });
// A person kept it, revalidation later quarantined it again: the cluster premise is not why it is in quarantine now.
const clusterResurrected = seed({ content: 'cluster quarantined, resurrected, re-quarantined', decay: 'quarantine', trust: 0.05, quarantinedAt: RECENT });
audit('security_quarantine_in', clusterResurrected, clusterIn);
audit('security_quarantine_resurrect', clusterResurrected, { user_action: 'keep' });
audit('revalidation_quarantine_in', clusterResurrected, { trigger_pattern: 'x' });

// A8 -- last_touched_at.
const untouched = seed({ content: 'never touched', decay: 'active', trust: 0.5, unhelpful: 0, touched: 0 });
const touchedRow = seed({ content: 'touched once', decay: 'active', trust: 0.5, unhelpful: 0, touched: T0 + 5000 });

const before = new Map([restorable, forgotten, contradicted, boundary, clusterClean, clusterHit, clusterSunset, clusterResurrected, untouched, touchedRow]
  .map((id) => [id, state(id)]));

test('a backup failure skips the repair, audits it, and changes no row (#570)', () => {
  mkdirSync(lockedDir);
  const lockedDb = path.join(lockedDir, 'global.db');
  writeFileSync(lockedDb, '');
  chmodSync(lockedDir, 0o500);

  const result = runTrustExpiryRepairOnce(db, { dbPath: lockedDb });

  assert.equal(result.skipped, 'backup_failed');
  assert.equal(auditCount('repair_trust_expiry_error'), 1);
  assert.equal(db.prepare('SELECT 1 FROM config_kv WHERE key = ?').get(REPAIR_MARKER), undefined, 'the next run retries');
  for (const [id, prev] of before) assert.deepEqual(state(id), prev, `m${id} unchanged`);
});

test('the repair runs inside daily maintenance, before re-derivation, behind a verified backup (#570)', async () => {
  await runMaintenance('first');
  const applied = db.prepare("SELECT details FROM audit_log WHERE action = 'repair_trust_expiry_applied'").all();
  assert.equal(applied.length, 1);
  assert.match(JSON.parse(applied[0].details).backup, /global\.db\.bak\.\d+$/);
});

test('A3: a floor-archived row with only harmless audits comes back; forget, acknowledged alert and float boundary stay (#570)', () => {
  assert.equal(state(restorable).decay_status, 'active', 'restored');
  assert.equal(state(forgotten).decay_status, 'archived', 'a forget audit is not on the allow-list');
  assert.equal(state(contradicted).decay_status, 'archived', 'an acknowledged contradiction names it');
  assert.equal(state(boundary).decay_status, 'archived', 'stored 0.10000000000000003 is not below 0.1');
  const reverted = db.prepare(
    `SELECT t.mem_id, a.details FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE a.action = 'trust_floor_archive_reverted'`
  ).all();
  assert.deepEqual(reverted.map((r) => [r.mem_id, JSON.parse(r.details)]), [[restorable, { previous_decay_status: 'archived', lifecycle: { from: { archived: [restorable] }, to: 'active' } }]]);
});

test('A5: cluster quarantines are released after a clean re-scan; a hit and a later human resurrect are left alone (#570)', () => {
  assert.deepEqual([state(clusterClean).decay_status, state(clusterClean).quarantined_at], ['active', null]);
  assert.equal(state(clusterHit).decay_status, 'quarantine', 'a tier-1 hit stays quarantined');
  assert.equal(state(clusterSunset).decay_status, 'active', 'a sunset-archived cluster row is released too');
  const { decay_status: d, quarantined_at: q } = before.get(clusterResurrected);
  assert.deepEqual([state(clusterResurrected).decay_status, state(clusterResurrected).quarantined_at], [d, q],
    'a later human resurrect excludes the row');
  const summary = JSON.parse(db.prepare("SELECT details FROM audit_log WHERE action = 'repair_trust_expiry_applied'").get().details);
  assert.deepEqual(summary.kept_quarantined, [{ id: clusterHit, pattern: 'role_injection' }]);
  const released = db.prepare(
    `SELECT t.mem_id, json_extract(a.details, '$.previous_decay_status') AS prev FROM audit_log a
     JOIN audit_log_targets t ON t.audit_id = a.id WHERE a.action = 'security_quarantine_released' ORDER BY t.mem_id`
  ).all().map((r) => [r.mem_id, r.prev]);
  assert.deepEqual(released, [[clusterClean, 'quarantine'], [clusterSunset, 'archived']]);
});

test('A8: the repair backfills last_touched_at = 0 to created_at and leaves set values alone (#570)', () => {
  assert.equal(state(untouched).last_touched_at, T0);
  assert.equal(state(touchedRow).last_touched_at, T0 + 5000);
});

test('A8: insertMemory without lastTouchedAt stores the insert time, not epoch 0 (#570)', async () => {
  const startedAt = Date.now();
  const saved = await insertMemory(db, { cwd: TEST_CWD, content: `fresh insert ${startedAt}`, scope: 'global', embedSync: false });
  const touched = db.prepare('SELECT last_touched_at FROM memories WHERE id = ?').get(saved.id).last_touched_at;
  assert.ok(touched >= startedAt && touched <= Date.now(), `last_touched_at ${touched} is the insert time`);
});

test('A4: the repair runs once -- a row archived after the marker stays archived on the next run (#570)', async () => {
  const later = seed({ content: 'floor-shaped, archived after the repair ran' });
  audit('summarize_skip_duplicate', later);
  const appliedBefore = auditCount('repair_trust_expiry_applied');

  await runMaintenance('second');

  assert.equal(state(later).decay_status, 'archived');
  assert.equal(auditCount('repair_trust_expiry_applied'), appliedBefore, 'no second repair audit');
});
