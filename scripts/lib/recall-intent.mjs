import { applicableWords, retrieveExactIdentifier, retrieveMemories, selectApplicableMemories } from './retrieval.mjs';

const CONTINUATION = /^(?:继续|接着做|再看一下|continue|go on)[.!?。！？]?$/iu;
const REQUEST = /^(?:please\s+)?(?:fix|debug|investigate|check|review)\b|^(?:请)?(?:检查|排查|修复|调试|复核)/iu;

export function planRecallIntent(prompt, priorPrompt) {
  if (prompt.length <= 32 && typeof priorPrompt === 'string' && CONTINUATION.test(prompt.trim())) {
    const prior = priorPrompt.slice(0, 2000).trim();
    if (prior && !CONTINUATION.test(prior)) return { text: prior, exact: false };
  }
  if (prompt.length <= 2000) return null;
  const tail = prompt.slice(-512).trimEnd();
  const previousLine = tail.lastIndexOf('\n');
  // Require a complete, explicitly actionable final line beyond the normal head.
  if (previousLine === -1 || prompt.length - Math.min(prompt.length, 512) + previousLine + 1 < 2000) return null;
  const line = tail.slice(previousLine + 1).trim();
  if (!REQUEST.test(line)) return null;
  const ids = [...new Set(line.match(/\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/g) ?? [])];
  return ids.length === 1 && ids[0].length <= 80 ? { text: ids[0], exact: true } : null;
}

/** A late identifier never changes the string sent to embedding. No prior text is read by the live hook. */
export async function retrieveWithIntent(db, prompt, projectKey, config, options, priorPrompt) {
  const plan = planRecallIntent(prompt, priorPrompt);
  if (plan?.exact) {
    const hit = retrieveExactIdentifier(db, plan.text, projectKey, config);
    if (hit) return hit;
  } else if (plan) {
    return retrieveMemories(db, plan.text, projectKey, config, { forceLexical: true, relevanceFloor: true });
  }
  return retrieveMemories(db, prompt, projectKey, config, options);
}

export const TASK_QUERY_MAX_BYTES = 16 * 1024;
const codeCue = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/g;
const taskAction = /^(?:(?:please\s+)?(?:fix|debug|investigate|check|review|inspect|find|locate|diagnose)(?=\s|$|:(?:\s|$)):?|请?(?:检查|排查|修复|调试|复核|查找|定位))/iu;
const listPrefix = /^(?:[-+*]|\d+[.)])\s+/u;

function taskClauses(text, forRun, replacement) {
  // Cheap reject before UTF-8 measurement of a potentially huge TUI paste.
  if (text.length > TASK_QUERY_MAX_BYTES || Buffer.byteLength(text) > TASK_QUERY_MAX_BYTES) return null;
  const actions = new Set();
  let fence = '';
  let first = '';
  let last = '';
  const lines = text.split(/\r\n|[\r\n\u{2028}\u{2029}]/u);
  for (let i = 0; i < lines.length; i++) {
    if (replacement && /^(?: {4}| {0,3}\t)/u.test(lines[i])) continue;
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
    if (replacement && /^["'“‘「『`]/u.test(line)) continue;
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
  // Without an explicit action, the cue is the first and last prose line -- where a request is usually stated -- for an
  // Orca run and for interactive replacement alike. Replacement used to accept a single prose line only, so every
  // multi-line prompt selected nothing (2026-12-18 eval: 15 of 15 multi-line hook cases empty).
  const fallback = (forRun || replacement) && first ? [[...new Set([first, last])].join('\n')] : [];
  const cues = actions.size ? [...actions] : fallback;
  return cues.map(cue => ({
    identifiers: [...new Set((cue.match(codeCue) ?? []).filter(id => id.length <= 80))].slice(0, 4),
    words: applicableWords(cue.replace(codeCue, ' '))
  }));
}

export function selectTaskRecall(db, text, projectKey, { forRun, asOf, replacement = false, limit, excludeIds } = {}) {
  const clauses = taskClauses(text, forRun, replacement);
  return clauses === null ? null : selectApplicableMemories(db, {projectKey, clauses, forRun, asOf, limit, excludeIds});
}

export function augmentApplicableRecall(db, text, projectKey, config, retrieval) {
  if (config.retrieval?.applicable?.enabled !== true || retrieval.retrievalPath === 'B-lexical-exact') return retrieval.rows;
  try {
    const row = selectTaskRecall(db,text,projectKey,{forRun:false})?.[0];
    if (row && !retrieval.rows.some(existing => existing.id === row.id)) {
      const { id, type, content, scope } = row;
      return [{id,type,content,scope}, ...retrieval.rows];
    }
  } catch {
    // A mismatched or busy store may not support this optional read. Never log prompt material.
    process.stderr.write('ccmem: applicable memory read unavailable\n');
  }
  return retrieval.rows;
}
