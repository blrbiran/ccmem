import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { judgeSets, readJudgments } from '../../scripts/analysis/history-eval/judge.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-set-judge-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const work = ['c1', 'c2', 'c3'].map((caseId) => ({ caseId, prompt: 'question', rows: [1, 2].map((memoryId) => ({ memoryId, content: `fact ${memoryId}`, date: '2026-12-01', where: 'global' })) }));
// Echoes the ref each memory was shown under, so a label can only be right if refs map back through the shuffle.
const answer = (stdin, cost, edit = (items) => items) => {
  const refs = [...stdin.matchAll(/^\[(m\d+)\] \(.*?\) fact (\d+)$/gm)];
  const items = edit(refs.map(([, ref, id]) => ({ ref, label: id === '1' ? 'relevant' : 'irrelevant', duplicate_of: null, outdated: false })));
  return { status: 0, stderr: '', stdout: JSON.stringify({ type: 'result', is_error: false, total_cost_usd: cost, usage: {}, modelUsage: { fake: {} }, structured_output: { items } }) };
};
const base = { work, seeds: [1, 2], model: 'fake', concurrency: 1 };

test('labels map back through the shuffle, and a second run calls nothing', async () => {
  const file = path.join(dir, 'a.jsonl');
  const first = await judgeSets({ ...base, file, maxCostUsd: 10, call: async (i) => answer(i.stdin, 0.1) });
  assert.equal(first.judged, 6);
  for (const row of readJudgments(file)) assert.deepEqual([row.labels[1].label, row.labels[2].label], ['relevant', 'irrelevant']);
  const second = await judgeSets({ ...base, file, maxCostUsd: 10, call: async () => assert.fail('called') });
  assert.equal(second.cached, 6);
});

test('the cap holds across runs and counts failed calls', async () => {
  const file = path.join(dir, 'b.jsonl');
  const drop = async (i) => answer(i.stdin, 0.4, (items) => items.slice(1));
  const first = await judgeSets({ ...base, file, maxCostUsd: 1, call: drop });
  assert.deepEqual([first.calls, first.judged], [3, 0]);
  assert.match(first.stopped, /cap/);
  const again = await judgeSets({ ...base, file, maxCostUsd: 1, call: async () => assert.fail('called') });
  assert.match(again.stopped, /cap/);
});

test('an incomplete answer is retried once, then left unjudged', async () => {
  const stats = await judgeSets({ ...base, work: work.slice(0, 1), seeds: [1], file: path.join(dir, 'c.jsonl'), maxCostUsd: 10, call: async (i) => answer(i.stdin, 0.1, (items) => items.slice(1)) });
  assert.deepEqual([stats.calls, stats.failed, stats.judged], [2, 1, 0]);
});

test('a call without a cost stops the run', async () => {
  const stats = await judgeSets({ ...base, file: path.join(dir, 'd.jsonl'), maxCostUsd: 10, call: async (i) => answer(i.stdin, undefined) });
  assert.equal(stats.calls, 1);
  assert.match(stats.stopped, /no cost/);
});
