import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #577 (spec 2026-12-01-pi-omp-coverage-design.md). Phase 1 stored pi as NULL in the three CHECKed columns
// (recent_injections.agent, memory_feedback.agent, memories.origin_agent); migration 024 (phase 2, criterion 9) widened
// those CHECKs, so pi is now 'pi' everywhere -- a per-agent GROUP BY no longer lumps pi with "unknown". An unrecognised
// --agent keeps Claude Code's output byte for byte, but is attributed to no one. Everything here runs on a temp data
// root; no real ~/.pi or ~/.claude/ccmem is touched.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-pi-attribution-'));
const configPath = path.join(dataRoot, 'config.json');
writeFileSync(configPath, JSON.stringify({
  summarize: { min_transcript_after_clean: 1, content_refiner: { enabled: false } },
  save: { max_chars_per_memory: 500 }
}));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CCMEM_CONFIG_PATH = configPath;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const { metricsFile } = await import('../../scripts/lib/metrics.mjs');

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(ROOT, 'scripts/hook.mjs');
const PI_FIXTURE = path.join(ROOT, 'tests/fixtures/transcripts/pi-session.jsonl');
const env = { ...process.env };
delete env.CCMEM_INTERNAL;

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

function runHook(args, input) {
  return spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', HOOK, ...args], { cwd: ROOT, env, encoding: 'utf8', input: JSON.stringify(input) });
}

