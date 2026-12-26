import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-24-session-scoped-recall-design.md §2-§3: memories go into the conversation, once per window.
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-delivery-'));
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(process.env.CCMEM_DATA_ROOT, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-delivery-cwd-'));
test.after(() => { for (const dir of [process.env.CCMEM_DATA_ROOT, cwd]) rmSync(dir, { recursive: true, force: true }); });

const { openDb } = await import('../../scripts/lib/db.mjs');
const { DELIVERY_MAX_BYTES, readWindow, renderDelivery, WINDOW_PROMPTS } = await import('../../scripts/lib/delivery.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { runWithBudget } = await import('../../scripts/lib/hook-safety.mjs');
const { recordMetric } = await import('../../scripts/lib/metrics.mjs');
const { cmdAdminDiagnose } = await import('../../scripts/lib/admin/diagnose.mjs');
const { handleSessionStart } = await import('../../scripts/handlers/session-start.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');

const withDb = async (work) => {
  const db = openDb();
  try { return await work(db); } finally { db.close(); }
};
// `retrieval_only` keeps a fact out of the stable section, so only a prompt can deliver it.
const fact = (content) => withDb(async (db) => Number((await insertMemory(db, { cwd, content, type: 'fact', tags: ['retrieval_only'], embedSync: false })).id));
const rule = (content) => withDb(async (db) => Number((await insertMemory(db, { cwd, content, type: 'rule', embedSync: false })).id));
const start = async (session_id, source, deps) => (await handleSessionStart({ session_id, cwd, ...(source ? { source } : {}) }, deps)).additionalContext;
const ask = async (session_id, prompt, deps) => (await handlePromptSubmit({ session_id, cwd, prompt }, deps)).additionalContext;
const ledger = (session) => withDb((db) => db.prepare('SELECT prompt_idx, inject_source, mem_ids FROM recent_injections WHERE session_id = ? ORDER BY id').all(session)
  .map((row) => [row.prompt_idx, row.inject_source, JSON.parse(row.mem_ids)]));

const stable = await rule('Stable rule: run the linter first');
const walrus = await fact('The walrus service listens on port 7311');
const heron = await fact('The heron queue is drained by cron');

test('a rendered row names its id and date; a row that does not fit is skipped whole', () => {
  const at = Date.parse('2026-05-06T12:00:00Z');
  const { text, rows } = renderDelivery([
    { id: 1, content: 'a', created_at: at }, { id: 2, content: '中'.repeat(DELIVERY_MAX_BYTES), created_at: at }, { id: 3, content: 'c', created_at: at }]);
  assert.match(text, /^ccmem: .*\n\[m1, 2026-05-06\] a\n\[m3, 2026-05-06\] c$/);
  assert.deepEqual(rows.map((row) => row.id), [1, 3]);
  assert.deepEqual(renderDelivery([]), { text: '', rows: [] });
});

test('the start text is sent once, a memory once, and both are on record', async () => {
  const s = 'once';
  assert.match(await start(s, 'startup'), /Stable rule: run the linter first/);
  assert.equal(await start(s, 'resume'), '', 'a resumed conversation still holds it');
  assert.match(await ask(s, 'walrus port'), new RegExp(`\\[m${walrus}, \\d{4}-\\d\\d-\\d\\d\\] The walrus service`));
  assert.equal(await ask(s, 'walrus port again'), '');
  assert.match(await ask(s, 'heron cron'), /heron queue/);
  assert.equal(await ask(s, 'linter'), '', 'a stable rule is already in the conversation');
  assert.deepEqual(await ledger(s), [[0, 'window_start', [stable]], [1, 'user_prompt_submit', [walrus]], [2, 'user_prompt_submit', []],
    [3, 'user_prompt_submit', [heron]], [4, 'user_prompt_submit', []]]);
  const feedback = await withDb((db) => db.prepare('SELECT injected_ids, outcome FROM memory_feedback WHERE session_id = ? ORDER BY id').all(s).map((row) => ({ ...row })));
  assert.deepEqual(feedback, [{ injected_ids: `[${walrus}]`, outcome: 'unknown' }, { injected_ids: `[${heron}]`, outcome: 'unknown' }]);
  assert.match(await ask('another-session', 'walrus port'), /7311/, 'sessions do not share a window');
});

test('a compaction sends the rules and the last delivered rows again, and opens a new window', async () => {
  const s = 'compacted';
  await start(s);
  await ask(s, 'walrus port');
  const text = await start(s, 'compact');
  assert.match(text, /run the linter first[\s\S]*walrus service/);
  assert.doesNotMatch(text, /heron/);
  assert.equal(await ask(s, 'walrus port'), '', 'what was resent counts as delivered');
  await start(s, 'clear');
  assert.match(await ask(s, 'walrus port'), /7311/, 'a cleared conversation holds nothing');
});

test('a session whose start was never recorded still gets each memory once, and its rules at the next start', async () => {
  const s = 'no-start';
  assert.match(await ask(s, 'walrus port'), /7311/);
  assert.equal(await ask(s, 'walrus port'), '');
  assert.match(await start(s, 'resume'), /run the linter first/);
});

test('a delivery counts for WINDOW_PROMPTS prompts, empty ones included', async () => {
  const s = 'healing';
  await start(s);
  assert.match(await ask(s, 'walrus port'), /7311/);
  for (let i = 0; i < WINDOW_PROMPTS - 1; i += 1) assert.equal(await ask(s, 'nothing matches qqqq'), '');
  assert.equal(await ask(s, 'walrus port'), '', 'still within the bound');
  assert.match(await ask(s, 'walrus port'), /7311/);
  assert.match(await ask(s, 'linter'), /run the linter first/, 'the start row ages out the same way');
});

test('an answer given after the budget ended is not recorded', async () => {
  const s = 'late';
  await start(s);
  assert.equal(await ask(s, 'walrus port', { live: () => false }), '');
  assert.equal((await ledger(s)).length, 1);
  assert.match(await ask(s, 'walrus port'), /7311/);
  await start('late-start', undefined, { live: () => false });
  assert.deepEqual(await ledger('late-start'), []);
  let live;
  await runWithBudget('t', 5, async (isLive) => { live = isLive; assert.equal(isLive(), true); await new Promise((done) => { setTimeout(done, 40); }); }).catch(() => {});
  assert.equal(live(), false);
});

test('a record that cannot be written costs a repeat, never the memory', async () => {
  const s = 'unrecordable';
  await withDb((db) => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON recent_injections WHEN NEW.session_id = 'unrecordable' BEGIN SELECT RAISE(ABORT, 'refused'); END"));
  const write = process.stderr.write;
  let err = '';
  process.stderr.write = (chunk) => { err += chunk; return true; };
  try {
    assert.match(await ask(s, 'walrus port'), /7311/);
    assert.match(await ask(s, 'walrus port'), /7311/);
  } finally {
    process.stderr.write = write;
    await withDb((db) => db.exec('DROP TRIGGER refuse'));
  }
  assert.match(err, /delivery not recorded \(refused\)/);
});

// #810: a store that refuses the window row lost the session's stable rules, and every readout stayed green.
test('a start whose record is refused still sends the rules, and diagnose counts both hooks\' refusals', async () => {
  const s = 'refused';
  await withDb((db) => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON recent_injections WHEN new.session_id = 'refused' BEGIN SELECT RAISE(ABORT, 'no record'); END"));
  try {
    const started = await handleSessionStart({ session_id: s, cwd, source: 'startup' });
    // mutation: let the record's error out of the handler -> no rules, red
    assert.match(started.additionalContext, /Stable rule: run the linter first/);
    assert.deepEqual(started._metricFields, { delivery_error: 'no record' });
    const asked = await handlePromptSubmit({ session_id: s, cwd, prompt: 'walrus port' });
    assert.match(asked.additionalContext, /7311/);
    assert.equal(asked._metricFields.delivery_error, 'no record');
    recordMetric({ hook: 'session_start', error: null, ...started._metricFields });
    recordMetric({ hook: 'prompt_submit', error: null, ...asked._metricFields });
    recordMetric({ hook: 'session_start', error: 'timeout' });
    recordMetric({ hook: 'session_start', error: null });
    const { hook_errors_24h: errors } = await withDb((db) => cmdAdminDiagnose(db, { cwd }));
    assert.deepEqual(errors.sort((a, b) => `${a.hook}${a.error}`.localeCompare(`${b.hook}${b.error}`)), [
      { hook: 'prompt_submit', error: 'no record', delivered: true, count: 1 }, { hook: 'session_start', error: 'no record', delivered: true, count: 1 },
      { hook: 'session_start', error: 'timeout', delivered: false, count: 1 }]);
  } finally {
    await withDb((db) => db.exec('DROP TRIGGER refuse'));
  }
});

test('neither a session the store refuses to register nor a busy store costs a hook its memories', async () => {
  const both = async (s) => [await handleSessionStart({ session_id: s, cwd, source: 'startup' }), await handlePromptSubmit({ session_id: s, cwd, prompt: 'walrus port' })];
  const sent = ([started, asked], error) => {
    assert.match(started.additionalContext, /Stable rule: run the linter first/);
    assert.match(asked.additionalContext, /7311/);
    for (const { _metricFields } of [started, asked]) assert.match(_metricFields.delivery_error, error);
  };
  await withDb((db) => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON session_context WHEN new.session_id = 'unregistered' BEGIN SELECT RAISE(ABORT, 'no session'); END"));
  try {
    // mutation: register the session outside the record -> the handler throws, red
    sent(await both('unregistered'), /no session/);
  } finally {
    await withDb((db) => db.exec('DROP TRIGGER refuse'));
  }
  const writer = openDb();
  try {
    writer.exec('BEGIN IMMEDIATE');
    const began = Date.now();
    sent(await both('busy'), /locked/);
    // The host gives a session start 2 s. mutation: keep the store's own 5 s patience -> over 10 s, red
    assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
  }
});

test('without a session id nothing is recorded and memories are still delivered', async () => {
  assert.match((await handlePromptSubmit({ cwd, prompt: 'walrus port' })).additionalContext, /7311/);
});

test('a row archived after it was delivered is not resent after a compaction', async () => {
  const s = 'archived';
  const id = await fact('The osprey token rotates weekly');
  await start(s);
  assert.match(await ask(s, 'osprey token'), /weekly/);
  await withDb((db) => db.prepare("UPDATE memories SET decay_status = 'archived' WHERE id = ?").run(id));
  assert.doesNotMatch(await start(s, 'compact'), /osprey/);
});

test('the metrics say what was delivered and what was held back', async () => {
  const s = 'metrics';
  await start(s);
  const fields = async () => (await handlePromptSubmit({ session_id: s, cwd, prompt: 'walrus port' }))._metricFields;
  const first = await fields();
  assert.deepEqual([first.matched, first.retrieval_repeated, first.retrieval_candidates], [1, 0, 1]);
  assert.ok(first.delivered_bytes > 0);
  const second = await fields();
  assert.deepEqual([second.matched, second.delivered_bytes, second.retrieval_repeated], [0, 0, 1]);
});

test('files the old delivery left are removed: the session\'s own at once, others after a day; nothing else is touched', async () => {
  const dir = path.join(cwd, '.ccmem');
  const name = (session) => `context-${createHash('sha256').update(session).digest('hex').slice(0, 16)}.md`;
  mkdirSync(dir);
  for (const file of [name('mine'), name('fresh'), name('stale'), 'notes.md']) writeFileSync(path.join(dir, file), 'x');
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  for (const file of [name('stale'), 'notes.md']) utimesSync(path.join(dir, file), old, old);
  await ask('mine', 'walrus port');
  assert.deepEqual(readdirSync(dir).sort(), [name('fresh'), name('stale'), 'notes.md'].sort());
  await start('mine');
  assert.deepEqual(readdirSync(dir).sort(), [name('fresh'), 'notes.md'].sort());
  for (const file of [name('fresh'), 'notes.md']) rmSync(path.join(dir, file));
  await start('mine', 'resume');
  assert.equal(existsSync(dir), false, 'an empty directory goes too');
});

test('readWindow is null for an unknown session', () => withDb((db) => {
  assert.equal(readWindow(db, 'never-seen'), null);
  assert.equal(readWindow(db, undefined), null);
}));

test('a notice or another agent asks for nothing and does not use up the window', async () => {
  const s = 'machine';
  await start(s);
  // mutation: rank the raw prompt instead of a person's words -> the walrus row is delivered here, red
  for (const text of ['<task-notification>\n<summary>walrus port</summary>\n</task-notification>',
    'Another Claude session sent a message:\n<agent-message from="a1">\nwalrus port']) {
    const out = await handlePromptSubmit({ session_id: s, cwd, prompt: text });
    assert.equal(out.additionalContext, '');
    assert.equal(out._metricFields.recall_skipped, 'not_a_person');
  }
  assert.deepEqual((await ledger(s)).map((row) => row[1]), ['window_start'], 'neither is a prompt of the window');
  // mutation: rank the raw prompt -> the reminder's words match, red
  assert.equal(await ask(s, '<system-reminder>walrus port</system-reminder>\nsomething unrelated'), '');
  assert.match(await ask(s, 'walrus port'), /7311/);
});

test('a session whose first prompt is a notice is still registered', async () => {
  await handlePromptSubmit({ session_id: 'notice-first', cwd, prompt: '<task-notification>\n</task-notification>' });
  assert.equal(await withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM session_context WHERE session_id = 'notice-first'").get().n), 1);
});
