import { createHash } from 'node:crypto';
import { hasMaintainedTrigramFts, hasUsableFts } from './db.mjs';
import { blobToVec, cosineSimilarity, vecToBlob } from './embedding/cosine.mjs';
import { getProvider, getProviderWithCircuit, recordEmbedFailure, recordEmbedSuccess } from './embedding/provider.mjs';
import { currentEmbeddingSig } from './embedding/signature.mjs';
import { currentVisibleMemoryWhere } from './injectable.mjs';

export const QUERY_TEXT_MAX_CHARS = 2000;

/**
 * #699: the text a prompt is retrieved by, at most QUERY_TEXT_MAX_CHARS. A longer prompt keeps its head and its tail
 * (a pasted log usually sits between the opening request and the closing ask), joined by one newline, never split
 * inside a surrogate pair. A prompt within the budget is returned unchanged.
 */
export function retrievalQueryText(prompt) {
  const text = String(prompt ?? '');
  if (text.length <= QUERY_TEXT_MAX_CHARS) return text;
  const half = (QUERY_TEXT_MAX_CHARS - 1) / 2;
  let headEnd = Math.ceil(half);
  let tailStart = text.length - Math.floor(half);
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1])) headEnd -= 1;
  if (/[\uDC00-\uDFFF]/.test(text[tailStart])) tailStart += 1;
  return `${text.slice(0, headEnd)}\n${text.slice(tailStart)}`;
}

/**
 * Issue 414: a prompt is not an FTS5 query. These tokens are what the lexical paths search for; the
 * MATCH form below wraps each in a quoted literal, so characters with FTS meaning (`-`, `+`, `^`, `:`,
 * parentheses, `*`) become literal text instead of syntax. Only `"` can break that form, so it is
 * removed; pure punctuation is not a word and is dropped; inner punctuation stays, so `C++`, `a:b` and
 * `-bar` still name what the prompt named.
 */
export function ftsTokens(prompt) {
  return String(prompt ?? '')
    .toLowerCase()
    .replace(/"/g, ' ')
    .split(/\s+/)
    .map((token) => token.replace(/^[,;.!?()[\]{}]+|[,;.!?()[\]{}]+$/g, ''))
    .filter((token) => token.length >= 2 && /[\p{L}\p{N}]/u.test(token))
    .slice(0, 20);
}

export function sanitizeFtsQuery(prompt) {
  return ftsTokens(prompt).map((token) => `"${token}"`).join(' ');
}

/**
 * FTS OR switch (docs/superpowers/specs/2026-11-25-fts-or-relevance-gate-design.md). Function words carry no
 * topic, so in "or" mode they are never searched and never count as lexical evidence. Only words of 2+
 * characters reach this list (tokenize drops shorter ones and splits on apostrophes).
 */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'so', 'if', 'then', 'than', 'else', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'am', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as', 'into', 'onto',
  'about', 'over', 'under', 'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here', 'what',
  'which', 'who', 'whom', 'whose', 'how', 'why', 'when', 'where', 'do', 'does', 'did', 'done', 'doing', 'can',
  'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'have', 'has', 'had', 'not', 'no', 'yes',
  'me', 'my', 'mine', 'you', 'your', 'yours', 'he', 'him', 'his', 'she', 'her', 'we', 'us', 'our', 'they', 'them',
  'their', 'just', 'also', 'too', 'very', 'please', 'let', 'lets', 'now', 'all', 'any', 'some', 'more',
  'most', 'again', 'up', 'out', 'off', 'only', 'other', 'such', 'same', 'own', 'each', 'both', 'few', 'don', 'doesn', 'isn', 'ok', 'okay',
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '这个', '那个', '这些',
  '那些', '一个', '什么', '怎么', '怎么样', '为什么', '吗', '呢', '吧', '啊', '和', '与', '或', '或者', '也', '都',
  '就', '还', '要', '会', '能', '可以', '把', '被', '给', '对', '从', '到', '让', '请', '一下', '现在', '然后',
  '如果', '因为', '所以', '但是', '没有', '不是', '有', '一些', '已经', '还是', '就是', '这样', '那样'
]);

// Gate bar for long prompts: a row must hold this share of the discriminative words when there are more than 6.
const LONG_PROMPT_TERMS = 6;
const LONG_PROMPT_TERM_SHARE = 0.3;

function ftsModeOr(config) {
  return config?.retrieval?.fts?.mode === 'or';
}

/**
 * #583: whether "or" mode may keep a row below the cosine floor for its prompt words (the lexical rescue). Calibration
 * put the off-topic leak in the rescue, not in OR scoring, so it can be switched off on its own; default true keeps the
 * OR behaviour the switch shipped with. The embedding-free path has no cosine and keeps its lexical gate either way.
 */
function lexicalRescue(config) {
  return config?.retrieval?.gate?.lexical_rescue !== false;
}

function lexicalTermHits(content, tokens) {
  const text = String(content ?? '').toLowerCase();
  return tokens.reduce((sum, token) => sum + (text.includes(token) ? 1 : 0), 0);
}

/**
 * The "or" mode's lexical evidence. Tokens come from `tokenize` (the Jaccard tokens; CJK goes through
 * Intl.Segmenter), minus stop words, minus any word held by more than `retrieval.fts.max_df_ratio` of the
 * memories this prompt can retrieve. Document frequency is counted by substring in one scan of that population —
 * the same test `lexicalTermHits` applies and the trigram index matches; `fts5vocab` over a trigram table lists
 * trigrams, not words, so it cannot answer this. The MATCH query keeps only words of 3+ characters, because the
 * trigram tokenizer matches nothing shorter.
 */
