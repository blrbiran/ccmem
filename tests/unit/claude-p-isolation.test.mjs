import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Every built-in `claude -p` argv runs in an isolated environment.
 *
 * WHY (Rule 9): a background call used to inherit the human's whole interactive Claude Code setup -- MCP tool
 * definitions, the skill list, plugin hooks, CLAUDE.md, Claude Code's own system prompt. Measured 2026-12-18 with the
 * same one-line prompt and haiku: 361,219 cache-creation tokens / $0.361 with the old argv, 600 tokens / $0.0001 with
 * the isolated one; on days the default model was Opus a summarize_pending call cost $2-3 for ~1k tokens of transcript
 * (daemon-cost.jsonl). `--safe-mode` keeps auth, the settings `env` block (provider routing) and the default model --
 * probed the same day -- so the model is never pinned: it is whatever the human's current provider serves.
 *
 * The isolation rides on the production argv only: a caller that spells out argv (opts.args, or the
 * CCMEM_CLAUDE_P_ARGS_JSON override every integration test uses to substitute a fake binary) owns it completely.
 */

const { resolveCommand, ISOLATION_ARGS } = await import('../../scripts/daemon/backends/claude.mjs');

function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const CLEAN_ENV = { CCMEM_CLAUDE_P_ARGS_JSON: null, CCMEM_CLAUDE_P_COMMAND: null };

function valueAfter(args, flag) {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

for (const taskType of ['summarize_pending', 'contradiction_audit', 'weekly_synthesis', undefined]) {
  test(`built-in argv is isolated (${taskType ?? 'no task type'})`, () => {
    const { args } = withEnv(CLEAN_ENV, () => resolveCommand({ taskType }));
    for (const flag of ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) {
      assert.ok(args.includes(flag), `${flag} missing from ${JSON.stringify(args)}`);
    }
    assert.equal(valueAfter(args, '--tools'), '', '--tools must be followed by an empty string (no tools at all)');
    const system = valueAfter(args, '--system-prompt');
    assert.ok(typeof system === 'string' && system.length > 0, 'Claude Code\'s own system prompt must be replaced');
  });
}

test('the model is inherited unless one is configured', () => {
  const inherited = withEnv(CLEAN_ENV, () => resolveCommand({ taskType: 'summarize_pending' })).args;
  assert.equal(inherited.includes('--model'), false, 'no --model: the human\'s current provider decides');
  const configured = withEnv(CLEAN_ENV, () => resolveCommand({ taskType: 'summarize_pending', model: 'some-model' })).args;
  assert.equal(valueAfter(configured, '--model'), 'some-model');
});

test('ISOLATION_ARGS is the one list every caller shares', () => {
  const { args } = withEnv(CLEAN_ENV, () => resolveCommand({}));
  for (const arg of ISOLATION_ARGS) assert.ok(args.includes(arg), `${JSON.stringify(arg)} missing`);
});

test('caller-supplied argv is never rewritten', () => {
  const supplied = ['-p', '--output-format', 'text'];
  const { args } = withEnv(CLEAN_ENV, () => resolveCommand({ taskType: 'summarize_pending', args: supplied }));
  assert.deepEqual(args, supplied);
});

test('CCMEM_CLAUDE_P_ARGS_JSON suppresses isolation (fake-binary override)', () => {
  const { args } = withEnv({ ...CLEAN_ENV, CCMEM_CLAUDE_P_ARGS_JSON: JSON.stringify(['/fake/script.mjs']) },
    () => resolveCommand({ taskType: 'summarize_pending' }));
  assert.deepEqual(args, ['/fake/script.mjs']);
});

test('isolation survives the structured-output rewrite', () => {
  const { args } = withEnv(CLEAN_ENV, () => resolveCommand({ taskType: 'summarize_pending', jsonSchema: { type: 'object', properties: {} } }));
  assert.ok(args.includes('--safe-mode'));
  assert.equal(valueAfter(args, '--tools'), '');
  assert.ok(args.includes('--json-schema'), 'structured output must still be requested');
  assert.equal(valueAfter(args, '--output-format'), 'json');
});
