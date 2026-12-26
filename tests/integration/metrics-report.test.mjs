import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-26-stats-on-read: `diagnose --metrics` is computed from the raw records, over local calendar days.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-metrics-report-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { getMetricsDiagnostics } = await import('../../scripts/lib/admin/metrics-report.mjs');
const { cmdDiagnoseFeedback, getTuningDiagnostics } = await import('../../scripts/lib/admin/diagnose.mjs');

const DAY = 86_400_000;
const LOG = path.join(dataRoot, 'metrics.jsonl');
// 02:17 local time, the hour the daily run used to write its row at.
const now = new Date(2026, 5, 20, 2, 17).getTime();
const local = (daysBack, hour = 12, minute = 0) => new Date(2026, 5, 20 - daysBack, hour, minute).getTime();

function store(t) {
  const db = openDb();
  db.exec('DELETE FROM tasks; DELETE FROM audit_log; DELETE FROM metrics_daily_rollup');
  t.after(() => db.close());
  return db;
}
const log = (file, rows) => writeFileSync(file, rows.map(([ts, ms, hook = 'stop']) => `${JSON.stringify({ ts, hook, ms_total: ms })}\n`).join(''));
const audit = (db, ts, action = 'fixture', details = {}) =>
  db.prepare('INSERT INTO audit_log (ts, action, details) VALUES (?, ?, ?)').run(ts, action, JSON.stringify(details));
const call = (db, ts) => db.prepare(`INSERT INTO tasks (type, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, outcome)
  VALUES ('summarize_pending', ?, ?, ?, ?, 'success', 1, 'success')`).run(ts, ts, ts - 1000, ts);
test.beforeEach(() => { for (const file of [LOG, `${LOG}.1`]) rmSync(file, { force: true }); });

test('R1a: one day is today by the local calendar, two are today and yesterday', (t) => {
  const db = store(t);
  log(LOG, [[local(1, 23), 10], [local(0, 1), 20]]);
  assert.deepEqual([getMetricsDiagnostics(db, { days: 1, now }).hooks.calls, getMetricsDiagnostics(db, { days: 2, now }).hooks.calls], [1, 2]);
});

test('R1b: the window starts at a local midnight on the far side of a clock change', () => {
  // New York, 2026-03-08: the day has 23 hours. Two days ending on the 9th start at the 8th, 00:00 EST = 05:00Z.
  const script = `
    import { getMetricsDiagnostics } from ${JSON.stringify(new URL('../../scripts/lib/admin/metrics-report.mjs', import.meta.url).href)};
    import { openDb } from ${JSON.stringify(new URL('../../scripts/lib/db.mjs', import.meta.url).href)};
    const { hooks } = getMetricsDiagnostics(openDb(), { days: 2, now: Date.parse('2026-03-09T16:00:00Z') });
    process.stdout.write(JSON.stringify([hooks.calls, hooks.days]));`;
  log(LOG, [[Date.parse('2026-03-08T04:59:00Z'), 1], [Date.parse('2026-03-08T05:00:00Z'), 1]]);
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: 'America/New_York', NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  assert.equal(out, '[1,2]');
});

test('R1c: a part covers what the store and its retention reach, and averages over those days', (t) => {
  const db = store(t);
  for (let i = 0; i < 6; i += 1) call(db, local(0, 1));
  audit(db, local(2));
  const young = getMetricsDiagnostics(db, { days: 14, now });
  assert.deepEqual([young.llm.days, young.llm.avg_per_day, young.flow.days], [3, 2, 3]);
  audit(db, local(200));
  const old = getMetricsDiagnostics(db, { days: 90, now });
  assert.deepEqual([old.llm.days, old.embedding.days, old.flow.days], [31, 31, 90]);
  const kept = getMetricsDiagnostics(db, { days: 90, now, cfg: { retention: { tasks: { enabled: false, failed_days: 30 }, audit: { enabled: false, days: 30 } } } });
  assert.deepEqual([kept.llm.days, kept.embedding.days], [90, 90]);
});

test('R1d: percentiles are over the calls of the window, whichever generation holds them', (t) => {
  const db = store(t);
  log(`${LOG}.1`, [...Array(100)].map((_, i) => [local(3) + i, 10]));
  log(LOG, [[local(0, 1), 5000]]);
  assert.equal(getMetricsDiagnostics(db, { days: 14, now }).hooks.stop.p50, 10);
  rmSync(LOG);
  assert.equal(getMetricsDiagnostics(db, { days: 14, now }).hooks.calls, 100);
});

test('R1f: a trend needs a log that reaches back over the whole prior window', (t) => {
  const db = store(t);
  const priorStart = local(3, 0);
  const rows = [[local(2, 1), 100], [local(0, 1), 200]];
  log(LOG, [[priorStart, 1, 'other'], ...rows]);
  assert.deepEqual(getMetricsDiagnostics(db, { days: 2, now }).hooks.stop.trend, { metric: 'p50', arrow: '↑', delta_ms: 100, compare_days: 2 });
  log(LOG, [[priorStart + 60_000, 1, 'other'], ...rows]);
  assert.equal(getMetricsDiagnostics(db, { days: 2, now }).hooks.stop.trend, null);
});

test('R1g: an empty store has no data; one with audit rows and no log has every part, and no invented number', (t) => {
  const db = store(t);
  assert.deepEqual(getMetricsDiagnostics(db, { days: 7, now }), { no_data: true, days: 7, hooks: null, llm: null, flow: null, embedding: null, memory_pool: null });
  audit(db, local(0, 1), 'vec_backfill_run', { embedded: 5 });
  const got = getMetricsDiagnostics(db, { days: 7, now });
  assert.deepEqual([got.hooks.days, got.hooks.stop.p50, got.hooks.stop.status, got.llm.avg_per_day, got.embedding.avg_rate_per_day], [0, null, 'OK', 0, 5]);
});

test('R1h: suggestions wait for seven local days of audit rows, and never for more than the window holds', (t) => {
  const db = store(t);
  const noon = (back) => { const day = new Date(); return new Date(day.getFullYear(), day.getMonth(), day.getDate() - back, 0, 0, 1).getTime(); };
  for (let i = 0; i < 7; i += 1) audit(db, noon(0) + i);
  for (let back = 1; back < 6; back += 1) audit(db, noon(back));
  assert.deepEqual([getTuningDiagnostics(db).days_available, getTuningDiagnostics(db).insufficient], [6, true]);
  audit(db, noon(6));
  assert.equal(getTuningDiagnostics(db).insufficient, false);
  assert.equal(getTuningDiagnostics(db, { ...{ metrics_rollup: { min_days_for_tuning: 45 } } }).min_days, 30);
});

test('R4: --feedback names a window only where it reads one', (t) => {
  const db = store(t);
  const write = process.stdout.write;
  process.stdout.write = () => true;
  let stream, fallback;
  try {
    stream = cmdDiagnoseFeedback(db, { days: 30, json: true });
    writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false }, metrics: { decision_data: { enabled: false } } }));
    fallback = cmdDiagnoseFeedback(db, { days: 30, json: true });
  } finally {
    process.stdout.write = write;
  }
  assert.deepEqual([stream.days, fallback.days], [null, 30]);
});