function discriminativeTerms(db, promptText, projectKey, config, disableScopeIsolation = false) {
  const candidates = tokenize(promptText).filter((token) => !STOP_WORDS.has(token)).slice(0, 20);
  let tokens = candidates;
  const maxDf = Number(config?.retrieval?.fts?.max_df_ratio ?? 0.2);
  if (candidates.length && Number.isFinite(maxDf)) {
    const scopeClause = disableScopeIsolation ? '' : "AND (scope = 'global' OR project_key = ?)";
    const scopeParams = disableScopeIsolation ? [] : [projectKey];
    const counts = candidates.map((_, index) => `SUM(instr(lower(content), ?) > 0) AS d${index}`).join(', ');
    const row = db.prepare(
      `SELECT COUNT(*) AS n, ${counts}
       FROM memories
       WHERE status = 'active'
         AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
         ${scopeClause}`
    ).get(...candidates, ...scopeParams);
    const n = Number(row?.n ?? 0);
    if (n > 0) {
      tokens = candidates.filter((_, index) => (Number(row[`d${index}`] ?? 0) / n) <= maxDf);
    }
  }
  const minFtsTerms = Number(config?.retrieval?.gate?.min_fts_terms ?? 2);
  const minTerms = tokens.length > LONG_PROMPT_TERMS
    ? Math.max(minFtsTerms, Math.ceil(LONG_PROMPT_TERM_SHARE * tokens.length))
    : minFtsTerms;
  return {
    tokens,
    query: tokens.filter((token) => [...token].length >= 3).map((token) => `"${token.replace(/"/g, '')}"`).join(' OR '),
    minTerms
  };
}

const CJK_RANGE = /[㐀-鿿]/u;
let cachedSegmenter = undefined;

function getSegmenter() {
  if (cachedSegmenter !== undefined) {
    return cachedSegmenter;
  }

  try {
    cachedSegmenter = new Intl.Segmenter('zh-Hans', { granularity: 'word' });
  } catch {
    cachedSegmenter = null;
  }

  return cachedSegmenter;
}

export function tokenize(text) {
  const raw = String(text ?? '').toLowerCase().trim();
  if (!raw) {
    return [];
  }

  const segments = raw.split(/[\s,。、!?;:!?,;：；"'“”‘’【】（）()\[\]{}]+/u);
  const tokens = [];

  for (const seg of segments) {
    if (!seg || seg.length < 2) {
      continue;
    }

    if (CJK_RANGE.test(seg)) {
      const segmenter = getSegmenter();
      if (segmenter) {
        let emitted = 0;
        for (const { segment, isWordLike } of segmenter.segment(seg)) {
          if (isWordLike && segment.length >= 2) {
            tokens.push(segment);
            emitted += 1;
          }
        }
        if (emitted > 0) {
          continue;
        }
      }
    }

    tokens.push(seg);
  }

  return [...new Set(tokens)].slice(0, 200);
}

export function extractShortTokens(text, maxTerms = 5) {
  return tokenize(text).slice(0, Math.max(1, Number(maxTerms ?? 5)));
}

function jaccardSimilarity(a, b) {
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size === 0 && setB.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection += 1;
    }
  }

  return intersection / (setA.size + setB.size - intersection);
}

