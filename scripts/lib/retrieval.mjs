import { createHash } from 'node:crypto';
import { blobToVec, cosineSimilarity, vecToBlob } from './embedding/cosine.mjs';
import { getProvider, getProviderWithCircuit, recordEmbedFailure, recordEmbedSuccess } from './embedding/provider.mjs';
import { currentEmbeddingSig } from './embedding/signature.mjs';
import { RETRIEVABLE_WHERE } from './injectable.mjs';

/*
 * One score ranks memories for a prompt (spec 2026-12-24-session-scoped-recall-design.md §4):
 *
 *   score = cosine + LEX_WEIGHT * lex - AGE_WEIGHT * ln(1 + days since the memory was written)
 *
 * `lex` is the share of the prompt's words a row holds, a word weighing more the fewer rows of the pool hold it. Without
 * an embedding the cosine is 0, a word no row holds has no weight, and a run of single Chinese characters is matched by
 * its pairs (issue 801, §4 correction). The weights were fitted on real, labelled prompts (§5).
 */
const LEX_WEIGHT = 0.24;
const AGE_WEIGHT = 0.014;
const POOL_SIZE = 60;
const DAY_MS = 86400000;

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
 * Issue 414: a text is not an FTS5 query. Write-time dedup searches these tokens, each as a quoted literal, so characters
 * with FTS meaning (`-`, `+`, `^`, `:`, parentheses, `*`) are literal text. Only `"` can break that form, so it is
 * removed; pure punctuation is not a word and is dropped; inner punctuation stays, so `C++` and `a:b` still match.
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

/**
 * The words of a text. ICU cuts a Chinese word its dictionary lacks into single characters, which are no tokens; with
 * `pairs`, each run of them also gives its two-character pairs (issue 801).
 */
export function tokenize(text, { pairs = false } = {}) {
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
        const before = tokens.length;
        let previous = '';
        for (const { segment, isWordLike } of segmenter.segment(seg)) {
          const single = pairs && /^\p{Script=Han}$/u.test(segment) ? segment : '';
          if (isWordLike && segment.length >= 2) {
            tokens.push(segment);
          } else if (single && previous) {
            tokens.push(previous + single);
          }
          previous = single;
        }
        if (tokens.length > before) {
          continue;
        }
      }
    }

    tokens.push(seg);
  }

  return [...new Set(tokens)].slice(0, 200);
}

/** Which of `tokens` a row holds. */
function tokensHeld(row, tokens) {
  const text = String(row.content ?? '').toLowerCase();
  return tokens.map((token) => text.includes(token));
}

