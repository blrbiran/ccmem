import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Codex and oh-my-pi call the same hook entry as Claude Code, each passing
// `--agent <id>`. These tests spawn the real scripts/hook.mjs and pin that the
// agent id reaches session_context and the stop task, and never the text.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-hook-agent-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(ROOT, 'scripts/hook.mjs');
const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot };
delete env.CCMEM_INTERNAL;

function runHook(args, input) {
  return spawnSync(NODE, [HOOK, ...args], { cwd: ROOT, env, encoding: 'utf8', input: JSON.stringify(input) });
}

function withDb(fn) {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function seedGlobalRule() {
  withDb((db) => {
    db.exec('DELETE FROM memories');
    db.exec('DELETE FROM injection_cache');
    const now = Date.now();
    db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES ('global', NULL, 'rule', 'agent-arg seed rule', 'auto_inferred', 0.5, 1,
               'active', 'active', ?, ?, ?)`
    ).run(now, now, now);
    rebuildInjectionCache(db, null);
  });
}

function additionalContextOf(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

function newCwd() {
  return mkdtempSync(path.join(tmpdir(), 'ccmem-hook-agent-cwd-'));
}

for (const [args, agent] of [[['--agent', 'codex'], 'codex'], [['--agent', 'omp'], 'omp'], [['--agent', 'pi'], 'pi'], [[], 'claude-code'], [['--agent', 'bogus'], null]]) {
  test(`session-start ${args.join(' ') || 'without --agent'} sends the stable rules and records the agent as ${agent}`, () => {
    seedGlobalRule();
    const session = `start-${agent}`;
    const cwd = newCwd();
    const result = runHook(['session-start', ...args], { session_id: session, cwd });
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, 'SessionStart');
    assert.equal(additionalContextOf(result), '=== ccmem: stable context ===\n\n[GLOBAL]\n- (pinned) agent-arg seed rule');
    // #577: an unknown value warns and is not attributed.
    if (agent === null) assert.match(result.stderr, /unrecognised --agent 'bogus'; using Claude Code's output, not attributed/);
    const row = withDb((db) => db.prepare('SELECT agent, project_key FROM session_context WHERE session_id = ?').get(session));
    assert.equal(row.agent, agent);
    assert.ok(row.project_key.startsWith('path:'), 'a directory outside git has a path key');
    assert.deepEqual(readdirSync(cwd), [], 'nothing is written into the project');
  });
}

test('stop with --agent omp enqueues agent omp', () => {
  const transcript = path.join(dataRoot, 'omp-session.jsonl');
  writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hello"}]}}\n');
  withDb((db) => db.exec('DELETE FROM tasks'));
  const result = runHook(['stop', '--agent', 'omp'], { session_id: 'omp-stop-1', transcript_path: transcript, cwd: newCwd() });
  assert.equal(result.status, 0, result.stderr);
  withDb((db) => {
    const task = db.prepare("SELECT payload FROM tasks WHERE type = 'summarize_pending'").get();
    // Transcript cursor: the parser is recorded on session_context (transcript_agent); the row names the session.
    assert.deepEqual(JSON.parse(task.payload), { session_id: 'omp-stop-1' });
    const ctx = db.prepare('SELECT agent, transcript_agent FROM session_context WHERE session_id = ?').get('omp-stop-1');
    assert.equal(ctx.agent, 'omp');
    assert.equal(ctx.transcript_agent, 'omp');
  });
});

test('stop without --agent records claude-code', () => {
  const transcript = path.join(dataRoot, 'cc-session.jsonl');
  writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hello"}]}}\n');
  withDb((db) => db.exec('DELETE FROM tasks'));
  const result = runHook(['stop'], { session_id: 'cc-stop-1', transcript_path: transcript, cwd: newCwd() });
  assert.equal(result.status, 0, result.stderr);
  withDb((db) => {
    assert.deepEqual(JSON.parse(db.prepare("SELECT payload FROM tasks WHERE type = 'summarize_pending'").get().payload), { session_id: 'cc-stop-1' });
    const ctx = db.prepare('SELECT agent, transcript_agent FROM session_context WHERE session_id = ?').get('cc-stop-1');
    assert.equal(ctx.agent, 'claude-code');
    assert.equal(ctx.transcript_agent, 'claude-code');
  });
});

test('prompt-submit --agent codex records the agent on session_context', () => {
  const result = runHook(['prompt-submit', '--agent', 'codex'], { session_id: 'codex-prompt-1', cwd: newCwd(), prompt: 'hello there' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(withDb((db) => db.prepare('SELECT agent FROM session_context WHERE session_id = ?').get('codex-prompt-1').agent), 'codex');
});

