import { hasMaintainedTrigramFts } from './db.mjs';
import { currentVisibleMemoryWhere } from './injectable.mjs';
import { tokenize } from './retrieval.mjs';

/** Words that name no topic; only words of two or more characters reach this list (tokenize drops shorter ones). */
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

const CONTINUATION = /^(?:继续|接着做|再看一下|continue|go on)[.!?。！？]?$/iu;

export const TASK_QUERY_MAX_BYTES = 16 * 1024;
const codeCue = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/g;
const taskAction = /^(?:(?:please\s+)?(?:fix|debug|investigate|check|review|inspect|find|locate|diagnose)(?=\s|$|:(?:\s|$)):?|请?(?:检查|排查|修复|调试|复核|查找|定位))/iu;
const listPrefix = /^(?:[-+*]|\d+[.)])\s+/u;

function taskClauses(text) {
  // Cheap reject before UTF-8 measurement of a potentially huge TUI paste.
  if (text.length > TASK_QUERY_MAX_BYTES || Buffer.byteLength(text) > TASK_QUERY_MAX_BYTES) return null;
  const actions = new Set();
  let fence = '';
  let first = '';
  let last = '';
  const lines = text.split(/\r\n|[\r\n\u{2028}\u{2029}]/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(listPrefix, '');
    if (line.startsWith('>')) continue;
    const delimiter = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2]) fence = '';
      continue;
    }
    // Backticks in an info string make this inline code, not a fence opener.
    if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'))) {
      fence = delimiter[1];
      continue;
    }
    if (!line || /^#{1,6}(?:\s|$)/u.test(line) || CONTINUATION.test(line)) continue;
    if (/^(?:=+|-+)$/u.test(lines[i + 1]?.trim() ?? '')) { i++; continue; }
    if (taskAction.test(line)) {
      const action = line.replace(taskAction, '').trim();
      if (action && !CONTINUATION.test(action)) actions.add(action);
      if (actions.size > 4) return null;
    } else {
      if (!first) first = line;
      last = line;
    }
  }
  // Without an explicit action, the cue is the first and last prose line, where a request is usually stated.
  const cues = actions.size ? [...actions] : first ? [[...new Set([first, last])].join('\n')] : [];
  return cues.map(cue => ({
    identifiers: [...new Set((cue.match(codeCue) ?? []).filter(id => id.length <= 80))].slice(0, 4),
    words: applicableWords(cue.replace(codeCue, ' '))
  }));
}

/** The memories that apply to an Orca run's goal (`export --current-for-run`); null when that cannot be decided. */
export function selectTaskRecall(db, text, projectKey, { asOf } = {}) {
  const clauses = taskClauses(text);
  return clauses === null ? null : selectApplicableMemories(db, { projectKey, clauses, asOf });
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
function selectApplicableMemories(db, { projectKey, clauses, asOf = Date.now() }) {
  if (!clauses.length) return [];
  const limit = 6;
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
        ${runTags}`);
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
    // Rows with evidence, best first; null: not provable within maxVerified.
    const decide = (bound, words, boundaries) => {
      const order = [...bound.keys()].sort((a, b) => bound.get(b) - bound.get(a) || a - b);
      const kept = [];
      let content;
      for (let i = 0; i < order.length; i++) {
        const id = order[i];
        const kth = kept.length >= limit ? kept[limit - 1] : null;
        if (kth && (bound.get(id) < kth.evidence || (bound.get(id) === kth.evidence && id > kth.id))) break;
        if (i >= maxVerified) return null;
        if (i % 64 === 0) content = new Map(bodies.all(JSON.stringify(order.slice(i, i + 64))).map(row => [row.id, row.content]));
        const evidence = evidenceOf(content.get(id), words, boundaries);
        if (!evidence) continue;
        let at = kept.length;
        while (at > 0 && (kept[at - 1].evidence < evidence || (kept[at - 1].evidence === evidence && kept[at - 1].id > id))) at--;
        kept.splice(at, 0, {id, evidence});
      }
      return kept.slice(0, limit).map(item => item.id);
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
        if (exact.length) { lanes.push(exact); continue; }
      }
      if (words.length < 2) continue; // One term cannot meet the ordinary evidence gate.
      const {wordHits} = hitsOf([], words);
      const bound = new Map(eligible([...wordHits].filter(([, n]) => n >= 2).map(([id]) => id)).map(id => [id, wordHits.get(id)]));
      const lexical = decide(bound, words);
      if (lexical === null) return null;
      lanes.push(lexical);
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
    return db.prepare(`SELECT m.project_key,m.pinned,m.source,m.trust_score,m.tags,m.created_at,m.updated_at,m.id,m.scope,m.type,m.content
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

/** The words a clause is matched by; interior dots are kept, trailing ones are not. */
function applicableWords(text) {
  const terms = [...new Set(applicableTokens(text))].filter(word => !STOP_WORDS.has(word));
  const long = terms.filter(word => [...word].length >= 3).slice(0, 8);
  const short = terms.filter(isShortHan).slice(0, 2);
  return [...long, ...short];
}