// Score only IDs that actually entered the FTS pool. A missing hit is not a
// BM25 rank of zero (which can yield full or even negative credit).
function ftsScoresById(rows) {
  const scores = new Map();
  let min = Infinity;
  let max = -Infinity;
  for (const { id, rank } of rows) {
    const value = Number(rank ?? 0);
    scores.set(id, value);
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  for (const [id, value] of scores) {
    scores.set(id, max === min ? 1 : (max - value) / (max - min));
  }
  return scores;
}

function scoreCandidates(rows, ftsRows, promptTokens, weights, cosineScores) {
  const scores = ftsScoresById(ftsRows);
  return rows.map(row => {
    const ftsScore = scores.get(row.id) ?? 0;
    const jaccardScore = jaccardSimilarity(promptTokens, new Set(tokenize(row.content)));
    const lexicalScore = (weights.fts * ftsScore) + (weights.jaccard * jaccardScore);
    if (cosineScores === undefined) return { ...row, fused: lexicalScore, ftsScore, jaccardScore };
    const cosineScore = cosineScores.get(row.id) ?? 0;
    return { ...row, fused: lexicalScore + (weights.semantic * cosineScore), ftsScore, jaccardScore, cosineScore };
  });
}

/**
 * The candidates' rows, re-checked for eligibility at this read. Review of round nine (R9-11): and for scope -- the ids
 * come from reads made up to an embedding's latency earlier (the lexical candidates since warm-hook spec §11 A2, the
 * vector listing since R9-11), so a row re-keyed to another project in between must not be injected under this one.
 * `scopeSql`/`scopeParams` are retrieveMemories' vector scope clause and values (the clause every candidate read uses).
 */
function loadRowsByIds(db, ids, scopeSql = '', scopeParams = []) {
  if (!ids.length) {
    return [];
  }

  return db.prepare(
    `SELECT id, type, content, scope, pinned, trust_score, last_touched_at
     FROM memories
     WHERE id IN (${ids.map(() => '?').join(',')})
       AND status = 'active'
       AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
       ${scopeSql}`
  ).all(...ids, ...scopeParams);
}

export function ftsSearch(db, ftsQuery, projectKey, limit, disableScopeIsolation = false, exactIdentifier = null) {
  if (!ftsQuery) {
    return [];
  }

  const scopeClause = disableScopeIsolation ? '' : "AND (m.scope = 'global' OR m.project_key = ?)";
  const scopeParams = disableScopeIsolation ? [] : [projectKey];
  if (exactIdentifier !== null) {
    if (!/^[A-Z0-9_]+$/i.test(exactIdentifier)) return [];
    const exact = new RegExp(`\\b${exactIdentifier}\\b`, 'i');
    db.function('ccmem_exact_identifier', { deterministic: true }, content => exact.test(content) ? 1 : 0);
  }

  return db.prepare(
    `SELECT m.id, m.type, m.content, m.scope, m.pinned, m.trust_score,
            m.last_touched_at, bm25(memories_fts) AS rank
     FROM memories_fts
     JOIN memories m ON m.id = memories_fts.rowid
     WHERE memories_fts MATCH ?
       ${scopeClause}
       AND m.status = 'active'
       AND m.decay_status IN ('active', 'probation')
       AND (m.expires_at IS NULL OR m.expires_at > (strftime('%s','now') * 1000))
       ${exactIdentifier !== null ? 'AND ccmem_exact_identifier(m.content) = 1' : ''}
     ORDER BY m.pinned DESC, rank ASC
     LIMIT ?`
  ).all(ftsQuery, ...scopeParams, limit);
}

/** Cheap probe only: reject substring distractors before LIMIT and never scan on a miss. */
export function retrieveExactIdentifier(db, identifier, projectKey, config) {
  if (!hasUsableFts(db)) return null;
  const limit = Number(config?.inject?.max_per_prompt ?? 6);
  const hits = ftsSearch(db, sanitizeFtsQuery(identifier), projectKey, limit, false, identifier);
  if (!hits.length) return null;
  const scores = ftsScoresById(hits);
  const rows = hits.map(row => {
    const fts = scores.get(row.id);
    return renderRow(row, {fused:fts, fts, jaccard:0, semantic:0});
  });
  return {rows, total:rows.length, candidates:rows.length, queryVec:null, cosineContribution:null, timing:null, retrievalPath:'B-lexical-exact'};
}

export function likeSearch(db, prompt, projectKey, limit, disableScopeIsolation = false, maxTerms = 10) {
  const tokens = extractShortTokens(prompt, maxTerms);
  if (!tokens.length || limit <= 0) {
    return [];
  }

  // Spec 2026-12-09-trigram-fts-design.md §3.3: LIKE already ignores ASCII case and lower() changes only ASCII (no ICU,
  // no case_sensitive_like), so `content LIKE` is `LOWER(content) LIKE` without a lower() copy of every row per token.
  // Spec 2026-12-09-hook-service-concurrency-design.md §8.2: a prompt word is text. `\`, `%` and `_` are escaped in one
  // pass (an added escape is never escaped again), so each matches only itself, as legacySubstringSearch's includes() does.
  const clauses = tokens.map(() => "content LIKE ? ESCAPE '\\'").join(' OR ');
  const values = tokens.map((token) => `%${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const scopeClause = disableScopeIsolation ? '' : "(scope = 'global' OR project_key = ?) AND";
  const scopeParams = disableScopeIsolation ? [] : [projectKey];

  return db.prepare(
    `SELECT id, type, content, scope, pinned, trust_score, last_touched_at, 0 AS rank
     FROM memories
     WHERE ${scopeClause}
       status = 'active'
       AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
       AND (${clauses})
     ORDER BY pinned DESC, last_touched_at DESC, id ASC
     LIMIT ?`
  ).all(...scopeParams, ...values, limit);
}

export function legacySubstringSearch(db, prompt, projectKey, limit, disableScopeIsolation = false) {
  const tokens = ftsTokens(retrievalQueryText(prompt));
  if (!tokens.length) {
    return [];
  }

  const scopeClause = disableScopeIsolation ? '' : "(scope = 'global' OR project_key = ?) AND";
  const scopeParams = disableScopeIsolation ? [] : [projectKey];

  const candidates = db.prepare(
    `SELECT id, type, content, scope, pinned, trust_score, last_touched_at
     FROM memories
     WHERE ${scopeClause}
       status = 'active'
       AND decay_status IN ('active', 'probation')
       AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
     ORDER BY pinned DESC, last_touched_at DESC`
  ).all(...scopeParams);

  return candidates
    .map((row) => {
      const content = String(row.content ?? '').toLowerCase();
      const tokenHits = tokens.reduce((sum, token) => sum + (content.includes(token) ? 1 : 0), 0);
      return { ...row, tokenHits };
    })
    .filter((row) => row.tokenHits > 0)
    .sort((a, b) =>
      (Number(b.pinned ?? 0) - Number(a.pinned ?? 0))
      || (Number(b.tokenHits ?? 0) - Number(a.tokenHits ?? 0))
      || (Number(b.trust_score ?? 0) - Number(a.trust_score ?? 0))
      || (Number(b.last_touched_at ?? 0) - Number(a.last_touched_at ?? 0))
    )
    .slice(0, limit);
}

function dedupeMerge(left, right) {
  const merged = [];
  const seen = new Set();
  for (const row of [...left, ...right]) {
    if (seen.has(row.id)) {
      continue;
    }
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}

function renderRow(row, score = null) {
  return {
    id: row.id,
    type: row.type,
    content: row.content,
    scope: row.scope,
    ...(score ? { score } : {})
  };
}

/**
 * Bounded task candidates, with hard eligibility and evidence before the result cap.
 *
 * Each clause's ranking (evidence desc, id asc over every visible row) is proved, never guessed from a prefix. The
 * index gives every row an upper bound on its evidence: a token or identifier can only be present where its text is,
 * so trigram hits (terms of three or more characters) and one shared substring scan of the visible rows (two-character
 * Han terms, which trigram cannot index) bound it from above. Rows are verified in bound order and the clause is
 * decided as soon as no unverified row can still enter its top `limit`. The work bound is the number of rows verified,
 * not the size of the store (#696/#700: a 4,096-row store cap and a 256-hit union cap returned "unavailable" for
 * almost every prompt on a 20,000-row store). A clause that cannot be proved within `maxVerified` rows is unavailable.
 */
export function selectApplicableMemories(db, {
  projectKey, clauses, forRun, asOf = Date.now(), limit = forRun ? 6 : 1, excludeIds
}) {
  if (!clauses.length || limit === 0) return [];
  const maxVerified = 256;
  // The CASE order bounds JSON parsing; do not rely on SQL AND to short-circuit.
  const runTags = `AND CASE
    WHEN m.tags IS NULL THEN 1
    WHEN octet_length(m.tags) > 8192 THEN 0
    WHEN NOT json_valid(m.tags) THEN 0
    WHEN json_type(m.tags) <> 'array' THEN 0
    ELSE (SELECT count(*) FILTER (WHERE type <> 'text') = 0 AND
      (count(*) FILTER (WHERE value = 'retrieval_only') = 0 OR count(*) FILTER (WHERE value = 'orca-correction') > 0)
      FROM json_each(m.tags)) END`;

  db.exec('SAVEPOINT ccmem_applicable_read');
  try {
    if (!hasMaintainedTrigramFts(db)) return null;
    // The index must be readable even when no clause queries it (two-character Han terms only).
    db.prepare('SELECT rowid FROM main.memories_fts WHERE memories_fts MATCH ? LIMIT 1').get('"ccmem_index_probe"');
    const indexed = db.prepare(`SELECT term.key AS term, f.rowid AS id FROM json_each(?) term
      JOIN main.memories_fts f ON f.memories_fts MATCH term.value`);
    const eligibleIds = db.prepare(`SELECT m.id FROM main.memories m
      WHERE m.id IN (SELECT value FROM json_each(?))
        AND ${currentVisibleMemoryWhere('m')}
        AND octet_length(m.content) <= 8192
        ${forRun ? runTags : ''}`);
    const bodies = db.prepare(`SELECT id,content FROM main.memories
      WHERE id IN (SELECT value FROM json_each(?))`);
    const shortTerms = [...new Set(clauses.flatMap(({words}) => words.filter(isShortHan)))];
    let shortHits;
    // One substring scan of the visible rows serves every clause's two-character Han terms.
    const shortScan = () => {
      if (shortHits) return shortHits;
      const rows = db.prepare(`SELECT m.id,m.content FROM main.memories m
        WHERE ${currentVisibleMemoryWhere('m')}
          AND (${shortTerms.map(() => 'instr(m.content, ?) > 0').join(' OR ')})`).all(projectKey, asOf, asOf, ...shortTerms);
      return (shortHits = rows.map(({id, content}) => ({id, terms: new Set(shortTerms.filter(term => content.includes(term)))})));
    };
    // Rows that contain the text of each term: identifier hits from the index, word hits from the index (three or
    // more characters) and the shared scan (two-character Han). Containing the text bounds the evidence from above.
    const hitsOf = (identifiers, words) => {
      const phrases = [...identifiers, ...words.filter(word => !isShortHan(word))];
      const identifierHits = new Map();
      const wordHits = new Map();
      const add = (map, id, n) => map.set(id, (map.get(id) ?? 0) + n);
      if (phrases.length) {
        for (const {term, id} of indexed.all(JSON.stringify(phrases.map(term => `"${term.replaceAll('"', '')}"`)))) {
          add(term < identifiers.length ? identifierHits : wordHits, id, 1);
        }
      }
      const short = words.filter(isShortHan);
      if (short.length) {
        for (const {id, terms} of shortScan()) {
          const n = short.filter(term => terms.has(term)).length;
          if (n) add(wordHits, id, n);
        }
      }
      return {identifierHits, wordHits};
    };
    const eligible = ids => (ids.length ? eligibleIds.all(JSON.stringify(ids), projectKey, asOf, asOf).map(row => row.id) : []);
    const evidenceOf = (content, words, boundaries) => {
      const exact = boundaries?.filter(regex => regex.test(content)).length ?? 0;
      const tokens = words.length ? new Set(applicableTokens(content)) : null;
      const lexical = tokens ? words.filter(term => tokens.has(term)).length : 0;
      return boundaries ? (exact ? exact * 16 + lexical : 0) : (lexical >= 2 ? lexical : 0);
    };
    // Rows with evidence, best first; `covered` also counts excluded rows, so a clause whose exact tier is
    // already delivered does not reopen weaker evidence to fill its slot. null: not provable within maxVerified.
    const decide = (bound, words, boundaries) => {
      const order = [...bound.keys()].sort((a, b) => bound.get(b) - bound.get(a) || a - b);
      const kept = [];
      let covered = false;
      let content;
      for (let i = 0; i < order.length; i++) {
        const id = order[i];
        const kth = kept.length >= limit ? kept[limit - 1] : null;
        if (kth && (bound.get(id) < kth.evidence || (bound.get(id) === kth.evidence && id > kth.id))) break;
        if (i >= maxVerified) return null;
        if (i % 64 === 0) content = new Map(bodies.all(JSON.stringify(order.slice(i, i + 64))).map(row => [row.id, row.content]));
        const evidence = evidenceOf(content.get(id), words, boundaries);
        if (!evidence) continue;
        covered = true;
        if (excludeIds?.has(id)) continue;
        let at = kept.length;
        while (at > 0 && (kept[at - 1].evidence < evidence || (kept[at - 1].evidence === evidence && kept[at - 1].id > id))) at--;
        kept.splice(at, 0, {id, evidence});
      }
      return {covered, ids: kept.slice(0, limit).map(item => item.id)};
    };

    const lanes = [];
    for (const {identifiers, words} of clauses) {
      const exactTerms = identifiers.map(id => id.toLowerCase());
      if (exactTerms.length) {
        const boundaries = exactTerms.map(id => new RegExp(`(?:^|[^A-Z0-9_])${id}(?![A-Z0-9_])`, 'i'));
        const {identifierHits, wordHits} = hitsOf(exactTerms, words);
        // The index holds an identifier's text, not its boundary (`AB_C` inside `AB_CD`). The boundary is one regex
        // per row, so it is counted exactly before verification rather than spending the verification budget.
        const bound = new Map();
        const ids = eligible([...identifierHits.keys()]);
        for (let i = 0; i < ids.length; i += 512) {
          for (const {id, content} of bodies.all(JSON.stringify(ids.slice(i, i + 512)))) {
            const exact = boundaries.filter(regex => regex.test(content)).length;
            if (exact) bound.set(id, exact * 16 + (wordHits.get(id) ?? 0));
          }
        }
        const exact = decide(bound, words, boundaries);
        if (exact === null) return null;
        if (exact.covered) { lanes.push(exact.ids); continue; }
      }
      if (words.length < 2) continue; // One term cannot meet the ordinary evidence gate.
      const {wordHits} = hitsOf([], words);
      const bound = new Map(eligible([...wordHits].filter(([, n]) => n >= 2).map(([id]) => id)).map(id => [id, wordHits.get(id)]));
      const lexical = decide(bound, words);
      if (lexical === null) return null;
      lanes.push(lexical.ids);
    }

    // The result cap is applied only after every independent clause is decided.
    // A duplicate must not consume another clause's turn in the rotation.
    const picked = new Set();
    while (picked.size < limit) {
      const before = picked.size;
      for (const lane of lanes) {
        while (lane.length && picked.has(lane[0])) lane.shift();
        if (lane.length) picked.add(lane.shift());
        if (picked.size === limit) break;
      }
      if (before === picked.size) break;
    }
    if (!picked.size) return [];
    const fields = forRun ? 'm.project_key,m.pinned,m.source,m.trust_score,m.tags,m.created_at,m.updated_at,' : '';
    return db.prepare(`SELECT ${fields} m.id,m.scope,m.type,m.content
      FROM json_each(?) selected JOIN main.memories m ON m.id = selected.value
      ORDER BY selected.key`).all(JSON.stringify([...picked]));
  } finally {
    db.exec('RELEASE ccmem_applicable_read');
  }
}

