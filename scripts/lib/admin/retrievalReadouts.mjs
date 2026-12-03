/**
 * #583 / #584 readouts. Both are pure so the criterion can feed them rows instead of a store.
 *
 * #583: the fused score is `0.4*fts + 0.2*jaccard + 0.4*cosine`. On a real store the lexical term measured 0 in 899 of
 * 899 scored rows, and nothing said so — the configured 0.4 weight was decoration. `summarizeLexical` makes the
 * channel's actual contribution countable.
 *
 * #584: `gated` counts rows dropped from the *candidate set* (`cosine top 2×limit ∪ FTS/LIKE`), not from the store. A
 * reader who takes it for a store-wide ratio is off by an order of magnitude. `summarizeCandidates` keeps both
 * numbers side by side.
 */

function parseScores(text) {
  // Two callers: the TEXT column (raw string) and collectInjectionRows, which
  // returns the scores already parsed into an array. Both shapes must count.
  if (Array.isArray(text)) {
    return text.filter((item) => item && typeof item === 'object');
  }
  try {
    const value = JSON.parse(text ?? '[]');
    return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

export function summarizeLexical(rows) {
  let scored = 0;
  let withFts = 0;
  for (const row of rows) {
    const items = parseScores(row.scores);
    if (!items.length) continue;
    scored += items.length;
    withFts += items.filter((item) => Number(item.fts) > 0).length;
  }
  return { scored, with_fts: withFts };
}

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
}

export function summarizeCandidates(rows) {
  const counts = [];
  const pools = [];
  for (const row of rows) {
    // prompt-submit now records the authoritative candidate-set size (`scored.length` from
    // the retrieval result). It wins over `matched + gated`, which only equals the pool when the
    // relevance floor is not binding. Rows written before that field existed keep the fallback.
    const recorded = row.retrieval_candidates == null ? NaN : Number(row.retrieval_candidates);
    const matched = row.matched == null ? NaN : Number(row.matched);
    // prompt-submit writes `retrieval_gated` into the metric line; older callers
    // (the unit test, any hand-built row) used `gated`. Accept both, prefer the field
    // that is actually written.
    const gatedRaw = row.retrieval_gated ?? row.gated;
    const gated = gatedRaw == null ? NaN : Number(gatedRaw);
    const pool = row.retrieval_pool == null ? NaN : Number(row.retrieval_pool);
    const candidateSet = Number.isFinite(recorded) && recorded >= 0
      ? recorded
      : (Number.isFinite(matched) && Number.isFinite(gated) ? matched + gated : NaN);
    if (Number.isFinite(candidateSet)) counts.push(candidateSet);
    if (Number.isFinite(pool) && pool > 0) pools.push(pool);
  }
  const matchedGated = percentile(counts, 0.5);
  const pool = percentile(pools, 0.5);
  const ratio = matchedGated != null && pool ? matchedGated / pool : null;
  return {
    matched_gated_p50: matchedGated,
    pool_p50: pool,
    ratio_p50: ratio == null ? null : Math.round(ratio * 10000) / 10000
  };
}

/** One line a person can read: both numbers, the ratio, and what the denominator means (#584 acceptance 5). */
export function candidateLine(readout) {
  const { matched_gated_p50: candidates, pool_p50: pool, ratio_p50: ratio } = readout;
  if (candidates == null || pool == null) return 'candidates: no path-A prompts in the window';
  return `candidates: ${candidates} of ${pool} (${(ratio * 100).toFixed(1)}%) — denominator is the candidate set (cosine top 2×limit ∪ FTS/LIKE), not the store`;
}

/**
 * #583: the lexical channel's actual share, and a plain statement when it contributed nothing. Under fts.mode "and"
 * (the default) a row has an FTS signal only when it holds every query word, so a low or zero share is expected and
 * not a fault: the 2026-12-02 offline evaluation kept "and" (OR added noise and lost a third of AND's relevant rows).
 */
export function lexicalLine(readout, weight = 0.4, ftsMode = 'and') {
  const { scored, with_fts: withFts } = readout;
  if (!scored) return `lexical: no scored rows in the window (weight ${weight} cannot be measured)`;
  const share = withFts / scored;
  const verdict = ftsMode === 'and'
    ? '; expected under retrieval.fts.mode "and": a row gets an FTS signal only when it holds every query word, so this term rarely contributes (kept after the 2026-12-02 offline evaluation; nothing to fix)'
    : withFts === 0 ? '; the lexical term contributed nothing to any of them' : '';
  return `lexical: ${withFts}/${scored} scored rows had an FTS signal (${(share * 100).toFixed(1)}%); weight ${weight}${verdict}`;
}
/**
 * #583 shadow readout: what "or" (lexical_rescue off) would have changed, from the `shadow_or` field prompt-submit
 * writes on path-A prompts while the store runs "and". Pure, like the two above.
 */
export function summarizeShadowOr(rows) {
  const lines = rows.map((row) => row.shadow_or).filter((value) => value && typeof value === 'object');
  const ok = lines.filter((line) => line.error == null && Array.isArray(line.and_top) && Array.isArray(line.or_top));
  let adds = 0;
  let changed = 0;
  let entered = 0;
  let orEmptied = 0;
  let orFilled = 0;
  for (const line of ok) {
    if (Number(line.added) > 0) adds += 1;
    const andTop = new Set(line.and_top);
    const newcomers = line.or_top.filter((id) => !andTop.has(id)).length;
    if (newcomers > 0 || line.or_top.length !== line.and_top.length) changed += 1;
    entered += newcomers;
    if (line.and_top.length > 0 && line.or_top.length === 0) orEmptied += 1;
    if (line.and_top.length === 0 && line.or_top.length > 0) orFilled += 1;
  }
  const share = (n) => (ok.length ? Math.round((n / ok.length) * 10000) / 10000 : null);
  const dfMs = ok.map((line) => Number(line.df_ms)).filter(Number.isFinite);
  const totalMs = ok.map((line) => Number(line.ms)).filter(Number.isFinite);
  return {
    prompts: ok.length,
    errors: lines.length - ok.length,
    or_adds_candidates_share: share(adds),
    top_changed_share: share(changed),
    entered_per_prompt: ok.length ? Math.round((entered / ok.length) * 100) / 100 : null,
    or_emptied: orEmptied,
    or_filled: orFilled,
    df_ms_p50: percentile(dfMs, 0.5),
    df_ms_p95: percentile(dfMs, 0.95),
    ms_p50: percentile(totalMs, 0.5),
    ms_p95: percentile(totalMs, 0.95)
  };
}

export function shadowOrLine(readout) {
  if (!readout?.prompts) {
    return `shadow OR: no shadow lines in the window${readout?.errors ? ` (${readout.errors} failed)` : ''} (retrieval.fts.shadow_or, path-A prompts in "and" mode)`;
  }
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  return `shadow OR (lexical_rescue off) over ${readout.prompts} prompts: adds candidates ${pct(readout.or_adds_candidates_share)}, `
    + `changes the top-k ${pct(readout.top_changed_share)} (${readout.entered_per_prompt} new ids/prompt; emptied ${readout.or_emptied}, filled ${readout.or_filled}); `
    + `df scan p50 ${readout.df_ms_p50}ms p95 ${readout.df_ms_p95}ms, whole shadow p50 ${readout.ms_p50}ms p95 ${readout.ms_p95}ms`
    + (readout.errors ? `; ${readout.errors} failed` : '');
}
