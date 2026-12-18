// Claude Code transcripts are read raw (transcript.mjs keeps their entries unchanged, so entry counts line up with the
// Stop hook's). Claude Code puts the host's instruction files -- CLAUDE.md, AGENTS.md imported by it, and the
// auto-memory MEMORY.md -- into the transcript inside <system-reminder> blocks (today in `api-request-blob` entries,
// earlier at the head of a user entry). They are not the user talking, and summarizing them re-learns the instruction
// files as "memories" (write-time convergence spec 2026-12-18 §1.3/§8, owner ruling Q4). This is the Claude Code
// counterpart of the Codex parser's INJECTED_USER_PREFIXES (transcripts/codex.mjs).

// The opening line of each instruction-file reminder Claude Code writes. Any other reminder (hook context, tool
// results, attribution) is left alone: only instruction files are in scope.
const HOST_INSTRUCTION_OPENINGS = [
  'Codebase and user instructions are shown below',
  "As you answer the user's questions, you can use the following context",
  'Auto-memory is shown below'
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A block runs to its closing tag; one cut off without a close runs to the end of the text.
const HOST_INSTRUCTION_BLOCK = new RegExp(
  `<system-reminder>\\s*(?:${HOST_INSTRUCTION_OPENINGS.map(escapeRegExp).join('|')})[\\s\\S]*?(?:</system-reminder>|$)`,
  'g'
);

/** The text with every host instruction-file reminder removed. */
export function stripHostInstructions(text) {
  return String(text ?? '').replace(HOST_INSTRUCTION_BLOCK, '');
}
