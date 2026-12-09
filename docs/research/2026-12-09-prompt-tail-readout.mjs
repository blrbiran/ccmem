#!/usr/bin/env node
/**
 * Concurrency spec §17 (round nine, Orca #644 R9-11): per bench root of a warm-hook bench out dir (2026-12-09-warm-hook-bench.mjs
 * --out), the prompt hook's ms_business, embedding, ahead reads, and the serial part ms_business - max(embed, ahead) --
 * the time the person waits beyond the one network wait -- plus retrieval_db_ms / retrieval_cosine_ms. p50 and p90.
 *
 *   node docs/research/2026-12-09-prompt-tail-readout.mjs <bench --out dir>
 */
import { readFileSync } from 'node:fs';
const dir = process.argv[2];
const q = (v, p) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10 : null; };
for (const name of ['service', 'base-service', 'inline', 'base-inline']) {
  let lines;
  try { lines = readFileSync(`${dir}/${name}/metrics.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.session_id !== 'bench-warmup' && l.hook === 'prompt_submit'); } catch { continue; }
  const emb = lines.filter((l) => Number.isFinite(l.retrieval_embed_ms) && l.retrieval_embed_ms > 0);
  const serial = emb.map((l) => l.ms_business - Math.max(l.retrieval_embed_ms, l.retrieval_ahead_ms ?? 0));
  const pick = (k, src = lines) => src.map((l) => l[k]);
  console.log(JSON.stringify({ name, n: lines.length, embedded: emb.length, served: lines.filter((l) => l.hook_path === 'service').length,
    ms_total: [q(pick('ms_total'), .5), q(pick('ms_total'), .9)], ms_business: [q(pick('ms_business'), .5), q(pick('ms_business'), .9)],
    embed: [q(pick('retrieval_embed_ms', emb), .5), q(pick('retrieval_embed_ms', emb), .9)], ahead: [q(pick('retrieval_ahead_ms', emb), .5), q(pick('retrieval_ahead_ms', emb), .9)],
    serial_after_max_embed_ahead: [q(serial, .5), q(serial, .9)],
    db: [q(pick('retrieval_db_ms', emb), .5), q(pick('retrieval_db_ms', emb), .9)], cosine: [q(pick('retrieval_cosine_ms', emb), .5), q(pick('retrieval_cosine_ms', emb), .9)] }));
}
