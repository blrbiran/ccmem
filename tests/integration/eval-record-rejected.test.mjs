import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// eval.record_rejected keeps what the extraction refused so the refusal can be judged later. It is a measurement aid:
// off it must leave no trace, and on it must not change what is stored or audited, even when its file cannot be written.
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-record-rejected-'));
process.env.CCMEM_TEST_MODE = '1';
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(base, { recursive: true, force: true }));
const { openDb } = await import('../../scripts/lib/db.mjs');
const { modelAnswering, seedSummarizeTask } = await import('../helpers/summarize-task.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');

const LONG = `Deploys go through the canary ring first, and the canary must stay healthy for ${'one full hour '.repeat(6)}before promotion.`;
const item = (content) => ({ content, type: 'rule', scope: 'project', tags: [], learned: 'x' });

async function extract(name, evalConfig, prepare = () => {}) {
  const root = path.join(base, name);
  mkdirSync(root);
  process.env.CCMEM_DATA_ROOT = root;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false }, ...(evalConfig ? { eval: evalConfig } : {}), summarize: { min_transcript_after_clean: 1, content_refiner: { enabled: false } } }));
  prepare(root);
  const db = openDb();
  const transcriptPath = path.join(root, 't.jsonl');
  writeFileSync(transcriptPath, ['user', 'assistant'].map((role) => `${JSON.stringify({ type: role, message: { role, content: 'Deploys go through the canary ring first and stay there for one full hour before promotion.' } })}\n`).join(''));
  await runSummarizePending(db, seedSummarizeTask(db, { sessionId: name, transcriptPath }), { callModel: modelAnswering({ synthesized: [item(LONG), item(LONG), item('ok')] }) });
  const state = {
    rows: db.prepare('SELECT content FROM memories ORDER BY id').all().map((row) => row.content),
    audits: db.prepare("SELECT action, details FROM audit_log WHERE action IN ('summarize_skip_duplicate', 'quality_gate_reject') ORDER BY id").all().map((row) => ({ ...row }))
  };
  db.close();
  return { state, file: path.join(root, 'eval-rejected.jsonl') };
}

test('off by default: no file; on: full text and reason, with the same rows and audits', async () => {
  const off = await extract('off');
  assert.equal(existsSync(off.file), false);
  assert.deepEqual(off.state.audits.map((row) => row.action).sort(), ['quality_gate_reject', 'summarize_skip_duplicate'], 'the fixture must exercise both refusals');
  const on = await extract('on', { record_rejected: true });
  assert.deepEqual(on.state, off.state);
  const lines = readFileSync(on.file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.reason.split(':')[0]).sort(), ['duplicate', 'quality']);
  assert.equal(lines.find((line) => line.reason === 'duplicate').content, LONG);
  assert.equal(statSync(on.file).mode & 0o777, 0o600);
});

test('a file that cannot be written costs nothing but a warning', async () => {
  const off = await extract('blocked-off');
  const blocked = await extract('blocked', { record_rejected: true }, (root) => mkdirSync(path.join(root, 'eval-rejected.jsonl')));
  assert.deepEqual(blocked.state, off.state);
});
