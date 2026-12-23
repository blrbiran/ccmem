import test from 'node:test';
import assert from 'node:assert/strict';

// #746 (transcript cursor spec rev4 R4.1, rev5 R5.1/R5.3/R5.4): extraction input is the user's prompts plus the agent's
// prose, nothing else. `conversationText` is the one function that turns a transcript entry into extraction text. Each
// fixture below copies the STRUCTURE of an entry Claude Code really writes (field names and nesting measured on local
// transcripts; the text is invented). Everything that is not the user talking or the agent's prose must come back null:
// tool output is one-off evidence and the main source of noise and secret leakage, hook context is the host's, and
// ccmem's own injected text would let the summarizer re-learn its own output.
const { conversationText, CCMEM_MARKERS, startsWithCcmemMarker, stripClosedBlocks, personWords } =
  await import('../../scripts/lib/transcripts/conversation.mjs');

const USER = 'Always run the release script with --dry-run first.';
const PROSE = 'Understood: the release script now runs a dry run first.';

const user = (content, extra = {}) => ({ type: 'user', uuid: 'u', message: { role: 'user', content }, ...extra });
const assistant = (content, extra = {}) => ({ type: 'assistant', uuid: 'a', message: { role: 'assistant', content }, ...extra });
const queued = (attachment, extra = {}) => ({
  type: 'attachment',
  uuid: 'q',
  isSidechain: false,
  attachment: { type: 'queued_command', prompt: USER, commandMode: 'prompt', origin: { kind: 'human' }, ...attachment },
  renderedRole: 'system',
  ...extra
});

const CASES = [
  // --- conversation that must come through ---
  ['user string prompt', user(USER), { role: 'user', text: USER }],
  ['user text parts', user([{ type: 'text', text: USER }]), { role: 'user', text: USER }],
  ['user prompt from a human origin', user(USER, { origin: { kind: 'human' } }), { role: 'user', text: USER }],
  ['assistant prose only; tool_use and thinking dropped', assistant([
    { type: 'thinking', thinking: 'SECRET-THINKING' },
    { type: 'text', text: PROSE },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo TOOL-INPUT' } }
  ]), { role: 'assistant', text: PROSE }],
  // R5.1 (B1): a prompt typed while the agent works is recorded only as this attachment.
  ['queued human prompt attachment', queued({}), { role: 'user', text: USER }],
  // rule 4: closed reminders and private spans are removed; an unclosed opener is the user's own words.
  ['closed reminder inside user text is removed', user(`<system-reminder>\nHOOK-CONTEXT\n</system-reminder>\n${USER}`), { role: 'user', text: USER }],
  ['private span removed', user(`${USER} <private>PRIVATE-TOKEN</private>`), { role: 'user', text: USER }],
  ['unclosed reminder opener is kept', user(`I typed <system-reminder by hand. ${USER}`), { role: 'user', text: `I typed <system-reminder by hand. ${USER}` }],
  // R5.4 (S2): a prompt that quotes ccmem output mid-text is the user talking.
  ['ccmem marker mid-text is kept', user(`Why did it print === ccmem: stable context === here? ${USER}`),
    { role: 'user', text: `Why did it print === ccmem: stable context === here? ${USER}` }],
  // R5.3: a slash command keeps only its arguments.
  ['slash command keeps only args', user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>check the cursor migration</command-args>'),
    { role: 'user', text: 'check the cursor migration' }],

  // --- never conversation ---
  ['api-request-blob', { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: USER }] } }, null],
  ['api-request-blob system item', { type: 'api-request-blob', message: { role: 'system', content: 'PostToolUse hook additional context' } }, null],
  ['attachment hook context', { type: 'attachment', attachment: { type: 'hook_additional_context', content: ['HOOK'] } }, null],
  ['queued attachment from a peer agent', queued({ origin: { kind: 'peer', from: 'x' } }), null],
  ['queued task-notification attachment', queued({ commandMode: 'task-notification', origin: { kind: 'task-notification' } }), null],
  // N2: a meta queued attachment is not the human typing.
  ['queued attachment with isMeta', queued({ isMeta: true }), null],
  ['queued attachment on a sidechain', queued({}, { isSidechain: true }), null],
  ['system entry', { type: 'system', message: { role: 'system', content: USER } }, null],
  ['summary entry', { type: 'summary', summary: USER }, null],
  ['role mismatch', { type: 'user', message: { role: 'assistant', content: USER } }, null],
  ['user tool_result part', user([{ type: 'tool_result', tool_use_id: 't1', content: 'TOOL-OUTPUT' }]), null],
  ['user tool_result with toolUseResult', user([{ type: 'text', text: 'TOOL-OUTPUT' }], { toolUseResult: { stdout: 'x' } }), null],
  ['isMeta user', user(USER, { isMeta: true }), null],
  ['isCompactSummary user', user(USER, { isCompactSummary: true }), null],
  ['isSidechain assistant', assistant([{ type: 'text', text: PROSE }], { isSidechain: true }), null],
  ['peer-origin user', user(USER, { origin: { kind: 'peer', from: 'agent' } }), null],
  ['task-notification-origin user', user(USER, { origin: { kind: 'task-notification' } }), null],
  ['plugin-origin user', user(USER, { origin: { kind: 'plugin' } }), null],
  ['local-command-stdout', user('<local-command-stdout>DONE</local-command-stdout>'), null],
  ['local-command-stderr', user('<local-command-stderr>ERR</local-command-stderr>'), null],
  ['task-notification text', user('<task-notification>\n<task-id>1</task-id></task-notification>'), null],
  ['bash-input', user('<bash-input>ls</bash-input>'), null],
  ['bash-stdout', user('<bash-stdout>file</bash-stdout><bash-stderr></bash-stderr>'), null],
  ['bash-stderr', user('<bash-stderr>boom</bash-stderr>'), null],
  ['request interrupted', user([{ type: 'text', text: '[Request interrupted by user]' }]), null],
  ['request interrupted for tool use', user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]), null],
  ['api error assistant', assistant([{ type: 'text', text: 'API Error: 529 overloaded' }], { isApiErrorMessage: true }), null],
  ['assistant tool_use only', assistant([{ type: 'tool_use', id: 't', name: 'Read', input: {} }]), null],
  ['reminder-only user entry', user('<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>'), null],
  // rule 5 / R5.4: ccmem's own injected text, first after the strip.
  ['user entry starting with a ccmem marker', user('=== ccmem: retrieved for current prompt ===\n[m1] rule'), null],
  ['ccmem marker after a stripped reminder', user('<system-reminder>x</system-reminder>\n## ccmem context\n- m1'), null],
  ['slash command with no args', user('<command-name>/clear</command-name>\n<command-args></command-args>'), null]
];

