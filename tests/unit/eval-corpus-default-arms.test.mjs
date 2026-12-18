import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readCandidates, readOrcaGoals } from '../../scripts/analysis/eval-corpus/cases.mjs';
import { decide } from '../../scripts/analysis/eval-corpus/decide.mjs';
import { orcaSelect } from '../../scripts/analysis/eval-corpus/replay.mjs';

// 2026-12-18 default-switch eval (#696/#700): the orca-run group is built from confirmed Orca goals, replayed with a
// mirror of Orca's own bundle selection, and its goals count as real cases. A fake ~/.orca, never the real one.
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-default-arms-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('Orca goals carry the targetRepo of their own run, and a cloned repo under the run is not read', () => {
  const orca = path.join(root, 'orca');
  const run = path.join(orca, 'control', 'panel.runs', 'run-0a1b2c3d');
  mkdirSync(path.join(run, 'run'), { recursive: true });
  mkdirSync(path.join(run, 'repo'), { recursive: true });
  writeFileSync(path.join(run, 'run', 'loop-contract.json'), JSON.stringify({ objective: { taskId: 'T1', goal: 'Add a count command to the CLI.' } }));
  writeFileSync(path.join(run, 'envelope.json'), JSON.stringify({ start: { targetRepo: '/work/notes' } }));
  // A target repository's own JSON is user code, not an Orca record.
  writeFileSync(path.join(run, 'repo', 'package.json'), JSON.stringify({ objective: { goal: 'not an orca goal' } }));
  const other = path.join(orca, 'control', 'panel.runs', 'run-ffff0000', 'run');
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, 'loop-contract.json'), JSON.stringify({ objective: { goal: 'Add a count command to the CLI.' }, targetRepo: '/work/other' }));

  const goals = readOrcaGoals(orca);
  assert.deepEqual(goals.map((g) => [g.prompt, g.cwd]).sort(), [
    ['Add a count command to the CLI.', '/work/notes'],
    ['Add a count command to the CLI.', '/work/other']
  ]);
  assert.ok(goals.every((g) => g.origin === 'orca-goal' && /^o-[0-9a-f]{12}$/.test(g.id)));
});

test('a transcript removed between listing and reading is skipped, not fatal', () => {
  const projects = path.join(root, 'projects');
  mkdirSync(path.join(projects, '-p'), { recursive: true });
  symlinkSync(path.join(root, 'missing.jsonl'), path.join(projects, '-p', 'gone.jsonl'));
  const { candidates, skipped } = readCandidates(projects);
  assert.deepEqual(candidates, []);
  assert.equal(skipped.vanished, 1);
});

const row = (id, { pinned = 0, trust = 0.5, updated = 1, type = 'fact', content = `memory ${id}`, tags = null } = {}) => ({
  id, pinned, trust_score: trust, updated_at: updated, type, content, tags
});

test('the Orca default arm ranks pinned, trust, recency, id and fills the token budget like Orca does', () => {
  const rows = [row(1), row(2, { trust: 0.9 }), row(3, { pinned: 1, trust: 0.1 }), row(4, { trust: 0.9, updated: 5 }),
    row(5, { tags: '["retrieval_only"]', pinned: 1 }), row(6, { tags: '["retrieval_only","orca-correction"]', trust: 0.2 })];
  assert.deepEqual(orcaSelect(rows, false), [3, 4, 2, 1, 6], 'retrieval_only stays out unless it is an orca-correction');
  assert.deepEqual(orcaSelect(rows, true), [1, 2, 3, 4, 6], 'the ranked arm keeps ccmem order');
  // ~1200 tokens: one 4000-char ASCII row is ~1000 tokens; the second does not fit and is skipped, a small one still does.
  const big = 'x'.repeat(4000);
  assert.deepEqual(orcaSelect([row(1, { content: big }), row(2, { content: big }), row(3)], true), [1, 3]);
});

test('confirmed Orca goals are real cases in the verdict and get their own class', () => {
  const cases = [];
  const replay = [];
  for (let i = 0; i < 3; i += 1) {
    cases.push({ id: `o${i}`, origin: 'orca-goal', script: 'latin', prompt: 'p' });
    replay.push({ id: `o${i}`, A: [1], B: [], excluded: [], onlyA: [1], onlyB: [] });
  }
  const labelRows = cases.flatMap((c) => [1, 2].map((seed) => ({ caseId: c.id, memoryId: 1, seed, rubricSha256: 'r', label: 'irrelevant' })));
  const report = decide({ replay, cases, labelRows, seeds: [1, 2], rubricSha256: 'r' });
  assert.equal(report.byClass.real.cases, 3);
  assert.equal(report.byClass['orca-goal'].cases, 3);
  assert.equal(report.numbers.meanNoiseReal, -1, 'B drops one irrelevant row per case');
  assert.deepEqual(report.numbers.noiseCi95Real, [-1, -1]);
  assert.equal(report.byClass.real.meanSizeA, 1);
  assert.equal(report.byClass.real.meanSizeB, 0);
});
