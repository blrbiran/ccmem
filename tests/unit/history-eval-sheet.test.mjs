import test from 'node:test';
import assert from 'node:assert/strict';

import { samplePairs, sheetHtml } from '../../scripts/analysis/history-eval/sheet.mjs';

const work = Array.from({ length: 5 }, (_, i) => ({ caseId: `c${i}`, prompt: `p${i}`, rows: [1, 2, 3].map((memoryId) => ({ memoryId, content: '</script><img src=x onerror=alert(1)>', date: '2026-12-01', where: 'global' })) }));
test('one pair per prompt, the same sample every time, and stored text cannot become markup', () => {
  const pairs = samplePairs(work, { n: 3, seed: 7 });
  assert.equal(new Set(pairs.map((pair) => pair.caseId)).size, 3);
  assert.deepEqual(pairs, samplePairs([...work].reverse(), { n: 3, seed: 7 }));
  const html = sheetHtml(pairs);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.match(/<\/script>/g).length, 1);
});