for (const [name, entry, expected] of CASES) {
  test(`conversationText (claude-code): ${name}`, () => {
    assert.deepEqual(conversationText(entry, 'claude-code'), expected);
  });
}

test('conversationText: the agent argument defaults to claude-code', () => {
  assert.deepEqual(conversationText(user(USER)), { role: 'user', text: USER });
  assert.equal(conversationText({ type: 'api-request-blob', message: { role: 'user', content: USER } }), null);
});

test('conversationText (codex/omp/pi): normalized entries pass through the same strip; tools stay out', () => {
  for (const agent of ['codex', 'omp', 'pi']) {
    assert.deepEqual(conversationText({ type: 'user', message: { content: USER } }, agent), { role: 'user', text: USER });
    assert.deepEqual(conversationText({ type: 'assistant', message: { content: `${PROSE}<private>P</private>` } }, agent),
      { role: 'assistant', text: PROSE });
    assert.equal(conversationText({ type: 'tool', message: { content: '' } }, agent), null);
    assert.equal(conversationText({ type: 'user', message: { content: '=== ccmem: stable context ===\nx' } }, agent), null);
    assert.equal(conversationText({ type: 'user', message: { content: '  ' } }, agent), null);
  }
});

test('helpers: markers are one shared list; start-of-text only; closed blocks only', () => {
  assert.ok(CCMEM_MARKERS.includes('=== ccmem: '));
  assert.equal(startsWithCcmemMarker('  ## ccmem context\nx'), true);
  assert.equal(startsWithCcmemMarker('see ## ccmem context'), false);
  assert.equal(stripClosedBlocks('a<private>b</private>c<system-reminder>d</system-reminder>e<private>f'), 'ace<private>f');
});

test('codex and omp parsers drop a ccmem marker only at the start of user text (R5.4)', async () => {
  const { normalizeCodexLine } = await import('../../scripts/lib/transcripts/codex.mjs');
  const { normalizeOmpEntry } = await import('../../scripts/lib/transcripts/omp.mjs');
  const codexUser = (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const quoted = `Why does it print === ccmem: here? ${USER}`;
  assert.deepEqual(normalizeCodexLine(codexUser(quoted)), { type: 'user', message: { content: quoted } });
  assert.equal(normalizeCodexLine(codexUser('=== ccmem: stable context ===\nx')), null);
  const ompUser = (content) => ({ type: 'message', id: 'm', message: { role: 'user', content } });
  assert.deepEqual(normalizeOmpEntry(ompUser(quoted)), { type: 'user', message: { content: quoted } });
  assert.equal(normalizeOmpEntry(ompUser('## ccmem context\n- x')), null);
});

// The prompt hook gets only the text, no `origin`, so what another writer sends is told apart by how it opens.
for (const [name, text] of [
  ['a background task', '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'],
  ['a background task inside the host envelope', '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is automated.\n\n<task-notification>\n</task-notification>'],
  ['an agent', '<agent-message from="a1">\nThe review is done\n</agent-message>'],
  ['an agent, host wording', 'Another Claude session sent a message:\n<agent-message from="a1">\nThe review is done'],
  ['an agent, mid-turn', 'Another Claude session sent a message while you were working:\nThe review is done'],
  ['a plugin', 'The cafe plugin sent a message:\n[cafe order]'],
  ['a reminder and nothing else', '<system-reminder>context</system-reminder>'],
  ['nothing', '']
]) test(`personWords: ${name} is not a person`, () => assert.equal(personWords(text), null));

for (const [name, text, expected] of [
  ['pasted text', '<pasted_content id="1">\nfix this\n</pasted_content>', '<pasted_content id="1">\nfix this\n</pasted_content>'],
  ['words about a notice', 'why did <task-notification> arrive twice?', 'why did <task-notification> arrive twice?'],
  ['words about a command tag', 'what does <command-name> mean here?', 'what does <command-name> mean here?'],
  ['words about an agent', 'Did another Claude session sent a message: yes or no?', 'Did another Claude session sent a message: yes or no?'],
  ['words beside a reminder', '<system-reminder>context</system-reminder>\nrun the linter', 'run the linter']
]) test(`personWords: ${name}`, () => assert.equal(personWords(text), expected));
