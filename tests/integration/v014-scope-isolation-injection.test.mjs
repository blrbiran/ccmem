import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Two channels decide what reaches the model on session start: retrieval
// (Tasks 2/3, scripts/lib/retrieval.mjs) and this injection_cache read in
// scripts/handlers/session-start.mjs. This file covers only the latter.
//
// handleSessionStart(hookData) opens its own db via openDb() and closes it
// itself (see the handler's try/finally) — it cannot be handed a db, so
// isolation has to come from the environment the process-level openDb()
// call resolves against, not from dependency injection.
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-w2-injection-'));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { setMode } = await import('../../scripts/lib/mode.mjs');
const { resolveProjectKey } = await import('../../scripts/lib/project-key.mjs');
const { handleSessionStart } = await import('../../scripts/handlers/session-start.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');

// Project keys are computed, never literals: resolveProjectKey(cwd) shells
// out to `git config --get remote.origin.url` in that cwd and falls back to
// `path:` + sha256(cwd).slice(0,16). Two fresh temp dirs are not git repos,
// so both take the fallback branch and differ by path.
const PROJ_A_CWD = mkdtempSync(path.join(tmpdir(), 'ccmem-w2-proj-a-'));
const PROJ_B_CWD = mkdtempSync(path.join(tmpdir(), 'ccmem-w2-proj-b-'));
const KEY_A = resolveProjectKey(PROJ_A_CWD);
const KEY_B = resolveProjectKey(PROJ_B_CWD);
assert.notEqual(KEY_A, KEY_B, 'fixture requires two distinct project keys');

const CONFIG_PATH = path.join(process.env.CCMEM_DATA_ROOT, 'session-start-config.json');
let previousConfigPath;

test.beforeEach(() => {
  previousConfigPath = process.env.CCMEM_CONFIG_PATH;
  process.env.CCMEM_CONFIG_PATH = CONFIG_PATH;
});

test.afterEach(() => {
  if (previousConfigPath === undefined) {
    delete process.env.CCMEM_CONFIG_PATH;
  } else {
    process.env.CCMEM_CONFIG_PATH = previousConfigPath;
  }
});

// loadConfig() re-reads from disk every call, so this can change per test without restarting the process.
function writeConfig(disableScopeIsolation) {
  writeFileSync(CONFIG_PATH, JSON.stringify({
    eval: { disable_scope_isolation: disableScopeIsolation }
  }));
}

