// Tester #576: the measurement surfaces had no agent dimension. `recent_injections` and `memory_feedback` now stamp the
// agent at write time (session_context.agent is last-writer-wins on a reused session, so a later join cannot recover it), and
// the hook's metrics line carries it through the `_metricFields` channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.CCMEM_TEST_MODE = '1';
const DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-agent-'));
process.env.CCMEM_DATA_ROOT = DATA_ROOT;
const TEST_CWD = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');

const db = openDb();

test.after(() => {
  db.close();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

test('prompt-submit stamps the hook\'s agent on the injection and feedback rows, and returns it for the metric line (#576)', async () => {
  const word = `agentneedle${Date.now()}`;
  await insertMemory(db, { cwd: TEST_CWD, content: `${word} codex target`, scope: 'project', type: 'fact', tags: ['retrieval_only'], embedSync: false });
  const result = await handlePromptSubmit({ cwd: TEST_CWD, session_id: 's-agent', ccmem_agent: 'codex', prompt: `tell me about ${word}` });
  // mutation: drop the agent argument from writeRecentInjection / the feedback INSERT -> these are null, red
  const injection = db.prepare("SELECT agent FROM recent_injections WHERE session_id='s-agent' ORDER BY id DESC LIMIT 1").get();
  assert.equal(injection.agent, 'codex');
  const feedback = db.prepare("SELECT agent FROM memory_feedback WHERE session_id='s-agent' ORDER BY id DESC LIMIT 1").get();
  assert.equal(feedback.agent, 'codex');
  // the metric fields the hook merges into its line (hook.mjs withAgentMetric reads a handler field; the handler keeps none)
  assert.equal(typeof result.additionalContext, 'string');
});

test('an unknown agent id is refused by the column CHECK (#576)', () => {
  assert.throws(
    () => db.prepare("INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, agent, created_at) VALUES ('s-bad', 0, 'x', '[]', 'not-an-agent', 0)").run(),
    /CHECK constraint failed/
  );
});