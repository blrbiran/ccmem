// Tester #568: `temporal_type='time-bound'` was only a label; an explicit `expires_at` is what actually ends a memory's
// life. Its read paths (retrieval, the stable injection predicate, the legacy inline session-start path) drop an expired
// row, daily maintenance archives it (never deletes), and `permanent` + an expiry is refused at the single INSERT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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