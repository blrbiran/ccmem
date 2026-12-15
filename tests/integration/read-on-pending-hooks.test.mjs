import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { getContextFilePath } from '../../scripts/lib/context-file.mjs';
import { SEED_WORD, assertDbUnchanged, dbBytes, frozenStore, isolatedEnv, latestShippedVersion, metricsLines, runHook, scriptsCopy } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §3 / §6 T3, T4, T7, T8.
 *
 * Before: the moment code carrying any new migration reached the checkout the hooks run from, every session on the
 * machine started with memory off until a human ran `admin daemon stop && admin migrate`. Now, while every pending
 * migration is additive, SessionStart and UserPromptSubmit keep injecting what the old schema holds -- the same rows the
 * migrated store would give -- write nothing to the database, and tell the person nothing is saved. Writes (Stop, save,
 * the daemon) stay gated. Each frozen case runs on a DELETE-mode store and on a WAL store with uncheckpointed frames
 * (where a read-write close would rewrite global.db).
 *
 * The code under test is a copy of scripts/ with one additive migration on top (tests/helpers/frozen-store.mjs).
 */
const LATEST = latestShippedVersion();
const PENDING = `${LATEST}->${LATEST + 1}`;
const SESSION = '7f1c2a90-4b1e-4c8e-9d1a-0c5e2f3a4b5c';
const RETRIEVABLE = 'quokkaflux';

function readContext(project) {
  const file = getContextFilePath(project, SESSION);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** A memory only retrieval finds (not in the injection cache), and an earlier prompt's unscored feedback row. */
function seedPromptHistory(db, { now }) {
  const id = Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, pinned, source, trust_score, decay_status,
       helpful_count, unhelpful_count, last_touched_at, created_at, updated_at)
     VALUES ('global', NULL, 'fact', ?, 0, 'user_explicit', 0.9, 'active', 0, 0, ?, ?, ?) RETURNING id`
  ).get(`${RETRIEVABLE} builds run on the green runner only`, now, now, now).id);
  db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at) VALUES (?, 1, 'user_prompt_submit', ?, ?)`)
    .run(SESSION, JSON.stringify([id]), now - 1000);
  // inferPrevTurnOutcome writes only when the current prompt is negative AND an unknown feedback row exists (review R-S5).
  db.prepare(`INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, recorded_at) VALUES (?, 'user_prompt_submit', ?, 'unknown', ?)`)
    .run(SESSION, JSON.stringify([id]), now - 1000);
}

for (const journal of ['delete', 'wal-frames']) {
  test(`SessionStart on a store one additive migration behind injects, writes nothing, says so (${journal}; spec §6 T3)`, (t) => {
    const copy = scriptsCopy(t);
    const { root, project } = frozenStore(t, { journal });
    const before = dbBytes(root);
    const out = runHook(copy, root, 'session-start', { session_id: SESSION, cwd: project });
    assert.equal(out.status, 0, out.stderr);
    // mutation: un-skip upsertSessionContext -> the read-only connection throws, memory goes off, red here and below
    assert.match(readContext(project), new RegExp(SEED_WORD), 'the seeded memory reaches the context file');
    // mutation: pass `db` to writeContextFile (recordWriteHistory) -- its error is caught internally, so stderr is the witness
    assert.doesNotMatch(out.stderr, /readonly|read-only view failed/, 'no write was attempted');
    const payload = JSON.parse(out.stdout);
    // mutation: drop the frozen notice -> red
    assert.match(payload.systemMessage ?? '', /memory is read-only for this session/);
    assert.match(payload.systemMessage ?? '', /admin daemon stop && ccmem admin migrate/);
    assert.match(payload.hookSpecificOutput.additionalContext, /ccmem context/, 'the read instruction is given as on a migrated store');
    assertDbUnchanged(before, dbBytes(root), `(${journal})`);
    const line = metricsLines(root).find((entry) => entry.hook === 'session_start');
    assert.equal(line?.schema_pending, PENDING);
    assert.equal(line?.error, null);
  });

  test(`UserPromptSubmit on the same store retrieves, writes nothing, counts the prompt as read-only (${journal}; spec §6 T4)`, (t) => {
    const copy = scriptsCopy(t);
    const { root, project } = frozenStore(t, { journal, seed: seedPromptHistory });
    const before = dbBytes(root);
    // A negative prompt: on a migrated store this would mark the previous turn's feedback row unhelpful (a write).
    const out = runHook(copy, root, 'prompt-submit', { session_id: SESSION, cwd: project, prompt: `wrong, how do ${RETRIEVABLE} builds run` });
    assert.equal(out.status, 0, out.stderr);
    // mutations: un-skip the memory_feedback insert / inferPrevTurnOutcome -> read-only error, memory off, red
    assert.match(readContext(project), new RegExp(RETRIEVABLE), 'the retrieved memory reaches the context file');
    assert.doesNotMatch(out.stderr, /readonly|read-only view failed/);
    assertDbUnchanged(before, dbBytes(root), `(${journal})`);
    const line = metricsLines(root).find((entry) => entry.hook === 'prompt_submit');
    assert.equal(line?.error, null);
    // mutation: drop the metrics field -> red
    assert.equal(line?.schema_pending, PENDING);
  });
}

