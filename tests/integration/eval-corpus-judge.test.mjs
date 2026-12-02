import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { judgeAll, readLabels, RUBRIC_SHA256 } from '../../scripts/analysis/eval-corpus/judge.mjs';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md §4 + Revision 1 (MUST 2, 8, 11; SUGGEST 13), criteria 6-8.
// The judge reads the owner's prompts and memories: it must run with hooks/plugins off, no session file, ccmem's own
// hook told it is internal, and a ccmem data root that is a throwaway (empty before, empty after). A fake `claude`
// stands in (the suite blocks the real one); it writes a hook-like file into CCMEM_DATA_ROOT unless --safe-mode is
// present, so dropping the flag or the env redirect is visible. The real-binary canary smoke is a separate, paid step.
const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-judge-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const log = path.join(dir, 'calls.jsonl');
const fake = path.join(dir, 'claude');
writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, internal: process.env.CCMEM_INTERNAL, root: process.env.CCMEM_DATA_ROOT, stdin: input }) + '\\n');
  if (!argv.includes('--safe-mode')) fs.writeFileSync(path.join(process.env.CCMEM_DATA_ROOT || '/nonexistent', 'hook-wrote'), 'x');
  const items = [...input.matchAll(/^\\[(m\\d+)\\] .*$/gm)].map((m) => ({ ref: m[1], label: m[0].includes('REL') ? 'relevant' : 'irrelevant', relation: m[0].includes('REL') ? 'direct' : null, reason: 'fake' }));
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: { items }, total_cost_usd: 0.01, modelUsage: { 'claude-sonnet-fake': {} } }));
});
`);
chmodSync(fake, 0o700);

const work = [
  { caseId: 'c1', prompt: 'how do I tag a release', rows: [{ memoryId: 11, type: 'fact', scope: 'project', content: 'REL release tagging needs green main' }, { memoryId: 12, type: 'fact', scope: 'project', content: 'gardening soil' }] },
  { caseId: 'c2', prompt: 'weather tomorrow', rows: [{ memoryId: 21, type: 'fact', scope: 'global', content: 'unrelated note' }] }
];
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

test('every row is judged under both seeds by an isolated, hook-free judge whose data root stays empty', async () => {
  const labelsFile = path.join(dir, 'labels.jsonl');
  const stats = await judgeAll({ work, seeds: [1, 2], labelsFile, maxCalls: 10, command: fake, concurrency: 1 });
  assert.equal(stats.calls, 4, 'two cases x two seeds');
  assert.deepEqual(stats.dataRootWrites, [], 'nothing was written into the judge\'s CCMEM_DATA_ROOT');
  assert.equal(stats.costUsd, 0.04, 'the cost is the sum of the tool-reported total_cost_usd');
  assert.deepEqual(stats.models, ['claude-sonnet-fake']);
  for (const call of calls()) {
    for (const flag of ['--safe-mode', '--no-session-persistence', '--json-schema']) assert.ok(call.argv.includes(flag), `${flag} missing`);
    assert.equal(call.argv[call.argv.indexOf('--tools') + 1], '', 'no tools');
    assert.equal(call.internal, '1', 'ccmem hooks exit on CCMEM_INTERNAL=1');
    assert.match(path.basename(String(call.root)), /^ccmem-judge-root-/, 'the judge\'s own throwaway data root, not one inherited from the caller');
    assert.doesNotMatch(call.stdin, /\b(11|12|21)\b/, 'the judge never sees memory ids');
  }
  const labels = readLabels(labelsFile);
  assert.equal(labels.length, 6);
  assert.ok(labels.every((row) => row.labeler === 'model' && row.model === 'claude-sonnet-fake' && row.rubricSha256 === RUBRIC_SHA256));
  assert.equal(labels.find((row) => row.memoryId === 11).label, 'relevant');
  assert.equal(statSync(labelsFile).mode & 0o777, 0o600);
  // The cache: a second run with the same rows, rubric and seeds makes no call at all.
  const again = await judgeAll({ work, seeds: [1, 2], labelsFile, maxCalls: 10, command: fake });
  assert.equal(again.needed, 0);
  assert.equal(calls().length, 4);
});

test('more calls than --max-calls is refused before any call', async () => {
  const before = calls().length;
  await assert.rejects(judgeAll({ work, seeds: [1, 2], labelsFile: path.join(dir, 'other.jsonl'), maxCalls: 3, command: fake }), /E_EVAL_MAX_CALLS: 4 judge calls needed/);
  assert.equal(calls().length, before);
});

test('the run stops once the summed cost passes the cap, leaving the rest unjudged', async () => {
  const labelsFile = path.join(dir, 'capped.jsonl');
  const stats = await judgeAll({ work, seeds: [1, 2], labelsFile, maxCalls: 10, maxCostUsd: 0.015, command: fake, concurrency: 1 });
  assert.equal(stats.calls, 2);
  assert.match(stats.stopped, /exceeded 0.015/);
});