/** Each row's score for `tokens` over the pool it was read with. A row is `{ id, content, created_at, cosine }`. */
export function scoreRows(rows, tokens, now, held = rows.map((row) => tokensHeld(row, tokens))) {
  // The +2 keeps every weight above zero, so a word that every row holds still counts and no share is 0/0.
  const weights = tokens.map((_, t) => Math.log((rows.length + 2) / (held.reduce((n, has) => n + (has[t] ? 1 : 0), 0) + 1)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return rows.map((row, i) => {
    const lexical = total > 0 ? weights.reduce((sum, weight, t) => sum + (held[i][t] ? weight : 0), 0) / total : 0;
    const ageDays = Math.max(0, now - Number(row.created_at)) / DAY_MS;
    return { ...row, lexical, score: row.cosine + LEX_WEIGHT * lexical - AGE_WEIGHT * Math.log1p(ageDays) };
  });
}

const ROW_COLUMNS = 'id, type, content, scope, created_at';

/**
 * The rows behind the pool's ids, checked again for visibility and scope at this read: the ids can be up to an embedding's
 * latency old, and a row moved to another project in between must not reach this one.
 */
function readRows(db, ids, scope) {
  return db.prepare(`SELECT ${ROW_COLUMNS} FROM memories
     WHERE id IN (SELECT value FROM json_each(?)) ${RETRIEVABLE_WHERE} ${scope.sql}`).all(JSON.stringify(ids), ...scope.params);
}

/** Every visible row that holds at least one token, and which of `tokens` it holds. */
function lexicalPool(db, tokens, scope) {
  const pool = { rows: [], held: [] };
  for (const row of db.prepare(`SELECT ${ROW_COLUMNS} FROM memories WHERE 1 ${RETRIEVABLE_WHERE} ${scope.sql}`).iterate(...scope.params)) {
    const held = tokensHeld(row, tokens);
    if (!held.includes(true)) continue;
    pool.rows.push({ ...row, cosine: 0 });
    pool.held.push(held);
  }
  return pool;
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

/**
 * A cache or circuit write. Spec 2026-12-03 §3.2: a frozen (read-only, pending-migration) store gets none. A write that
 * fails (another process holds the lock) must not cost the caller its answer.
 */
function keepBooks(db, write) {
  if (db.pendingMigration !== undefined) return;
  try { write(); } catch {}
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

  keepBooks(db, () => db.prepare(
    `UPDATE query_embedding_cache
     SET hit_count = hit_count + 1
     WHERE prompt_hash = ?`
  ).run(hash));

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

/** A value computed ahead of where it is used, replayed there: its result, or its error thrown at the original point. */
function computeAhead(fn) {
  try {
    return { value: fn() };
  } catch (error) {
    return { error };
  }
}

function replayAhead(ahead) {
  if (ahead.error !== undefined) throw ahead.error;
  return ahead.value;
}

const yieldToIo = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Path A's vectors, read the way they always were: every eligible vector, cosined, top `k` by cosine (stable sort over
 * the SELECT's order). vector-index.mjs answers the same question from memory; this is the oracle it is tested against.
 */
export const SCAN_VECTORS = {
  query(db, { sig, queryVec, scopeSql, scopeParams, k }) {
    const allVecs = db.prepare(
      `SELECT id, embedding
       FROM memories
       WHERE embedding IS NOT NULL AND embedding_sig = ? ${RETRIEVABLE_WHERE} ${scopeSql}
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

/** The rows a text may be given: this project's and the global ones, or with `projectOnly` (an Orca run) this project's alone. */
const scopeOf = (projectKey, config, projectOnly) => (projectOnly
  ? { sql: "AND scope = 'project' AND project_key = ?", params: [projectKey] }
  : config?.eval?.disable_scope_isolation === true
  ? { sql: '', params: [] }
  : { sql: "AND (scope = 'global' OR project_key = ?)", params: [projectKey] });

/** The offline evaluation's frozen query vector: named with the signature it was made under, or refused. */
function frozenVector({ queryVec, queryVecSig }, sig) {
  if (queryVec == null) return null;
  const refuse = (reason) => Object.assign(new Error(`E_EVAL_VECTOR_SIGNATURE: ${reason}`), { code: 'E_EVAL_VECTOR_SIGNATURE' });
  if (typeof queryVecSig !== 'string' || queryVecSig.length === 0) throw refuse('queryVec requires queryVecSig (the signature it was produced under)');
  if (sig !== null && queryVecSig !== sig) throw refuse(`queryVec was produced under ${queryVecSig}, the configured provider is ${sig}`);
  return toFloat32Vec(queryVec);
}

const NOT_SET_UP = new Set(['EMBEDDING_CREDENTIALS_MISSING', 'CCMEM_OPTIONAL_DEP_MISSING']);

/**
 * The prompt's vector: the frozen one, the cached one, or the provider's answer. `ahead` runs while the request is in
 * flight (the one wait on the network). `{ vec: null, path }` when there is none; `error` only when a request failed.
 */
async function promptVector(db, text, config, options, ahead) {
  const configured = getProvider(config);
  // The configured provider's identity, not the circuit's: an open circuit does not change which vectors are current.
  const knownSig = configured ? currentEmbeddingSig(configured, config) : null;
  const frozenVec = frozenVector(options, knownSig);
  if (frozenVec) return { sig: options.queryVecSig, vec: frozenVec, embedMs: 0 };
  const cachedUnder = (sig) => (sig ? readQueryEmbeddingCache(db, text, sig)?.queryVec ?? null : null);
  const cached = cachedUnder(knownSig);
  if (cached) return { sig: knownSig, vec: cached, embedMs: 0 };

  const { provider, circuit } = getProviderWithCircuit(db, config);
  if (!provider) return { sig: knownSig, vec: null, path: circuit === 'open' ? 'B-circuit' : 'B-off' };
  const failed = (error, embedMs) => {
    keepBooks(db, () => recordEmbedFailure(db, config));
    // A provider's error can repeat the text it was sent; a caller whose text is private gets no reason.
    process.stderr.write(`ccmem: embedding API failed${options.privateText ? '' : ` (${error.message})`}, falling back to lexical retrieval\n`);
    return { sig: knownSig, vec: null, path: 'B-fail', embedMs, error: String(error.message ?? error) };
  };
  const loadedFrom = Date.now();
  try {
    await provider.load(config);
    if (!provider.isLoaded()) throw new Error('the provider did not load');
  } catch (error) {
    // Not set up on this machine is not an outage: nothing was tried, so there is nothing to count or wait out.
    if (NOT_SET_UP.has(error?.code)) return { sig: knownSig, vec: null, path: 'B-off' };
    return failed(error, Date.now() - loadedFrom);
  }
  // A provider that measures its width (ollama without `ollama_dim`) has a signature only once it is loaded.
  const sig = knownSig ?? currentEmbeddingSig(provider, config);
  const cachedNow = knownSig ? null : cachedUnder(sig);
  if (cachedNow) return { sig, vec: cachedNow, embedMs: 0 };

  const startedAt = Date.now();
  // async: a provider that throws synchronously is caught like one that rejects. The settle time is the provider's own.
  const request = (async () => provider.embed([text], config))().then(
    (value) => ({ value, ms: Date.now() - startedAt }),
    (error) => ({ error, ms: Date.now() - startedAt })
  );
  // Two turns of the event loop: the request is written to the socket before the thread goes busy (measured: one is not
  // enough for a pooled keep-alive connection).
  await yieldToIo();
  await yieldToIo();
  ahead(sig);
  const answer = await request;
  if (answer.error !== undefined) return failed(answer.error, answer.ms);
  const vec = toFloat32Vec(answer.value[0]);
  keepBooks(db, () => {
    recordEmbedSuccess(db);
    if (sig && vec) writeQueryEmbeddingCache(db, text, sig, vec);
  });
  return { sig, vec, embedMs: answer.ms };
}

/**
 * Every pool row with its score, best first, and what `selectRanked` needs to choose from them.
 *
 * Options: `vectorIndex` (the warm service's resident vectors), `queryVec` + `queryVecSig` (an offline evaluation's frozen
 * vector), `now` (the clock ages are read against), `forceLexical` (resolve no provider), `union` (a person's search: the
 * nearest rows and every row holding a word), `projectOnly` (no global rows), `privateText` (never print why an embedding
 * failed).
 */
export async function rankMemories(db, prompt, projectKey, config, options = {}) {
  const text = retrievalQueryText(prompt);
  const tokens = tokenize(text);
  const now = options.now ?? Date.now();
  if (!tokens.length) return { rows: [], minimum: null, sameCosine: null, sig: null, queryVec: null, timing: null };

  const scope = scopeOf(projectKey, config, options.projectOnly === true);
  const vectors = options.vectorIndex ?? SCAN_VECTORS;
  const target = (sig) => ({ sig, scopeSql: scope.sql, scopeParams: scope.params });
  let listing = null;
  let stale = null;
  let aheadMs = null;
  // Reads that do not need the vector. Nothing between here and their use writes `memories`; an error from one is thrown
  // where its value is used. The listing is made only when vectors are held: otherwise it is a full rebuild, which a
  // fast-failing embedding must not pay for.
  const ahead = (sig) => {
    const startedAt = Date.now();
    if (vectors.prepare && vectors.holds?.(sig)) listing = computeAhead(() => vectors.prepare(db, target(sig)));
    stale = computeAhead(() => countStaleVecs(db, sig));
    aheadMs = Date.now() - startedAt;
  };
  const { sig, vec, path, embedMs, error } = options.forceLexical
    ? { sig: null, vec: null, path: 'B-lexical-only' }
    : await promptVector(db, text, config, options, ahead);
  const order = (rows, words, held) => scoreRows(rows, words, now, held).sort((a, b) => (b.score - a.score) || (b.id - a.id));

  if (!vec) {
    const words = tokenize(text, { pairs: true });
    const pool = lexicalPool(db, words, scope);
    // A word no row holds says nothing about which row is better, but it would shrink every row's share until only age ranked.
    const known = words.map((_, t) => t).filter((t) => pool.held.some((has) => has[t]));
    return {
      rows: order(pool.rows, known.map((t) => words[t]), pool.held.map((has) => known.map((t) => has[t]))),
      minimum: null, // every minimum tried on labelled prompts lost more useful rows than it may
      sameCosine: null,
      sig,
      queryVec: null,
      retrievalPath: path,
      timing: error === undefined ? null : { embedMs, aheadMs, embedError: error }
    };
  }

  const startedAt = Date.now();
  const { cosineScores, topIds, pool, cosineMs, listMs, listedAhead } = vectors.query(db, {
    ...target(sig), queryVec: vec, k: POOL_SIZE, ...(listing ? { prepared: replayAhead(listing) } : {})
  });
  const staleVecs = stale ? replayAhead(stale) : countStaleVecs(db, sig);
  const ids = options.union ? [...new Set([...topIds, ...lexicalPool(db, tokens, scope).rows.map((row) => row.id)])] : topIds;
  const rows = order(readRows(db, ids, scope).map((row) => ({ ...row, cosine: cosineScores.get(row.id) ?? 0 })), tokens);
  const calibration = config?.retrieval?.calibration?.[sig];
  return {
    rows,
    minimum: Number.isFinite(calibration?.min_score) ? calibration.min_score : null,
    sameCosine: Number.isFinite(calibration?.same_cosine) ? calibration.same_cosine : null,
    sig,
    queryVec: vec,
    retrievalPath: 'A',
    timing: {
      embedMs,
      aheadMs,
      dbReadMs: Date.now() - startedAt - cosineMs,
      cosineMs,
      ...(Number.isFinite(listMs) ? { listMs, vectorAhead: listedAhead === true } : {}),
      candidatePool: pool,
      retrieval_stale_vecs: staleVecs
    }
  };
}

const vectorsOf = (db, ids, sig) => new Map(db.prepare(
  'SELECT id, embedding FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND embedding_sig = ?'
).all(JSON.stringify([...ids]), sig).map((row) => [row.id, blobToVec(row.embedding)]));

export const scoreOf = (row) => ({ fused: row.score, semantic: row.cosine, lexical: row.lexical });

/**
 * What a prompt gets from a ranking: best first, down to the minimum, never a row in `delivered` (id -> created_at), nor
 * one that says what a chosen or delivered row says. A row written after the delivered one is not skipped for being
 * close to it: that is how a corrected fact looks.
 */
export function selectRanked(db, ranking, { limit, delivered = new Map() }) {
  const { minimum, sameCosine, sig } = ranking;
  const relevant = ranking.rows.filter((row) => minimum === null || row.score >= minimum);
  const candidates = relevant.filter((row) => !delivered.has(row.id));
  const vectors = sameCosine === null || !candidates.length ? null
    : vectorsOf(db, [...candidates.map((row) => row.id), ...delivered.keys()], sig);
  const close = (a, b) => vectors.has(a) && vectors.has(b) && cosineSimilarity(vectors.get(a), vectors.get(b)) >= sameCosine;
  const chosen = [];
  for (const row of candidates) {
    if (chosen.length >= limit) break;
    if (vectors && (chosen.some((other) => close(row.id, other.id))
      || [...delivered].some(([id, createdAt]) => row.created_at <= createdAt && close(row.id, id)))) continue;
    chosen.push(row);
  }
  return { rows: chosen, relevant: relevant.length, repeated: relevant.length - candidates.length };
}

/** A ranking and its selection with nothing delivered yet: the evaluation tools' entry point. */
export async function retrieveMemories(db, prompt, projectKey, config, options = {}) {
  const ranking = await rankMemories(db, prompt, projectKey, config, options);
  const { rows, relevant } = selectRanked(db, ranking, { limit: options.limit ?? promptLimit(config) });
  return {
    ...ranking,
    rows: rows.map((row) => ({ id: row.id, type: row.type, content: row.content, scope: row.scope, score: scoreOf(row) })),
    total: relevant,
    candidates: ranking.rows.length
  };
}

export function promptLimit(config) {
  const limit = Number(config?.inject?.max_per_prompt);
  return Number.isSafeInteger(limit) && limit >= 0 ? limit : 6;
}
