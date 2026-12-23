import test from 'node:test';
import assert from 'node:assert/strict';

import { costByTask, useByAge } from '../../scripts/analysis/history-eval/field.mjs';

const DAY = 86_400_000;
test('a memory judged in the session that produced it is not evidence of reuse', () => {
  const memories = new Map([[1, { source: 'auto_inferred', session_id: 'a', created_at: 0 }], [2, { source: 'auto_inferred', session_id: 'z', created_at: 0 }]]);
  const report = useByAge([{ session: 'a', ts: 2 * DAY, judged: [1, 2], used: [] }, { session: 'a', ts: 2 * DAY, judged: [], used: [1] }], memories);
  assert.equal(report.pairs, 1);
  assert.deepEqual([report.rawByAge[1].pairs, report.rawByAge[1].usedShare], [1, 0]);
});

test('calls without a reported cost are counted, not priced at zero in silence', () => {
  assert.deepEqual(costByTask([{ task_type: 't', total_cost_usd: 1.5, timed_out: false }, { task_type: 't', total_cost_usd: null, timed_out: true }]), { t: { calls: 2, costUsd: 1.5, unpriced: 1, timedOut: 1 } });
});
