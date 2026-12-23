// Tester #568: `temporal_type='time-bound'` was only a label; an explicit `expires_at` is what actually ends a memory's
// life. Its read paths (retrieval, the stable injection predicate, the legacy inline session-start path) drop an expired
// row, daily maintenance archives it (never deletes), and `permanent` + an expiry is refused at the single INSERT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CCMEM_TEST_MODE = '1';
const DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-expiry-'));
process.env.CCMEM_DATA_ROOT = DATA_ROOT;
const TEST_CWD = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { runDailyMaintenance } = await import('../../scripts/daemon/tasks/daily-maintenance.mjs');
const { runDatingPass } = await import('../../scripts/lib/expiry.mjs');
const { cmdPin } = await import('../../scripts/lib/cmd/pin.mjs');
const { selectStableRows } = await import('../../scripts/lib/stable-section.mjs');
const { computeTuningSuggestions } = await import('../../scripts/lib/admin/diagnose.mjs');

const db = openDb();
const cfg = loadConfig();

test.after(() => {
  db.close();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

const marker = (label) => `expiry-probe ${label} ${Math.random().toString(36).slice(2)}`;

async function save(content, extra = {}) {
  return insertMemory(db, { cwd: TEST_CWD, content, scope: 'global', source: 'user_explicit', embedSync: false, ...extra });
}

const retrievedIds = async (prompt) => (await retrieveMemories(db, prompt, null, cfg)).rows.map((row) => row.id);

test('an unexpired row retrieves; an expired one does not (#568)', async () => {
  const word = `needle${Date.now()}`;
  const keep = await save(`${word} keep this`, { expiresAt: Date.now() + 60 * 60 * 1000 });
  const gone = await save(`${word} drop this`, { expiresAt: Date.now() - 1000 });
  // mutation: drop the expiry term from the retrieval SQL -> the expired id is returned, red
  const ids = await retrievedIds(`${word} keep`);
  assert.ok(ids.includes(keep.id), 'unexpired row retrieves');
  assert.ok(!ids.includes(gone.id), 'expired row does not retrieve');
});

test('the injection cache never names an expired row (#568)', async () => {
  const gone = await save(marker('cache-drop'), { expiresAt: Date.now() - 1000 });
  const keep = await save(marker('cache-keep'), { expiresAt: Date.now() + 60 * 60 * 1000, pinned: 1 });
  rebuildInjectionCache(db, null);
  const members = new Set(JSON.parse(db.prepare("SELECT member_ids FROM injection_cache WHERE scope='global'").get().member_ids));
  // mutation: drop the term from injectable.mjs -> the expired id is in member_ids, red
  assert.ok(!members.has(gone.id), 'expired row is not cached');
  assert.ok(members.has(keep.id), 'unexpired pinned row is cached');
});

test('daily maintenance archives an expired row and audits it, never deletes (#568)', async () => {
  const gone = await save(marker('archive-me'), { expiresAt: Date.now() - 1000 });
  await runDailyMaintenance(db, { payload: JSON.stringify({ lease_key: `expiry-${Date.now()}` }) });
  const row = db.prepare('SELECT decay_status, expire_reason FROM memories WHERE id=?').get(gone.id);
  // mutation: drop the archive loop -> decay_status stays active, red
  assert.equal(row.decay_status, 'archived');
  assert.equal(row.expire_reason, 'explicit');
  const audit = db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='memory_expired'").get();
  assert.ok(audit.n >= 1, 'an audit row records the expiry');
});

test('permanent plus an explicit expiry is refused at the INSERT (#568)', async () => {
  await assert.rejects(
    // mutation: drop the guard in insertMemory -> this save succeeds, red
    () => save(marker('permanent-expiry'), { temporalType: 'permanent', expiresAt: Date.now() + 1000 }),
    /permanent memory cannot also expire/
  );
});
// ---- #568 revision 1: every time-bound row gets a date; expiry is a reversible status change (spec 2026-12-02 §3, §7 B1-B7).

const DAY = 86400000;
const maintain = (label) => runDailyMaintenance(db, { payload: JSON.stringify({ lease_key: `dating-${label}-${Date.now()}` }) });
const row = (id) => ({ ...db.prepare('SELECT created_at, expires_at, expire_reason, decay_status, pinned FROM memories WHERE id = ?').get(id) });

function seedRaw({ ageDays, temporal = 'time-bound', expiresAt = null, reason = null, pinned = 0, decay = 'active', quarantinedAt = null }) {
  const created = Date.now() - ageDays * DAY;
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, quarantined_at,
                           temporal_type, expires_at, expire_reason, pinned, created_at, updated_at, last_touched_at)
     VALUES ('global', NULL, 'fact', ?, 'auto_inferred', 0.5, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(marker(`raw ${ageDays}d`), decay, quarantinedAt, temporal, expiresAt, reason, pinned, created, created, created).lastInsertRowid);
}

function withTtl(days, fn) {
  const configPath = path.join(DATA_ROOT, `ttl-${days}.json`);
  writeFileSync(configPath, JSON.stringify({ expiry: { time_bound_default_days: days } }));
  const previous = process.env.CCMEM_CONFIG_PATH;
  process.env.CCMEM_CONFIG_PATH = configPath;
  return Promise.resolve().then(fn).finally(() => {
    if (previous == null) delete process.env.CCMEM_CONFIG_PATH;
    else process.env.CCMEM_CONFIG_PATH = previous;
  });
}

test('B1: a time-bound insert is dated created_at + 30 d (default_ttl); other temporal types get no date (#568)', async () => {
  const tb = await save(marker('b1-time-bound'), { temporalType: 'time-bound' });
  const tbRow = row(tb.id);
  assert.equal(tbRow.expires_at, tbRow.created_at + 30 * DAY);
  assert.equal(tbRow.expire_reason, 'default_ttl');
  for (const temporalType of ['temporary', 'permanent', null]) {
    const other = row((await save(marker(`b1-${temporalType}`), { temporalType })).id);
    assert.deepEqual([other.expires_at, other.expire_reason], [null, null], `${temporalType} gets no date`);
  }
});

test('B2: expires_in_days is clamped to 1-365 (model); with permanent it is ignored and the insert succeeds (#568)', async () => {
  const low = row((await save(marker('b2-zero'), { temporalType: 'time-bound', expiresInDays: 0 })).id);
  assert.deepEqual([low.expires_at - low.created_at, low.expire_reason], [1 * DAY, 'model']);
  const high = row((await save(marker('b2-huge'), { temporalType: 'time-bound', expiresInDays: 10000 })).id);
  assert.deepEqual([high.expires_at - high.created_at, high.expire_reason], [365 * DAY, 'model']);
  const permanent = row((await save(marker('b2-permanent'), { temporalType: 'permanent', expiresInDays: 10 })).id);
  assert.deepEqual([permanent.expires_at, permanent.expire_reason], [null, null]);
});

const b3 = {};
test('B3: the dating pass dates undated rows, archives the passed one, leaves explicit and kept alone, and is idempotent (#568)', async () => {
  b3.u10 = seedRaw({ ageDays: 10 });
  b3.u40 = seedRaw({ ageDays: 40 });
  const explicitAt = Date.now() + 5 * DAY;
  b3.explicit = seedRaw({ ageDays: 40, expiresAt: explicitAt });
  b3.pinned = seedRaw({ ageDays: 40, pinned: 1 });
  b3.keptUnpinned = seedRaw({ ageDays: 40, reason: 'kept' });

  await maintain('b3');

  const u10 = row(b3.u10);
  assert.deepEqual([u10.expires_at, u10.expire_reason, u10.decay_status], [u10.created_at + 30 * DAY, 'default_ttl', 'active']);
  const u40 = row(b3.u40);
  assert.deepEqual([u40.expires_at, u40.decay_status], [u40.created_at + 30 * DAY, 'archived'], 'dated and archived in the same run');
  assert.deepEqual([row(b3.explicit).expires_at, row(b3.explicit).expire_reason], [explicitAt, null], 'an explicit date is never re-dated');
  assert.deepEqual([row(b3.pinned).expires_at, row(b3.pinned).expire_reason], [null, 'kept']);
  assert.deepEqual([row(b3.keptUnpinned).expires_at, row(b3.keptUnpinned).expire_reason], [null, 'kept'], 'kept stays undated');

  const changesBefore = db.prepare('SELECT total_changes() AS n').get().n;
  runDatingPass(db, loadConfig());
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - changesBefore, 0, 'a second dating pass writes nothing');
});

