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

const codeCue = /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+\b/g;

function edgeLines(text) {
  const firstBreak = text.indexOf('\n');
  const lastBreak = text.lastIndexOf('\n');
  const first = firstBreak < 0 ? text : text.slice(0,firstBreak);
  const last = text.slice(lastBreak + 1);
  return [...new Set([first,last].filter(line => line.length <= 2000).map(line => line.trim()).filter(Boolean))];
}

export function selectTaskRecall(db, text, projectKey, { forRun, asOf } = {}) {
  const cues = edgeLines(text.trim()).filter(line => forRun || REQUEST.test(line)).join('\n');
  const identifiers = [...new Set((cues.match(codeCue) ?? []).filter(id => id.length <= 80))].slice(0,4);
  const words = forRun ? applicableWords(cues.replace(codeCue,' ')) : [];
  return selectApplicableMemories(db,{projectKey,identifiers,words,forRun,asOf});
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
