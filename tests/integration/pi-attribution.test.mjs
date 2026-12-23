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
const { modelAnswering, seedSummarizeTask } = await import('../helpers/summarize-task.mjs');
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
  assert.match(JSON.parse(start.stdout).hookSpecificOutput.additionalContext, /pi attribution seed rule/);
  const prompt = runHook(['prompt-submit', '--agent', 'pi'], { session_id: sessionId, cwd, prompt: `${word} retrieval target` });
  assert.equal(prompt.status, 0, prompt.stderr);
  const stop = runHook(['stop', '--agent', 'pi'], { session_id: sessionId, cwd, transcript_path: PI_FIXTURE });
  assert.equal(stop.status, 0, stop.stderr);
  for (const result of [start, prompt, stop]) assert.doesNotMatch(result.stderr, /unrecognised|failed/, result.stderr);

  const rows = rowsFor(sessionId);
  // mutation: remove 'pi' from KNOWN_AGENTS -> session_context.agent NULL (and claude wording), red
  assert.deepEqual(rows.context, [{ agent: 'pi' }]);
  // mutation: leave 'pi' out of STORABLE_AGENTS (phase-1 mapping) -> NULL here, red
  assert.deepEqual(rows.injections, [{ inject_source: 'window_start', agent: 'pi' }, { inject_source: 'user_prompt_submit', agent: 'pi' }]);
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
  const plainPrompt = runHook(['prompt-submit'], { session_id: sessionId, cwd, prompt: `${word} retrieval target` });
  const metricsBefore = metricLines().length;
  const plainRows = rowsFor(sessionId);
  // A cleared conversation is sent everything again, so the two runs are comparable.
  const bogusStart = runHook(['session-start', '--agent', 'bogus'], { session_id: sessionId, cwd, source: 'clear' });
  const bogusPrompt = runHook(['prompt-submit', '--agent', 'bogus'], { session_id: sessionId, cwd, prompt: `${word} retrieval target` });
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
  // The new window's row replaced the first one (same prompt_idx), so one row fewer than were written.
  const bogusInjections = rows.injections.slice(plainRows.injections.length - 1);
  assert.equal(bogusInjections.length, 2, 'the bogus start and prompt each wrote a row');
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

// Transcript cursor: the daemon reads the parser (transcript_agent) and the attribution (agent) from session_context;
// the queued row names only the session.
async function summarize(sessionId, { transcriptPath, parser, attribution, output }) {
  const db = openDb();
  try {
    const callModel = modelAnswering(output);
    await runSummarizePending(db, seedSummarizeTask(db, { sessionId, transcriptPath, agent: attribution, parser }), { callModel });
    return callModel.prompts;
  } finally {
    db.close();
  }
}

test('the daemon stores the session\'s attribution as origin and never a value the CHECK would reject (#577)', async () => {
  const llm = (content) => JSON.stringify({ synthesized: [{ content, type: 'rule', scope: 'project', tags: ['test'] }] });
  const originOf = (content) => withDb((db) => {
    const row = db.prepare('SELECT origin_agent FROM memories WHERE content = ?').get(content);
    return row ? { ...row } : row;
  });

  // A bogus-agent stop: parser claude-code, attribution NULL. mutation: fall back to the parser -> 'claude-code', red
  const claudeTranscript = path.join(dataRoot, 'bogus-transcript.jsonl');
  writeFileSync(claudeTranscript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Always run the linter before committing. '.repeat(6) } })}\n`
    + `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Noted.' } })}\n`);
  await summarize('daemon-bogus', { transcriptPath: claudeTranscript, parser: 'claude-code', attribution: null, output: llm('Run the linter before every commit here.') });
  assert.deepEqual(originOf('Run the linter before every commit here.'), { origin_agent: null });

  // A pi stop: the pi parser reads the excerpt, the memory is stored with origin 'pi' (migration 024). A byte range
  // observes every appended line whatever branch it is on (spec R2.5), so only the injected custom_message stays out.
  const [prompt] = await summarize('daemon-pi', { transcriptPath: PI_FIXTURE, parser: 'pi', attribution: 'pi', output: llm('This repo tests with node --test.') });
  assert.deepEqual(originOf('This repo tests with node --test.'), { origin_agent: 'pi' });
  assert.match(prompt, /Use node --test from now on/);
  assert.equal(prompt.includes('INJECTED-PI'), false);

  await summarize('daemon-codex', { transcriptPath: path.join(ROOT, 'tests/fixtures/transcripts/codex-rollout.jsonl'), parser: 'codex', attribution: 'codex', output: llm('Codex session memory.') });
  assert.deepEqual(originOf('Codex session memory.'), { origin_agent: 'codex' });
  // mutation: drop storableAgent at the daemon write -> the CHECK rejects 'gemini', no row, red
  await summarize('daemon-gemini', { transcriptPath: claudeTranscript, parser: 'claude-code', attribution: 'gemini', output: llm('Release notes are drafted before the version bump.') });
  assert.deepEqual(originOf('Release notes are drafted before the version bump.'), { origin_agent: null });
});