test('B4: an expired default_ttl row keeps its reason; memory_expired records previous_decay_status (#568)', () => {
  assert.equal(row(b3.u40).expire_reason, 'default_ttl');
  const audit = db.prepare(
    `SELECT a.details FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? AND a.action = 'memory_expired'`
  ).get(b3.u40);
  assert.equal(JSON.parse(audit.details).previous_decay_status, 'active');
});

test('B6: diagnose names the undated count, exactly 20 ids and "and 5 more"; with TTL 0 it says nothing (#568)', async () => {
  const ids = Array.from({ length: 25 }, () => seedRaw({ ageDays: 1 }));
  const suggestion = computeTuningSuggestions(db).find((s) => s.key === 'temporal.time_bound_without_expiry');
  assert.match(suggestion.rationale, /^25 time-bound memory\(ies\) have no date yet: /);
  const listed = suggestion.rationale.split(': ')[1].split(' … ')[0].split(', ').map(Number);
  assert.deepEqual(listed, ids.slice(0, 20));
  assert.match(suggestion.rationale, / … and 5 more$/);

  await withTtl(0, () => {
    assert.equal(computeTuningSuggestions(db).some((s) => s.key === 'temporal.time_bound_without_expiry'), false);
  });
  await maintain('b6-cleanup');
});

