import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-diagnose-ahead-'));
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { aggregateRetrievalTiming } = await import('../../scripts/lib/admin/diagnose.mjs');

/**
 * Concurrency spec §17 (round nine, review). A prompt whose index listing ran while the embedding was in flight reports
 * only the scoring as retrieval_cosine_ms and ~0 as retrieval_db_ms. Over the diagnose window (days of lines from before
 * and after the change), one percentile over both would show the reads getting faster when they only moved; so the
 * db/cosine figures cover the other prompts, and the ahead ones are reported apart, with the listing time.
 */
test('db and cosine percentiles exclude prompts whose listing ran during the embedding; those are reported apart', () => {
  const now = Date.now();
  const line = (fields) => JSON.stringify({ ts: now, hook: 'prompt_submit', retrieval_embed_ms: 300, retrieval_pool: 100, ...fields });
  const lines = [
    // Fewer of the old kind, so a percentile over both would land on the ahead values.
    ...Array.from({ length: 3 }, () => line({ retrieval_db_ms: 30, retrieval_cosine_ms: 40 })),
    ...Array.from({ length: 7 }, () => line({ retrieval_db_ms: 0, retrieval_cosine_ms: 12, retrieval_list_ms: 20, retrieval_vector_ahead: true }))
  ];
  writeFileSync(path.join(process.env.CCMEM_DATA_ROOT, 'metrics.jsonl'), `${lines.join('\n')}\n`);
  const perf = aggregateRetrievalTiming(7);
  assert.deepEqual(perf.db, { p50: 30, p95: 30 }, 'db read over the prompts that listed after the embedding');
  assert.deepEqual(perf.cosine, { p50: 40, p95: 40 });
  assert.equal(perf.ahead.n, 7);
  assert.deepEqual(perf.ahead.list, { p50: 20, p95: 20 });
  assert.deepEqual(perf.ahead.db, { p50: 0, p95: 0 });
  assert.deepEqual(perf.ahead.cosine, { p50: 12, p95: 12 });
});
