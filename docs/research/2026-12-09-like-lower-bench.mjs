#!/usr/bin/env node
/**
 * Spec 2026-12-09-trigram-fts-design.md §6 criterion 3 and §7: `likeSearch` on real prompts, on a COPY of a real store.
 * Opens the store read-only; never touches the person's store.
 *
 *   node docs/research/2026-12-09-like-lower-bench.mjs --store <copy of global.db> --cases <cases.jsonl>
 *        [--repo <ccmem checkout to import likeSearch from; default this one>]
 *        [--save-baseline <file> | --baseline <file>] [--reps 5]
 *
 * --save-baseline: write likeSearch's ids per case (at the caller's limit and with no limit), exit 0.
 * --baseline:      compare likeSearch with the saved ids; exit 1 on any difference.
 * neither:         compare likeSearch with the inline oracle (`LOWER(content) LIKE`, `id ASC` tie-break) and time both,
 *                  interleaved per prompt (median of --reps after one warm-up); exit 1 on any difference.
 */
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) => (word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]]] : pairs), []));
for (const need of ['store', 'cases']) if (!args[need]) throw new Error(`--${need} is required`);
const repo = path.resolve(args.repo ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const reps = Number(args.reps ?? 5);
const { likeSearch, ftsSearch, sanitizeFtsQuery, extractShortTokens } = await import(path.join(repo, 'scripts/lib/retrieval.mjs'));
const db = new DatabaseSync(args.store, { readOnly: true });
const cases = readFileSync(args.cases, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const uptime = () => execFileSync('uptime', { encoding: 'utf8' }).trim();

// Today's query before this work, with the explicit tie-break and literal `\` `%` `_` (concurrency spec §8.2): the oracle.
function oracle(prompt, projectKey, limit) {
  const tokens = extractShortTokens(prompt, 10);
  if (!tokens.length || limit <= 0) return [];
  return db.prepare(
    `SELECT id FROM memories
     WHERE (scope = 'global' OR project_key = ?) AND status = 'active' AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
       AND (${tokens.map(() => "LOWER(content) LIKE ? ESCAPE '\\'").join(' OR ')})
     ORDER BY pinned DESC, last_touched_at DESC, id ASC LIMIT ?`
  ).all(projectKey, ...tokens.map((token) => `%${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`), limit);
}
const ids = (rows) => rows.map((row) => row.id);
const median = (fn) => { fn(); const ts = []; for (let i = 0; i < reps; i += 1) { const t = performance.now(); fn(); ts.push(performance.now() - t); } ts.sort((a, b) => a - b); return ts[Math.floor(ts.length / 2)]; };
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return Number(s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2)); };

const started = uptime();
const current = cases.map((c) => {
  const prompt = String(c.prompt ?? '').slice(0, 2000);
  const limit = Math.max(18 - ftsSearch(db, sanitizeFtsQuery(prompt), c.projectKey, 18).length, 6);
  return { id: c.id, prompt, projectKey: c.projectKey, limit,
    atLimit: ids(likeSearch(db, prompt, c.projectKey, limit)), full: ids(likeSearch(db, prompt, c.projectKey, 1e9)) };
});

if (args['save-baseline']) {
  writeFileSync(args['save-baseline'], JSON.stringify(current.map(({ id, atLimit, full }) => ({ id, atLimit, full }))), { mode: 0o600 });
  console.log(JSON.stringify({ mode: 'save-baseline', cases: current.length, uptime: [started, uptime()] }));
  process.exit(0);
}

let reference;
if (args.baseline) {
  const saved = new Map(JSON.parse(readFileSync(args.baseline, 'utf8')).map((row) => [row.id, row]));
  reference = (row) => saved.get(row.id) ?? { atLimit: null, full: null };
} else {
  reference = (row) => ({ atLimit: ids(oracle(row.prompt, row.projectKey, row.limit)), full: ids(oracle(row.prompt, row.projectKey, 1e9)) });
}
const differing = current.filter((row) => {
  const ref = reference(row);
  return JSON.stringify(ref.atLimit) !== JSON.stringify(row.atLimit) || JSON.stringify(ref.full) !== JSON.stringify(row.full);
}).map((row) => row.id);

const report = { mode: args.baseline ? 'baseline' : 'oracle', cases: current.length, identical: current.length - differing.length, differing };
if (!args.baseline) {
  const tOld = [], tNew = [];
  for (const row of current) {
    tOld.push(median(() => oracle(row.prompt, row.projectKey, row.limit)));
    tNew.push(median(() => likeSearch(db, row.prompt, row.projectKey, row.limit)));
  }
  report.ms = { oracle: { p50: pct(tOld, 0.5), p90: pct(tOld, 0.9) }, likeSearch: { p50: pct(tNew, 0.5), p90: pct(tNew, 0.9) } };
}
report.uptime = [started, uptime()];
console.log(JSON.stringify(report, null, 1));
process.exit(differing.length ? 1 : 0);