function withDb(fn) {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function metricLines() {
  return existsSync(metricsFile()) ? readFileSync(metricsFile(), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function seed(cwd, word) {
  const db = openDb();
  try {
    const now = Date.now();
    db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES ('global', NULL, 'rule', 'pi attribution seed rule', 'auto_inferred', 0.5, 1, 'active', 'active', ?, ?, ?)`
    ).run(now, now, now);
    await insertMemory(db, { cwd, content: `${word} is the retrieval target`, scope: 'project', type: 'fact', tags: ['retrieval_only'], embedSync: false });
    rebuildInjectionCache(db, null);
  } finally {
    db.close();
  }
}

const plain = (rows) => rows.map((row) => ({ ...row }));
const rowsFor = (sessionId) => withDb((db) => ({
  context: plain(db.prepare('SELECT agent FROM session_context WHERE session_id = ?').all(sessionId)),
  cursor: plain(db.prepare('SELECT transcript_agent, last_seq FROM session_context WHERE session_id = ?').all(sessionId)),
  injections: plain(db.prepare('SELECT inject_source, agent FROM recent_injections WHERE session_id = ? ORDER BY id').all(sessionId)),
  feedback: plain(db.prepare('SELECT agent FROM memory_feedback WHERE session_id = ? ORDER BY id').all(sessionId)),
  tasks: db.prepare("SELECT payload FROM tasks WHERE type = 'summarize_pending' AND json_extract(payload, '$.session_id') = ?").all(sessionId)
    .map((row) => JSON.parse(row.payload))
}));

test('--agent pi after migration 024: session_context, the three CHECKed columns, the payload and metrics all say pi (#577)', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-pi-cwd-'));
  const word = `pineedle${Date.now()}`;
  await seed(cwd, word);
  const sessionId = 'pi-phase1-1';
  const metricsBefore = metricLines().length;

  const start = runHook(['session-start', '--agent', 'pi'], { session_id: sessionId, cwd });
  assert.equal(start.status, 0, start.stderr);
  assert.match(JSON.parse(start.stdout).hookSpecificOutput.additionalContext, /After compaction, ALWAYS re-read/, 'pi gets the omp wording, not /compact');
  const prompt = runHook(['prompt-submit', '--agent', 'pi'], { session_id: sessionId, cwd, prompt: `tell me about ${word}` });
  assert.equal(prompt.status, 0, prompt.stderr);
  const stop = runHook(['stop', '--agent', 'pi'], { session_id: sessionId, cwd, transcript_path: PI_FIXTURE });
  assert.equal(stop.status, 0, stop.stderr);
  for (const result of [start, prompt, stop]) assert.doesNotMatch(result.stderr, /unrecognised|failed/, result.stderr);

  const rows = rowsFor(sessionId);
  // mutation: remove 'pi' from KNOWN_AGENTS -> session_context.agent NULL (and claude wording), red
  assert.deepEqual(rows.context, [{ agent: 'pi' }]);
  // mutation: leave 'pi' out of STORABLE_AGENTS (phase-1 mapping) -> NULL here, red
  assert.deepEqual(rows.injections, [{ inject_source: 'session_start', agent: 'pi' }, { inject_source: 'user_prompt_submit', agent: 'pi' }]);
  assert.deepEqual(rows.feedback, [{ agent: 'pi' }]);
  // Transcript cursor: the queued row names the session; the parser is recorded beside the attribution, and the daemon
  // derives the memory's origin from session_context.agent when it runs.
  assert.deepEqual(rows.tasks, [{ session_id: sessionId }]);
  assert.deepEqual(rows.cursor, [{ transcript_agent: 'pi', last_seq: 5 }], 'the stop counted the pi transcript through the tree parser');

  const metrics = metricLines().slice(metricsBefore);
  assert.deepEqual(metrics.map((line) => [line.hook, line.agent, line.agent_unrecognised]), [
    ['session_start', 'pi', undefined],
    ['prompt_submit', 'pi', undefined],
    ['stop', 'pi', undefined]
  ]);  // #576 remainder: the line carries the session, so it joins to recent_injections by session.
  // mutation: drop session_id from withAgentMetric in scripts/hook.mjs -> undefined, red
  assert.deepEqual(metrics.map((line) => line.session_id), [sessionId, sessionId, sessionId]);
});

test('an unrecognised --agent: Claude Code output byte for byte, a stderr warning, NULL attribution everywhere (#577)', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-bogus-cwd-'));
  const word = `bogusneedle${Date.now()}`;
  await seed(cwd, word);
  const sessionId = 'bogus-1';

  const plainStart = runHook(['session-start'], { session_id: sessionId, cwd });
  const plainPrompt = runHook(['prompt-submit'], { session_id: sessionId, cwd, prompt: `tell me about ${word}` });
  const metricsBefore = metricLines().length;
  const plainRows = rowsFor(sessionId);
  const bogusStart = runHook(['session-start', '--agent', 'bogus'], { session_id: sessionId, cwd });
  const bogusPrompt = runHook(['prompt-submit', '--agent', 'bogus'], { session_id: sessionId, cwd, prompt: `tell me about ${word}` });
  for (const result of [plainStart, plainPrompt, bogusStart, bogusPrompt]) assert.equal(result.status, 0, result.stderr);
  assert.equal(bogusStart.stdout, plainStart.stdout);
  assert.equal(bogusPrompt.stdout, plainPrompt.stdout);
  // mutation: drop the warning -> red
  assert.match(bogusStart.stderr, /^ccmem: unrecognised --agent 'bogus'; using Claude Code's output, not attributed$/m);
  assert.doesNotMatch(plainStart.stderr, /unrecognised/);

  const rows = rowsFor(sessionId);
  // mutation: write the behaviour value instead of the attribution -> 'claude-code' in the bogus rows, red
  assert.deepEqual(rows.context, [{ agent: null }]);
  // The no-agent runs before it are claude-code; every row the bogus runs wrote is NULL.
  assert.ok(plainRows.injections.length > 0 && plainRows.injections.every((row) => row.agent === 'claude-code'));
  assert.deepEqual(plainRows.feedback, [{ agent: 'claude-code' }]);
  const bogusInjections = rows.injections.slice(plainRows.injections.length);
  assert.ok(bogusInjections.length > 0, 'the bogus prompt wrote an injection row');
  assert.ok(bogusInjections.every((row) => row.agent === null), JSON.stringify(bogusInjections));
  assert.deepEqual(rows.feedback.slice(plainRows.feedback.length), [{ agent: null }]);
  const metrics = metricLines().slice(metricsBefore);
  assert.deepEqual(metrics.map((line) => [line.hook, line.agent, line.agent_unrecognised]), [
    ['session_start', null, 'bogus'],
    ['prompt_submit', null, 'bogus']
  ]);

  const stop = runHook(['stop', '--agent', 'bogus'], { session_id: sessionId, cwd, transcript_path: PI_FIXTURE });
  assert.equal(stop.status, 0, stop.stderr);
  const after = rowsFor(sessionId);
  assert.deepEqual(after.cursor.map((row) => row.transcript_agent), ['claude-code'], 'the parser stays Claude Code\'s');
  assert.deepEqual(after.context, [{ agent: null }], 'the origin the daemon derives is NULL');
});

async function summarize(sessionId, payload) {
  const task = withDb((db) => {
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'queued')`
    ).run(JSON.stringify({ session_id: sessionId, last_message_seq: 5, ...payload }), Date.now(), Date.now());
    return db.prepare("SELECT * FROM tasks WHERE type = 'summarize_pending' ORDER BY id DESC LIMIT 1").get();
  });
  const db = openDb();
  try {
    await runSummarizePending(db, task);
  } finally {
    db.close();
  }
}

test('the daemon honours payload.origin_agent and never writes a value the CHECK would reject (#577)', async () => {
  const llm = (content) => JSON.stringify({ synthesized: [{ content, type: 'rule', scope: 'project', tags: ['test'] }] });
  const originOf = (content) => withDb((db) => {
    const row = db.prepare('SELECT origin_agent FROM memories WHERE content = ?').get(content);
    return row ? { ...row } : row;
  });

  // A bogus-agent stop: parser claude-code, origin null. mutation: ignore `'origin_agent' in payload` -> 'claude-code', red
  const claudeTranscript = path.join(dataRoot, 'bogus-transcript.jsonl');
  writeFileSync(claudeTranscript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Always run the linter before committing.' } })}\n`
    + `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Noted.' } })}\n`);
  await summarize('daemon-bogus', { transcript_path: claudeTranscript, agent: 'claude-code', origin_agent: null, llm_output: llm('Run the linter before every commit here.') });
  assert.deepEqual(originOf('Run the linter before every commit here.'), { origin_agent: null });

  // A pi stop: the pi parser reads the excerpt, the memory is stored with origin 'pi' (migration 024).
  await summarize('daemon-pi', { transcript_path: PI_FIXTURE, agent: 'pi', origin_agent: 'pi', llm_output: llm('This repo tests with node --test.') });
  assert.deepEqual(originOf('This repo tests with node --test.'), { origin_agent: 'pi' });
  const excerpt = withDb((db) => JSON.parse(db.prepare(
    "SELECT details FROM audit_log WHERE action = 'summarize_pending_applied' AND json_extract(details, '$.session_id') = 'daemon-pi'"
  ).get().details).transcript_excerpt);
  assert.match(excerpt, /Use node --test from now on/);
  assert.equal(excerpt.includes('INJECTED-PI'), false);
  assert.equal(excerpt.includes('ABANDONED'), false);

  // A payload with no origin_agent key (queued by an older build) keeps today's meaning, mapped through the CHECK set:
  // codex stays codex, pi stays pi; an id outside the CHECK set is stored NULL instead of failing the insert.
  await summarize('daemon-old-codex', { transcript_path: path.join(ROOT, 'tests/fixtures/transcripts/codex-rollout.jsonl'), agent: 'codex', llm_output: llm('Old build codex memory.') });
  assert.deepEqual(originOf('Old build codex memory.'), { origin_agent: 'codex' });
  await summarize('daemon-old-pi', { transcript_path: PI_FIXTURE, agent: 'pi', llm_output: llm('Old build pi memory.') });
  assert.deepEqual(originOf('Old build pi memory.'), { origin_agent: 'pi' });
  // mutation: drop storableAgent at the daemon write -> the CHECK rejects 'gemini', no row, red
  await summarize('daemon-old-gemini', { transcript_path: claudeTranscript, agent: 'gemini', llm_output: llm('Old build gemini memory.') });
  assert.deepEqual(originOf('Old build gemini memory.'), { origin_agent: null });
});