const isShortHan = word => /^\p{Script=Han}{2}$/u.test(word);
function applicableTokens(text) {
  return tokenize(text).map(word => {
    // Inspect the suffix once; never retry a suffix regex at interior dots.
    let end = word.length;
    while (end > 0 && word.charCodeAt(end - 1) === 46) end--;
    return word.slice(0, end);
  });
}

/** Applicable-only punctuation normalization preserves interior dots and the legacy tokenizer. */
export function applicableWords(text) {
  const terms = [...new Set(applicableTokens(text))].filter(word => !STOP_WORDS.has(word));
  const long = terms.filter(word => [...word].length >= 3).slice(0, 8);
  const short = terms.filter(isShortHan).slice(0, 2);
  return [...long, ...short];
}

function relevanceFloorFor(config, sig) {
  const value = sig ? config?.retrieval?.min_cosine_by_signature?.[sig] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toFloat32Vec(vec) {
  if (!vec) {
    return null;
  }
  return vec instanceof Float32Array ? vec : new Float32Array(vec);
}

function promptHash(sig, promptText) {
  return createHash('sha256').update(`${sig}\n${promptText}`).digest('hex');
}

function readQueryEmbeddingCache(db, promptText, sig) {
  const hash = promptHash(sig, promptText);
  const row = db.prepare(
    `SELECT embedding
     FROM query_embedding_cache
     WHERE prompt_hash = ? AND model = ?`
  ).get(hash, sig);
  if (!row?.embedding) {
    return null;
  }

  // Spec 2026-12-03 §3.2: a frozen (read-only, pending-migration) connection reads the cache and counts nothing.
  if (db.pendingMigration === undefined) {
    db.prepare(
      `UPDATE query_embedding_cache
       SET hit_count = hit_count + 1
       WHERE prompt_hash = ?`
    ).run(hash);
  }

  return {
    hash,
    queryVec: blobToVec(row.embedding)
  };
}

function writeQueryEmbeddingCache(db, promptText, sig, queryVec) {
  const normalized = toFloat32Vec(queryVec);
  if (!normalized) {
    return;
  }

  db.prepare(
    `INSERT INTO query_embedding_cache (prompt_hash, embedding, model, prompt_len, created_at, hit_count)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(prompt_hash) DO UPDATE SET
       embedding = excluded.embedding,
       model = excluded.model,
       prompt_len = excluded.prompt_len,
       created_at = excluded.created_at`
  ).run(
    promptHash(sig, promptText),
    vecToBlob(normalized),
    sig,
    promptText.length,
    Date.now()
  );
}

/** The agent path ranks pinned first; the JSON read API ranks fused first so a page is a slice of the score order. */
function compareScored(fusedFirst) {
  if (fusedFirst) {
    return (a, b) =>
      (b.fused - a.fused)
      || (Number(b.pinned ?? 0) - Number(a.pinned ?? 0))
      || (Number(b.trust_score ?? 0) - Number(a.trust_score ?? 0))
      || (Number(b.last_touched_at ?? 0) - Number(a.last_touched_at ?? 0));
  }

  return (a, b) =>
    (Number(b.pinned ?? 0) - Number(a.pinned ?? 0))
    || (b.fused - a.fused)
    || (Number(b.trust_score ?? 0) - Number(a.trust_score ?? 0))
    || (Number(b.last_touched_at ?? 0) - Number(a.last_touched_at ?? 0));
}

/** "or" mode's relevance gate on the embedding-free path: only the lexical half applies (there is no cosine). */
function lexicalGate(rows, gate) {
  if (!gate) {
    return rows;
  }
  return rows.filter((row) => lexicalTermHits(row.content, gate.tokens) >= gate.minTerms);
}

/** The FTS rows and the FTS ∪ LIKE candidates, as both retrieval paths read them (same queries, same limits). */
function lexicalCandidates(db, promptText, projectKey, config, limit, useFts, ftsQuery) {
  const disableScopeIsolation = config?.eval?.disable_scope_isolation === true;
  const ftsRows = useFts && ftsQuery ? ftsSearch(db, ftsQuery, projectKey, limit * 3, disableScopeIsolation) : [];
  let candidateRows = ftsRows;
  const likeEnabled = config?.retrieval?.like_fallback?.enabled !== false;
  const likeTrigger = Number(config?.retrieval?.like_fallback?.trigger_when_fts_below ?? 3);
  if (likeEnabled && (!useFts || candidateRows.length < likeTrigger)) {
    const likeRows = likeSearch(
      db,
      promptText,
      projectKey,
      useFts ? Math.max((limit * 3) - candidateRows.length, limit) : (limit * 3),
      disableScopeIsolation,
      config?.retrieval?.like_fallback?.max_terms ?? 10
    );
    candidateRows = dedupeMerge(candidateRows, likeRows);
  }
  return { ftsRows, candidateRows };
}

/** A value computed ahead of where it is used, replayed there: its result, or its error thrown at the original point. */
export function computeAhead(fn) {
  try {
    return { value: fn() };
  } catch (error) {
    return { error };
  }
}

export function replayAhead(ahead) {
  if (ahead.error !== undefined) throw ahead.error;
  return ahead.value;
}

function lexicalRetrieve(db, promptText, promptTokens, projectKey, config, limit, useFts, ftsQuery, fusedFirst = false, gate = null, ahead = null) {
  const disableScopeIsolation = config?.eval?.disable_scope_isolation === true;
  const { ftsRows, candidateRows } = ahead ? replayAhead(ahead) : lexicalCandidates(db, promptText, projectKey, config, limit, useFts, ftsQuery);

  if (!candidateRows.length) {
    const rescued = legacySubstringSearch(db, promptText, projectKey, limit, disableScopeIsolation);
    const fallbackRows = lexicalGate(rescued, gate);
    const fallbackScored = fallbackRows.map((row) => ({ ...row, fused: Number(row.tokenHits ?? 0) }));
    if (fusedFirst) {
      fallbackScored.sort(compareScored(true));
    }
    return {
      rows: fallbackScored.map((row) => renderRow(row, {
        fused: Number(row.tokenHits ?? 0),
        fts: 0,
        jaccard: Number(row.tokenHits ?? 0),
        semantic: 0
      })),
      total: fallbackRows.length,
      ...(gate ? { gated: rescued.length - fallbackRows.length } : {}),
      // #584: the candidate set this prompt was scored against (the rescued rows),
      // so the diagnose readout names the same denominator on the B path too.
      candidates: rescued.length,
      timing: null
    };
  }

  const weights = config?.retrieval?.weights ?? { fts: 0.4, jaccard: 0.2, semantic: 0.4 };
  const scored = scoreCandidates(candidateRows, ftsRows, promptTokens, weights);

  scored.sort(compareScored(fusedFirst));
  const kept = lexicalGate(scored, gate);

  return {
    rows: kept.slice(0, limit).map((row) => renderRow(row, {
      fused: row.fused,
      fts: row.ftsScore,
      jaccard: row.jaccardScore,
      semantic: 0
    })),
    total: kept.length,
    ...(gate ? { gated: scored.length - kept.length } : {}),
    // #584: the candidate set this prompt was scored against, mirroring the A path.
    candidates: scored.length,
    timing: null
  };
}

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

const yieldToIo = () => new Promise((resolve) => setImmediate(resolve));

/**
 * #583 shadow measurement. While the store runs "and" (the default), what would "or" with `lexical_rescue` off have
 * selected for this prompt? The same cosine scores and floor, the discriminative-word FTS query in place of the
 * all-words one, and the cosine-only gate. Only ids, counts, cosines and timings come back -- never prompt or memory
 * text -- and nothing here writes or changes the rows the caller injects. A failure is recorded, never thrown.
 */
function shadowScope(projectKey, disableScopeIsolation) {
  return disableScopeIsolation ? ['', []] : ["AND (scope = 'global' OR project_key = ?)", [projectKey]];
}

function shadowOrSelection(db, ctx) {
  const { promptText, promptTokens, projectKey, config, limit, useFts, disableScopeIsolation, cosineScores, cosineTopIds,
    andScored, andSelected, floor, weights } = ctx;
  const started = performance.now();
  try {
    const terms = discriminativeTerms(db, promptText, projectKey, config, disableScopeIsolation);
    const dfMs = performance.now() - started;
    const ftsRows = useFts && terms.query ? ftsSearch(db, terms.query, projectKey, limit * 3, disableScopeIsolation) : [];
    let lexicalRows = ftsRows;
    const likeTrigger = Number(config?.retrieval?.like_fallback?.trigger_when_fts_below ?? 3);
    if (config?.retrieval?.like_fallback?.enabled !== false && (!useFts || lexicalRows.length < likeTrigger)) {
      lexicalRows = dedupeMerge(lexicalRows, likeSearch(
        db,
        promptText,
        projectKey,
        useFts ? Math.max((limit * 3) - lexicalRows.length, limit) : (limit * 3),
        disableScopeIsolation,
        config?.retrieval?.like_fallback?.max_terms ?? 10
      ));
    }
    const ids = new Set([...lexicalRows.map((row) => row.id), ...cosineTopIds]);
    const known = new Map(andScored.map((row) => [row.id, row]));
    const rows = [...ids].filter((id) => known.has(id)).map((id) => known.get(id))
      .concat(loadRowsByIds(db, [...ids].filter((id) => !known.has(id)), ...shadowScope(projectKey, disableScopeIsolation)));
    const scored = scoreCandidates(rows, ftsRows, promptTokens, weights, cosineScores);
    scored.sort(compareScored(false));
    const selected = (floor == null ? scored : scored.filter((row) => row.cosineScore >= floor)).slice(0, limit);
    const andIds = new Set(andScored.map((row) => row.id));
    const added = scored.filter((row) => !andIds.has(row.id)).map((row) => row.id);
    return {
      terms: terms.tokens.length,
      df_ms: round(dfMs, 2),
      ms: round(performance.now() - started, 2),
      and_candidates: andScored.length,
      or_candidates: scored.length,
      added: added.length,
      added_ids: added.slice(0, 10),
      and_top: andSelected.map((row) => row.id),
      and_top_cosine: andSelected.map((row) => round(row.cosineScore, 3)),
      or_top: selected.map((row) => row.id),
      or_top_cosine: selected.map((row) => round(row.cosineScore, 3))
    };
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 120), ms: round(performance.now() - started, 2) };
  }
}

