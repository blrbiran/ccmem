// Read-only: is the lexical/stable work (retrieval_ahead_ms) hidden under the embedding wait?
// Since concurrency spec §17 (round nine, R9-11) retrieval_ahead_ms also holds the resident index's refresh + listing
// (retrieval_vector_ahead: true; its share is retrieval_list_ms) and the stale-vector count, so lines from before and
// after that change are not comparable on this field.
import { readFileSync } from 'node:fs';
const [file, since] = process.argv.slice(2);
const R = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.hook === 'prompt_submit' && r.ts >= Number(since));
const withAhead = R.filter((r) => typeof r.retrieval_ahead_ms === 'number');
const noEmbed = R.filter((r) => !(r.retrieval_embed_ms > 0));
const exceeds = withAhead.filter((r) => r.retrieval_ahead_ms > r.retrieval_embed_ms);
const excess = exceeds.map((r) => r.retrieval_ahead_ms - r.retrieval_embed_ms).sort((a, b) => a - b);
const byPath = {}; for (const r of R) { const k = `${r.hook_path}/${typeof r.retrieval_ahead_ms === 'number' ? 'ahead' : 'noahead'}`; byPath[k] = (byPath[k] ?? 0) + 1; }
console.log(JSON.stringify({ prompts: R.length, byPath, withAhead: withAhead.length, noEmbedding: noEmbed.length, aheadExceedsEmbed: exceeds.length, excessMs: excess, aheadP50: withAhead.map((r) => r.retrieval_ahead_ms).sort((a, b) => a - b)[Math.floor(withAhead.length / 2)] }));
