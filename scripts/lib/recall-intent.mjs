import { retrieveExactIdentifier, retrieveMemories } from './retrieval.mjs';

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