// One stable rule per scope behind a real cache, in the same on-disk db the handlers open.
function seed() {
  const db = openDb();
  db.exec('DELETE FROM memories; DELETE FROM injection_cache; DELETE FROM recent_injections; DELETE FROM session_context');
  db.exec("DELETE FROM config_kv WHERE key = 'mode'");
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score,
                           status, decay_status, created_at, updated_at, last_touched_at)
     VALUES (?, ?, 'rule', ?, 'user_explicit', 0.5, 'active', 'active', ?, ?, ?)`
  );
  insert.run('global', null, 'GLOBAL-MARK', now, now, now);
  insert.run('project', KEY_A, 'PROJ-A-MARK', now, now, now);
  insert.run('project', KEY_B, 'PROJ-B-MARK', now, now, now);
  rebuildInjectionCache(db, KEY_A);
  rebuildInjectionCache(db, KEY_B);
  return db;
}
const marks = (out) => out.additionalContext.match(/\S+-MARK/g);

// runSessionStart takes NO db parameter — handleSessionStart(hookData)
// opens its own db via openDb() (see the real call sites at
// tests/integration/save-list-session-start.test.mjs:34 and :499). cwd is
// pinned to PROJ_A_CWD throughout so "own project" always resolves to
// SCOPE_A / KEY_A.
async function runSessionStart(disableScopeIsolation, sessionId = 's-w2-injection') {
  writeConfig(disableScopeIsolation);
  return handleSessionStart({ cwd: PROJ_A_CWD, session_id: sessionId });
}

// process.stderr.write is the existing repo warning channel (see
// SHADOW_NOTICE); testing it means capturing it.
function captureStderr() {
  const orig = process.stderr.write.bind(process.stderr);
  let buf = '';
  process.stderr.write = (chunk, ...rest) => { buf += String(chunk); return orig(chunk, ...rest); };
  return { read: () => buf, restore: () => { process.stderr.write = orig; } };
}

// WHY: the switch off/on split is the entire effect W2 has on the injection
// channel. Off must read only global + the caller's own project; on must
// read every scope in injection_cache.
test('session_start reads only own project + global when the switch is off', async () => {
  seed();
  assert.deepEqual(marks(await runSessionStart(false)), ['GLOBAL-MARK', 'PROJ-A-MARK']);
});

// WHY (session-scoped recall spec, Correction 2026-12-26): a global row a model inferred fits some project, rarely this
// one; it waits for a prompt that matches it. A person's own global rule, pinned or saved, is standing everywhere.
test('session_start sends a global row only when a person pinned or saved it', async () => {
  const db = seed();
  db.exec("UPDATE memories SET source = 'auto_inferred'");
  // The caches still name the row: the reader applies the rule too. Mutation: only the cache writer does -> red.
  assert.deepEqual(marks(await runSessionStart(false, 's-stale-cache')), ['PROJ-A-MARK']);
  rebuildInjectionCache(db, KEY_A);
  const members = db.prepare("SELECT member_ids FROM injection_cache WHERE scope = 'global'").get().member_ids;
  assert.equal(members, '[]', 'the global cache names standing rows only');
  db.exec("UPDATE memories SET pinned = 1 WHERE scope = 'global'");
  rebuildInjectionCache(db, KEY_A);
  // mutation: drop the pinned clause -> red
  assert.deepEqual(marks(await runSessionStart(false, 's-pinned')), ['GLOBAL-MARK', 'PROJ-A-MARK']);
  // mutation: drop the source clause -> 'session_start reads only own project + global' above goes red
});

test('session_start reads every row, global first, when the switch is on', async () => {
  seed();
  const found = marks(await runSessionStart(true));
  assert.equal(found[0], 'GLOBAL-MARK');
  assert.deepEqual([...found].sort(), ['GLOBAL-MARK', 'PROJ-A-MARK', 'PROJ-B-MARK']);
});

// WHY: diagnose's default output is only a count, no key names. This stderr
// line is the only signal that names, by key, that cross-project isolation
// is off; if it stays silent an operator has no way to know.
test('warns on stderr when the switch is on', async () => {
  seed();
  const cap = captureStderr();
  try {
    await runSessionStart(true);
  } finally {
    cap.restore();
  }
  assert.match(cap.read(), /disable_scope_isolation is ON/);
});

test('does not warn when the switch is off', async () => {
  seed();
  const cap = captureStderr();
  try {
    await runSessionStart(false);
  } finally {
    cap.restore();
  }
  assert.doesNotMatch(cap.read(), /disable_scope_isolation is ON/);
});

// WHY: shadow mode's early return sits AFTER the injection_cache SELECT, so
// the cross-project rows were genuinely read even though shadow mode
// discards the result. Silence there would be a lie. Shadow mode also
// writes SHADOW_NOTICE, so stderr holds two messages — match a substring,
// never assert the whole buffer.
test('warns in shadow mode too', async () => {
  const db = seed();
  setMode(db, 'shadow');
  const cap = captureStderr();
  try {
    await runSessionStart(true);
  } finally {
    cap.restore();
  }
  assert.match(cap.read(), /disable_scope_isolation is ON/);
});

// WHY: `mode === 'off'` returns before the injection_cache query ever runs,
// so nothing was read cross-project — warning here would be a false alarm.
test('does not warn in off mode', async () => {
  const db = seed();
  setMode(db, 'off');
  const cap = captureStderr();
  try {
    await runSessionStart(true);
  } finally {
    cap.restore();
  }
  assert.doesNotMatch(cap.read(), /disable_scope_isolation is ON/);
});

// FIX 2 (Important): same fail-safe read form as the retrieval channel (see
// v014-scope-isolation-retrieval.test.mjs) — session-start.mjs:77 reads
// config?.eval?.disable_scope_isolation === true. mergeConfig replaces the
// whole `eval` subtree on a scalar override, so a config file containing
// "eval": true (a plausible one-token typo for this key) makes config.eval a
// boolean and config.eval.disable_scope_isolation undefined. The required
// `=== true` form treats that as OFF (isolation HOLDS, no stderr warning);
// the forbidden `!== false` form would treat it as ON. Written straight to
// CCMEM_CONFIG_PATH (bypassing writeConfig()'s boolean-only shape) so the
// real loadConfig()/mergeConfig path is what's under test, not a simulation
// of it.
test('session_start keeps isolation and does not warn when config.eval is malformed', async () => {
  seed();
  writeFileSync(CONFIG_PATH, JSON.stringify({ eval: true }));
  const cap = captureStderr();
  try {
    const out = await handleSessionStart({ cwd: PROJ_A_CWD, session_id: 's-w2-malformed-eval' });
    assert.deepEqual(marks(out), ['GLOBAL-MARK', 'PROJ-A-MARK'], 'own project + global only — the other project row must not leak');
    assert.doesNotMatch(cap.read(), /disable_scope_isolation is ON/);
  } finally {
    cap.restore();
  }
});

// ============================================================
// Task 5: neither handler may leave a write behind while the switch is on.
//
// WHY this matters more than the read-path tests above: this switch is
// documented as a READ-ONLY degradation for an eval harness. With it on,
// retrieval returns OTHER PROJECTS' memory ids. Those ids flow into
// recent_injections and memory_feedback, and settlement later hands them to
// adjustTrust() (scripts/lib/trust.mjs), which runs
// `UPDATE memories SET trust_score = ..., last_touched_at = ? WHERE id = ?`
// with NO scope check. One eval run would permanently rewrite another
// project's memories, and turning the switch back off does not undo it —
// last_touched_at feeds decay and injection ordering. These tests are the
// only thing standing between the switch and that irreversible damage.
// ============================================================

// session-start writes ONLY recent_injections; it never touches memory_feedback — that INSERT
// lives solely in deliverToPrompt (delivery.mjs). The memory_feedback assertion
// below is therefore a guard against a future change to this handler, not
// evidence that this task's fix does anything for that table — the real
// proof for memory_feedback is in the prompt-submit tests further down.
test('session-start writes recent_injections when the switch is off', async () => {
  const db = seed();
  await runSessionStart(false);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM recent_injections').get().n > 0);
});

test('session-start writes no recent_injections rows while the switch is on', async () => {
  const db = seed();
  await runSessionStart(true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recent_injections').get().n, 0);
  // Guard against a future change, not proof about this one — see comment above.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_feedback').get().n, 0);
});

// prompt-submit writes both recent_injections and memory_feedback, under one guard.
const PROMPT_SUBMIT_TEXT = 'zebrafish research notes';

// Seeds one project-scoped memory for PROJ_A/KEY_A whose content shares
// words with PROMPT_SUBMIT_TEXT — this is what lets the non-vacuity probe below
// assert `matched > 0` instead of hoping.
function seedMemories() {
  const db = openDb();
  db.exec('DELETE FROM memories');
  db.exec('DELETE FROM recent_injections');
  db.exec('DELETE FROM memory_feedback');
  db.exec('DELETE FROM session_context');
  db.exec("DELETE FROM config_kv WHERE key = 'mode'");

  const now = Date.now();
  db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score,
                           status, decay_status, created_at, updated_at, last_touched_at)
     VALUES ('project', ?, 'fact', ?, 'auto_inferred', 0.5, 'active', 'active', ?, ?, ?)`
  ).run(KEY_A, 'zebrafish research notes for the prompt submit fixture', now, now, now);

  return db;
}