/**
 * Path A's vectors, read the way they always were: every eligible vector, cosined, top `k` by cosine (stable sort over
 * the SELECT's order). vector-index.mjs answers the same question from memory; this is the oracle it is tested against.
 */
export const SCAN_VECTORS = {
  query(db, { sig, queryVec, scopeSql, scopeParams, k }) {
    const allVecs = db.prepare(
      `SELECT id, embedding
       FROM memories
       WHERE embedding IS NOT NULL AND embedding_sig = ?
         AND status = 'active'
         AND decay_status IN ('active', 'probation')
         AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))
         ${scopeSql}
       ORDER BY id`
    ).all(sig, ...scopeParams);
    const tCosine = Date.now();
    const cosineScores = new Map();
    for (const row of allVecs) {
      cosineScores.set(row.id, cosineSimilarity(queryVec, blobToVec(row.embedding)));
    }
    const cosineMs = Date.now() - tCosine;
    const topIds = [...cosineScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([id]) => id);
    return { cosineScores, topIds, pool: allVecs.length, cosineMs };
  }
};

// Same population vec_backfill will actually touch (status/decay_status
// predicate matches its candidate query verbatim) — otherwise archived,
// deleted, or quarantined rows inflate this count with vectors that will
// never be re-embedded, and diagnose's "will be re-embedded" claim is false.
function countStaleVecs(db, sig) {
  return db.prepare(
    `SELECT COUNT(*) n FROM memories
     WHERE embedding IS NOT NULL AND (embedding_sig IS NULL OR embedding_sig <> ?)
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).get(sig).n;
}

export async function retrieveMemories(db, prompt, projectKey, config, options = {}) {
  // Computed once and shared by every query below (including the copy of the
  // lexical block further down and the vector-candidate query) — this is the
  // path the eval harness actually runs, so lexicalRetrieve's own copy of
  // this boolean does not reach it.
  const disableScopeIsolation = config?.eval?.disable_scope_isolation === true;
  const requestedLimit = Number(options?.limit);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? requestedLimit
    : Number(config?.inject?.max_per_prompt ?? 6);
  // The JSON read API asks for fused-first so that --offset is a slice of the
  // score order; the agent path keeps pinned-first.
  const fusedFirst = options?.order === 'fused';
  const promptText = retrievalQueryText(prompt);
  const promptTokenList = tokenize(promptText);
  if (!promptTokenList.length) {
    return { rows: [], total: 0, queryVec: null, cosineContribution: null, timing: null };
  }

  const promptTokens = new Set(promptTokenList);
  // FTS OR switch: "and" (the default) is the pre-switch query, untouched; "or" searches the discriminative words
  // and, for the agent-facing callers, lets lexical evidence keep a row the cosine floor would drop.
  const orTerms = ftsModeOr(config) ? discriminativeTerms(db, promptText, projectKey, config, disableScopeIsolation) : null;
  const evalVec = options?.queryVec ?? null;
  const andOverride = evalVec !== null ? options.evalAndFtsQuery : undefined;
  const ftsQuery = orTerms ? orTerms.query : (andOverride ?? sanitizeFtsQuery(promptText));
  const gate = orTerms && options?.relevanceFloor ? orTerms : null;
  const useFts = hasUsableFts(db);
  const lexicalOnly = path => {
    const lexical = lexicalRetrieve(db, promptText, promptTokens, projectKey, config, limit, useFts, ftsQuery, fusedFirst, gate);
    return { ...lexical, queryVec: null, cosineContribution: null, retrievalPath: path };
  };
  // Fixture replay and local intent probes must not resolve an embedding provider or open its store.
  if (options.forceLexical === true) return lexicalOnly('B-lexical-only');
  const baseProvider = getProvider(config);
  // Signature reflects the configured provider's identity (provider:model:dim),
  // resolved from applyConfig() at getProvider() time — independent of the
  // circuit breaker below, which only gates whether we can reach the API right
  // now, not what "current" means. Using the circuit-gated provider here would
  // wrongly fall back to config-only dim guessing (e.g. openai_dim defaults to
  // null in DEFAULT_CONFIG, not the provider's real 1536) whenever the circuit
  // is open — even on a query-cache hit, where no live provider is needed at all.
  const sig = baseProvider ? currentEmbeddingSig(baseProvider, config) : null;
  // Design 2026-11-30-retrieval-evaluation-design.md ("Replay and stages", third route): an offline evaluation replays a
  // frozen query vector through this same function. The two zero-network alternatives both write (seed the cache) or
  // silently take the lexical path (a prompt with no cached vector), so the seam is explicit: `options.queryVec` plus
  // the signature it was produced under. A vector without its signature, or under a different one, is a named refusal --
  // never a vector scored against an assumed model, and never a fallback to lexical that would be read as a semantic run.
  if (evalVec !== null) {
    if (typeof options?.queryVecSig !== 'string' || options.queryVecSig.length === 0) {
      throw Object.assign(new Error('E_EVAL_VECTOR_SIGNATURE: queryVec requires queryVecSig (the signature it was produced under)'), { code: 'E_EVAL_VECTOR_SIGNATURE' });
    }
    if (sig !== null && options.queryVecSig !== sig) {
      throw Object.assign(new Error(`E_EVAL_VECTOR_SIGNATURE: queryVec was produced under ${options.queryVecSig}, the configured provider is ${sig}`), { code: 'E_EVAL_VECTOR_SIGNATURE' });
    }
  }
  const cachedQuery = sig ? readQueryEmbeddingCache(db, promptText, sig) : null;
  const { provider, circuit } = getProviderWithCircuit(db, config);
  let useEmbedding = false;
  let queryVec = evalVec !== null ? toFloat32Vec(evalVec) : (cachedQuery?.queryVec ?? null);

  if (queryVec) {
    useEmbedding = true;
  } else if (provider) {
    try {
      await provider.load(config);
      useEmbedding = provider.isLoaded();
    } catch {
      useEmbedding = false;
    }
  }

  // Spec 2026-12-09 §11 A2: the embedding request is the one wait on the network. The reads that do not need its vector
  // run while it is in flight -- the lexical candidates here, and the caller's `whileEmbedding` (the prompt hook's stable
  // rows). They are reads of tables nothing between here and their original place writes, and an error from one is
  // thrown where the read used to be, so the answer, the writes and their order are unchanged.
  const vecScopeClause = disableScopeIsolation ? '' : "AND (scope = 'global' OR project_key = ?)";
  const vecScopeParams = disableScopeIsolation ? [] : [projectKey];
  const vectors = options?.vectorIndex ?? SCAN_VECTORS;
  let embedding = null;
  let lexicalAhead = null;
  let vectorAhead = null;
  let staleAhead = null;
  let aheadMs = null;
  if (useEmbedding && !queryVec) {
    const tEmbed = Date.now();
    // async: a provider that throws synchronously is caught below exactly as the awaited call's throw was.
    // The settle time is taken when the request answers, so embedMs stays the provider's time, not the time it waited
    // for the work below.
    embedding = (async () => provider.embed([promptText], config))().then(
      (value) => ({ value, tEmbed, tSettled: Date.now() }),
      (error) => ({ error, tEmbed, tSettled: Date.now() })
    );
    // Two turns of the event loop: the request is written to the socket before the thread goes busy (measured: one is
    // not enough for a pooled keep-alive connection).
    await yieldToIo();
    await yieldToIo();
    const tAhead = Date.now();
    lexicalAhead = computeAhead(() => lexicalCandidates(db, promptText, projectKey, config, limit, useFts, ftsQuery));
    options?.whileEmbedding?.();
    // Round nine (#644 R9-11): the vector reads that do not need the query vector -- the resident index's refresh and
    // listing (`prepare`; the inline scan reads and scores in one pass and has none) -- and the stale count. Same terms
    // as the reads above: nothing between here and their old place writes `memories`, and each is replayed there, its
    // error included.
    // Only when vectors are held for this signature: otherwise the listing is a full rebuild, which the query makes as
    // before (and a fast-failing embedding never pays for).
    if (vectors.prepare && vectors.holds?.(sig)) vectorAhead = computeAhead(() => vectors.prepare(db, { sig, scopeSql: vecScopeClause, scopeParams: vecScopeParams }));
    staleAhead = computeAhead(() => countStaleVecs(db, sig));
    aheadMs = Date.now() - tAhead;
  }

  if (!useEmbedding) return lexicalOnly(circuit === 'open' ? 'B-circuit' : 'B-off');

  let embedMs = 0;
  if (!queryVec) {
    const embedded = await embedding;
    const resumedAt = Date.now();
    // As before: the provider's time, plus the bookkeeping after it (the cache write on success).
    const embedTime = () => (embedded.tSettled - embedded.tEmbed) + (Date.now() - resumedAt);
    try {
      if (embedded.error !== undefined) throw embedded.error;
      [queryVec] = embedded.value;
      queryVec = toFloat32Vec(queryVec);
      // Spec 2026-12-03 §3.2: frozen ⇒ no circuit or cache bookkeeping; the vector is used, nothing is written.
      if (db.pendingMigration === undefined) {
        recordEmbedSuccess(db);
        if (sig && queryVec) {
          writeQueryEmbeddingCache(db, promptText, sig, queryVec);
        }
      }
    } catch (error) {
      embedMs = embedTime();
      if (db.pendingMigration === undefined) recordEmbedFailure(db, config);
      process.stderr.write(`ccmem: embedding API failed (${error.message}), falling back to lexical retrieval\n`);
      const lexical = lexicalRetrieve(db, promptText, promptTokens, projectKey, config, limit, useFts, ftsQuery, fusedFirst, gate, lexicalAhead);
      return {
        rows: lexical.rows,
        total: lexical.total,
        ...(gate ? { gated: lexical.gated } : {}),
        candidates: lexical.candidates,
        queryVec: null,
        cosineContribution: null,
        retrievalPath: 'B-fail',
        timing: {
          ...(lexical.timing ?? {}),
          embedMs,
          aheadMs,
          embedError: String(error.message ?? error)
        }
      };
    }
    embedMs = embedTime();
  }
  const { ftsRows, candidateRows } = lexicalAhead
    ? replayAhead(lexicalAhead)
    : lexicalCandidates(db, promptText, projectKey, config, limit, useFts, ftsQuery);

  const tDbRead = Date.now();
  const { cosineScores, topIds: cosineTopIds, pool: candidatePool, cosineMs, listMs, listedAhead } = vectors.query(db, {
    sig, queryVec, scopeSql: vecScopeClause, scopeParams: vecScopeParams, k: limit * 2,
    ...(vectorAhead ? { prepared: replayAhead(vectorAhead) } : {})
  });
  const staleVecs = staleAhead ? replayAhead(staleAhead) : countStaleVecs(db, sig);
  // Round nine: with the reads made ahead, what is left here is the scoring (cosineMs) and the replays.
  const dbReadMs = Date.now() - tDbRead - cosineMs;

  const candidateIds = new Set(candidateRows.map((row) => row.id));
  for (const id of cosineTopIds) {
    candidateIds.add(id);
  }

  const candidates = loadRowsByIds(db, [...candidateIds], vecScopeClause, vecScopeParams);
  const weights = config?.retrieval?.weights ?? { fts: 0.4, jaccard: 0.2, semantic: 0.4 };
  const scored = scoreCandidates(candidates, ftsRows, promptTokens, weights, cosineScores);

  scored.sort(compareScored(fusedFirst));

  // Tester #453: without a floor every slot was filled, so a prompt nothing in the store is about still got six
  // memories. A cosine scale belongs to one embedding model (unrelated text reads ~0.4-0.6 under bge-m3, far lower
  // under OpenAI's), so the floor is configured per signature from a calibration on real prompts; a model with no
  // calibrated floor keeps every candidate. Only the agent-facing callers ask for it; search and list do not.
  const floor = options?.relevanceFloor ? relevanceFloorFor(config, sig) : null;
  // FTS OR switch: a row is kept when either signal clears its bar. With no calibrated floor the cosine half keeps
  // every row, as it does without the switch.
  const relevant = floor == null
    ? scored
    : gate && lexicalRescue(config)
      ? scored.filter((row) => row.cosineScore >= floor || lexicalTermHits(row.content, gate.tokens) >= gate.minTerms)
      : scored.filter((row) => row.cosineScore >= floor);
  const selected = relevant.slice(0, limit);
  const cosineContribution = selected.length
    ? selected.reduce((sum, row) => sum + (row.fused > 0 ? ((row.cosineScore * weights.semantic) / row.fused) : 0), 0) / selected.length
    : null;
  // #583: measured after the selection above is final, from its inputs, so it cannot change what is injected.
  const shadowOr = options?.shadowOr && !ftsModeOr(config)
    ? shadowOrSelection(db, {
        promptText, promptTokens, projectKey, config, limit, useFts, disableScopeIsolation, cosineScores, cosineTopIds,
        andScored: scored, andSelected: selected, floor, weights
      })
    : null;

  return {
    rows: selected.map((row) => renderRow(row, {
      fused: row.fused,
      fts: row.ftsScore,
      jaccard: row.jaccardScore,
      semantic: row.cosineScore
    })),
    total: relevant.length,
    gated: scored.length - relevant.length,
    // #584: the candidate set this prompt was scored against (cosine top 2×limit ∪ FTS/LIKE)
    // before the relevance floor removed rows. prompt-submit records it so the diagnose
    // readout can name the true denominator instead of deriving it from matched + gated.
    candidates: scored.length,
    queryVec,
    cosineContribution,
    ...(shadowOr ? { shadowOr } : {}),
    retrievalPath: 'A',
    timing: {
      embedMs,
      aheadMs,
      dbReadMs,
      cosineMs,
      // Review of round nine: the resident index's listing time, and whether it was made while the embedding was in
      // flight (then cosineMs is the scoring alone and dbReadMs ~0). Absent on the inline scan.
      ...(Number.isFinite(listMs) ? { listMs, vectorAhead: listedAhead === true } : {}),
      candidatePool,
      retrieval_stale_vecs: staleVecs
    }
  };
}
