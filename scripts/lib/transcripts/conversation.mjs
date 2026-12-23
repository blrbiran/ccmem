// #746 (transcript cursor spec rev4 R4.1, rev5 R5.1/R5.3/R5.4): extraction input is the user's prompts plus the
// agent's prose, nothing else. `conversationText` is the only function that turns a transcript entry into extraction
// text; the summarize chunk, its minimum check, its context tail and the seed walk all read through it.
// Tool calls and results, thinking, hook context and every attachment other than a queued human prompt stay out:
// durable knowledge is stated by the user or in the agent's prose, while tool output is one-off evidence and the main
// source of noise and secret leakage (owner ruling 2026-12-19).

// ccmem's own injected text. Re-reading it would let the summarizer re-learn its own output (the recall loop, see
// tests/unit/v013-recall-loop.test.mjs). One list for every host's parser.
export const CCMEM_MARKERS = [
  '## ccmem context',
  '=== ccmem: ',
  '<!-- ccmem: no relevant memories -->'
];

// R5.3: user text whose remainder (after the closed-block strip) starts with one of these is not the user talking: the
// harness, or (2026-12-24) another agent or a plugin. A transcript entry also names its writer in `origin`; the prompt hook
// is given the text alone, so the openings are the rule both share.
export const NON_CONVERSATION_PREFIXES = [
  '[SYSTEM NOTIFICATION - NOT USER INPUT]',
  '<task-notification>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>',
  '<agent-message'
];
const SENT_BY_ANOTHER = /^(?:Another Claude session|The \S+ plugin) sent a message(?: while you were working)?:/;

const INTERRUPTED = '[Request interrupted by user';
// Only a block with its closing tag is removed: an unclosed opener is kept verbatim, so a user who writes the words
// is not cut.
const CLOSED_BLOCKS = /<system-reminder>[\s\S]*?<\/system-reminder>|<private>[\s\S]*?<\/private>/g;
const COMMAND = /^<command-(?:name|message)>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/** The text with every closed `<system-reminder>` and `<private>` block removed. */
export function stripClosedBlocks(text) {
  return String(text ?? '').replace(CLOSED_BLOCKS, '');
}

/** R5.4: whether the text (already stripped) starts with ccmem's own injected text. */
export function startsWithCcmemMarker(text) {
  const head = String(text ?? '').trimStart();
  return CCMEM_MARKERS.some((marker) => head.startsWith(marker));
}

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function hasToolResult(content) {
  return Array.isArray(content) && content.some((part) => part?.type === 'tool_result');
}

/**
 * The words a person wrote in `raw`, or null when somebody else wrote it. The one answer to "is this the user talking?":
 * extraction reads it for every host (rules 4-5 and R5.3's text rules), and the prompt hook recalls only for these words.
 */
export function personWords(raw) {
  let text = stripClosedBlocks(raw).trim();
  if (COMMAND.test(text)) {
    // A slash command: only its arguments are the user's words.
    text = (COMMAND_ARGS.exec(text)?.[1] ?? '').trim();
  }
  if (!text || startsWithCcmemMarker(text) || text.startsWith(INTERRUPTED)) return null;
  if (SENT_BY_ANOTHER.test(text) || NON_CONVERSATION_PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  return text;
}

function finishUser(raw) {
  const text = personWords(raw);
  return text === null ? null : { role: 'user', text };
}

function finishAssistant(raw) {
  const text = stripClosedBlocks(raw).trim();
  return text ? { role: 'assistant', text } : null;
}

// R5.1/N2: a prompt the user typed while the agent was working is recorded only as this attachment.
function queuedHumanPrompt(entry) {
  const attachment = entry.attachment;
  if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'prompt') return null;
  if (attachment.origin?.kind !== 'human' || attachment.isMeta || entry.isSidechain || entry.isMeta) return null;
  return finishUser(textParts(attachment.prompt));
}

function claudeCodeText(entry) {
  if (entry.type === 'attachment') return queuedHumanPrompt(entry);
  // Rule 1: only user/assistant entries whose message role agrees; api-request-blob, system, summary and every other
  // type carry the host's context, not the conversation.
  if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.message?.role !== entry.type) return null;
  // Rule 2.
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.toolUseResult !== undefined) return null;
  const content = entry.message.content;
  if (entry.type === 'assistant') {
    if (entry.isApiErrorMessage) return null;
    // Rule 3: text parts only -- no tool_use, no thinking.
    return finishAssistant(textParts(content));
  }
  // R5.3: only a human (or unattributed, older) user entry is the user talking; peer is another agent.
  if (entry.origin !== undefined && entry.origin?.kind !== 'human') return null;
  if (hasToolResult(content)) return null;
  return finishUser(textParts(content));
}

function normalizedText(entry) {
  // Codex and omp/pi normalizers already emit only user/assistant prose ('tool' entries carry no text).
  const text = typeof entry.message?.content === 'string' ? entry.message.content : '';
  if (entry.type === 'user') return finishUser(text);
  if (entry.type === 'assistant') return finishAssistant(text);
  return null;
}

/**
 * The extraction text of one transcript entry, or null when the entry is not conversation.
 * `entry` is a raw Claude Code line, or the normalized `{ type, message: { content } }` entry of the codex/omp/pi
 * parsers. Returns `{ role: 'user'|'assistant', text }`.
 */
export function conversationText(entry, agent = 'claude-code') {
  if (!entry || typeof entry !== 'object') return null;
  return agent === 'claude-code' ? claudeCodeText(entry) : normalizedText(entry);
}