test('writes stay gated while frozen: Stop records nothing, save and the daemon refuse (spec §6 T8)', (t) => {
  const copy = scriptsCopy(t);
  const { root, project } = frozenStore(t);
  const transcript = path.join(root, 'transcript.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`);
  const before = dbBytes(root);
  const stop = runHook(copy, root, 'stop', { session_id: SESSION, cwd: project, transcript_path: transcript });
  assert.equal(stop.status, 0, stop.stderr);
  // mutation: Stop opens with the CLI's read-only VIEW (`readOnly: true`, a read-write connection) -> it writes, red
  assertDbUnchanged(before, dbBytes(root), '(stop)');
  const probe = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
  try {
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM session_context').get().n, 0);
    assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
  } finally {
    probe.close();
  }
  const save = spawnSync(process.execPath, ['--no-warnings', copy.cli, 'save', 'x'], { encoding: 'utf8', env: isolatedEnv(root), timeout: 20_000, cwd: project });
  assert.equal(save.status, 1, save.stdout);
  assert.match(save.stderr, /schema migration required.*admin daemon stop && ccmem admin migrate/);
  const daemon = spawnSync(process.execPath, ['--no-warnings', path.join(copy.scripts, 'daemon', 'main.mjs')], { encoding: 'utf8', env: isolatedEnv(root), timeout: 20_000 });
  assert.equal(daemon.status, 1, daemon.stderr);
  assert.match(daemon.stderr, /daemon not starting.*schema migration required/);
  assertDbUnchanged(before, dbBytes(root), '(save, daemon)');
});

// Spec §2.2 / §6 T7: code that reads what its own pending migration adds (the GAP 2 shape) fails at prepare on the old
// store; while frozen that SQLite error is the migration's, so memory is off with today's notice, never a half answer.
const READS_PENDING_COLUMN = { 'lib/injectable.mjs': [['  "status = \'active\'",\n', '  "status = \'active\'",\n  "zz_test IS NULL",\n']] };

test('SessionStart whose code reads a column the pending migration adds: memory off with the notice (spec §6 T7)', (t) => {
  const copy = scriptsCopy(t, { patch: READS_PENDING_COLUMN });
  const { root, project } = frozenStore(t);
  const before = dbBytes(root);
  const out = runHook(copy, root, 'session-start', { session_id: SESSION, cwd: project });
  assert.equal(out.status, 0, out.stderr);
  const payload = JSON.parse(out.stdout);
  // mutation: remove the conversion -> the raw `no such column` error gets no notice, red
  assert.match(payload.systemMessage ?? '', /memory is off for this session.*schema migration required/);
  assert.equal(payload.hookSpecificOutput.additionalContext, '');
  assert.match(out.stderr, /no such column: zz_test/, 'the original error stays visible on stderr');
  assertDbUnchanged(before, dbBytes(root));
});

test('UserPromptSubmit whose code reads a pending column: the previous context file is not passed off as this answer (spec §6 T7, R-S1)', (t) => {
  const copy = scriptsCopy(t, { patch: READS_PENDING_COLUMN });
  const { root, project } = frozenStore(t);
  const file = getContextFilePath(project, SESSION);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'an earlier prompt\'s context\n');
  const out = runHook(copy, root, 'prompt-submit', { session_id: SESSION, cwd: project, prompt: `how do ${SEED_WORD} deploys go` });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.additionalContext, '');
  const line = metricsLines(root).find((entry) => entry.hook === 'prompt_submit');
  // mutation: leave the context-block catch logging while frozen -> the hook "succeeds" with error null, red
  assert.match(line?.error ?? '', /schema migration required/);
});

test('review replacement: a failed notice read on a frozen store withdraws the old context', t => {
  const copy = scriptsCopy(t);
  const {root,project} = frozenStore(t);
  const db = new DatabaseSync(path.join(root,'global.db'));
  db.exec('DROP TABLE llm_switch_proposals');
  db.close();
  writeFileSync(path.join(root,'config.json'),JSON.stringify({embedding:{enabled:false},retrieval:{applicable:{enabled:true,mode:'replace'}}}));
  const file=getContextFilePath(project,SESSION);
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,'prior private fixture context\n');
  const before=dbBytes(root);
  const out=runHook(copy,root,'prompt-submit',{session_id:SESSION,cwd:project,prompt:`Inspect ${SEED_WORD} deploys`});
  assert.equal(out.status,0,out.stderr);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.additionalContext,'');
  const metric=metricsLines(root).find(entry=>entry.hook==='prompt_submit');
  assert.match(metric?.error ?? '',/schema migration required/);
  assert.equal(readFileSync(file,'utf8').trim(),'<!-- ccmem: no relevant memories -->');
  assertDbUnchanged(before,dbBytes(root));
});

test('a non-SQLite error while frozen is not blamed on the migration (spec §6 T7, R-N4)', (t) => {
  const copy = scriptsCopy(t);
  const { root, project } = frozenStore(t);
  writeFileSync(path.join(root, 'config.json'), '{ not json');
  const out = runHook(copy, root, 'session-start', { session_id: SESSION, cwd: project });
  assert.equal(out.status, 0, out.stderr);
  const payload = JSON.parse(out.stdout);
  // mutation: convert every error, not only SQLite ones -> "memory is off ... schema migration required", red
  assert.doesNotMatch(payload.systemMessage ?? '', /schema migration required/);
  const line = metricsLines(root).find((entry) => entry.hook === 'session_start');
  assert.ok(line?.error, 'the failure is recorded');
  assert.doesNotMatch(line.error, /schema migration required/);
});