// handlePromptSubmit(hookData) is single-argument like handleSessionStart —
// it opens its own db via openDb() and closes it itself, so it reads
// whatever seedMemories() just wrote to the same on-disk db under
// CCMEM_DATA_ROOT. cwd is pinned to PROJ_A_CWD so the seeded row is always
// "own project" — cross-project matching is Tasks 2/3's concern, not this
// task's; this task only needs retrieval to match *something*.
async function runPromptSubmit(disableScopeIsolation, sessionId = 's-w2-prompt-submit') {
  writeConfig(disableScopeIsolation);
  return handlePromptSubmit({ cwd: PROJ_A_CWD, session_id: sessionId, prompt: PROMPT_SUBMIT_TEXT });
}

// WHY (non-vacuity probe, mandatory): both writes below are guarded by
// `rows.length`, so "zero rows written" is trivially true whenever retrieval
// simply matched nothing — a test that only checked the two COUNT(*)s would
// pass identically whether the guard exists or retrieval is just broken,
// proving nothing. handlePromptSubmit returns _metricFields.matched =
// rows.length (prompt-submit.mjs:128-130); asserting it is > 0 here is what
// turns "zero rows written" into "retrieval DID return rows and the writes
// were suppressed" instead of "nothing was retrieved".
test('prompt-submit writes neither recent_injections nor memory_feedback while the switch is on, even though retrieval matched', async () => {
  const db = seedMemories();
  const out = await runPromptSubmit(true);
  assert.ok(out._metricFields.matched > 0, 'fixture must actually match — otherwise this test is vacuous');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recent_injections').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_feedback').get().n, 0);
});

test('prompt-submit writes both recent_injections and memory_feedback as usual while the switch is off', async () => {
  const db = seedMemories();
  const out = await runPromptSubmit(false);
  assert.ok(out._metricFields.matched > 0, 'fixture must actually match — otherwise this test is vacuous');
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM recent_injections').get().n > 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM memory_feedback').get().n > 0);
});

test.after(() => {
  rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true });
  rmSync(PROJ_A_CWD, { recursive: true, force: true });
  rmSync(PROJ_B_CWD, { recursive: true, force: true });
});