test('B5: pin restores an expired default_ttl row as kept, and after unpin it stays undated (#568)', async () => {
  const id = seedRaw({ ageDays: 40 });
  await maintain('b5-expire');
  assert.equal(row(id).decay_status, 'archived');

  await cmdPin(db, { id: `m${id}` });
  await maintain('b5-pin');
  assert.deepEqual([row(id).decay_status, row(id).expires_at, row(id).expire_reason], ['active', null, 'kept']);
  assert.equal(db.prepare(
    `SELECT COUNT(*) AS n FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? AND a.action = 'memory_expiry_reverted'`
  ).get(id).n, 1);

  await cmdPin(db, { id: `m${id}`, remove: true });
  await maintain('b5-unpin');
  assert.deepEqual([row(id).decay_status, row(id).expires_at, row(id).expire_reason], ['active', null, 'kept'],
    'kept is outside the backfill: unpinning does not re-date it');
});

test('B5: TTL 0 restores a default_ttl row (a quarantined one back to quarantine) and leaves an explicit one archived (#568)', async () => {
  const defaulted = seedRaw({ ageDays: 40 });
  const quarantined = seedRaw({ ageDays: 40, decay: 'quarantine', quarantinedAt: Date.now() - DAY });
  const explicit = seedRaw({ ageDays: 40, expiresAt: Date.now() - DAY });
  await maintain('b5-ttl-expire');
  for (const id of [defaulted, quarantined, explicit]) assert.equal(row(id).decay_status, 'archived');

  await withTtl(0, () => maintain('b5-ttl-zero'));

  assert.deepEqual([row(defaulted).decay_status, row(defaulted).expires_at, row(defaulted).expire_reason], ['active', null, null]);
  assert.equal(row(quarantined).decay_status, 'quarantine', 'restored to its recorded previous_decay_status');
  assert.deepEqual([row(explicit).decay_status, row(explicit).expire_reason], ['archived', 'explicit']);
});

test('B7: a dated row whose date passed is absent from retrieval and the stable section before the archive step (#568)', async () => {
  const word = `staleneedle${Date.now()}`;
  const saved = await save(`${word} stable row`, { expiresAt: Date.now() + DAY, pinned: 1 });
  rebuildInjectionCache(db, null);
  assert.ok(selectStableRows(db, 'demo/none').some((r) => r.id === saved.id), 'cached and injectable while dated in the future');

  // Time passes; no maintenance has run, the cache still names the row.
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, saved.id);

  assert.equal(selectStableRows(db, 'demo/none').some((r) => r.id === saved.id), false, 'not injected from a stale cache');
  assert.equal((await retrievedIds(`${word} stable`)).includes(saved.id), false, 'not retrieved');
});
