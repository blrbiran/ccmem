import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Write-time convergence spec 2026-12-18 §1.3/§8, owner ruling Q4 (2026-12-18): extraction kept re-learning the host's
// own instruction files -- 15 of 30 sampled duplicate skips restated the user's global CLAUDE.md, and 51 injectable rows
// restate three of its instructions. Claude Code puts CLAUDE.md / AGENTS.md / auto-memory content into the transcript
// inside <system-reminder> blocks (today in `api-request-blob` entries, earlier in user entries); the summarizer read
// them as conversation. The Codex parser already drops Codex's injected AGENTS.md (transcripts/codex.mjs). These tests
// drive the real summarize task against a fake `claude` that records its prompt.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-host-instructions-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
  embedding: { enabled: false },
  summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } },
  llm: { backend: 'claude', backend_order: ['claude'], failover_on_unhealthy: false, commands: { codex: '/usr/bin/false', omp: '/usr/bin/false' } }
}));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const FAKE = path.join(dataRoot, 'fake-claude.cjs');
const RECORD = path.join(dataRoot, 'fake-record.json');
writeFileSync(FAKE, `
const fs = require('node:fs');
fs.writeFileSync(process.env.CCMEM_FAKE_RECORD, JSON.stringify({ stdin: fs.readFileSync(0, 'utf8') }));
process.stdout.write(JSON.stringify({ type: 'result', structured_output: { synthesized: [] } }));
`);
process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([FAKE]);
process.env.CCMEM_FAKE_RECORD = RECORD;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const db = openDb();
test.after(() => db.close());

const USER_TEXT = 'Please make the release script verify the tag before it publishes anything.';
const ASSISTANT_TEXT = 'Done: the release script now refuses to publish without a verified tag.';
const GLOBAL_RULE = 'NEVER delete, overwrite, or modify user data without explicit confirmation.';
const PROJECT_RULE = 'Every patch set uses npm test, the affected gate.';
const MEMORY_LINE = 'Release path: backup, release build/use, panel restart.';
const HOOK_CONTEXT = 'PostToolUse:Bash hook additional context: build finished in 12 s';

// Today's shape: the request blob carries the instruction files and the auto-memory, each in its own reminder, next
// to other reminders that are not instruction files.
const blob = {
  type: 'api-request-blob',
  message: {
    content: [
      { type: 'text', text: `<system-reminder>\n${HOOK_CONTEXT}\n</system-reminder>` },
      {
        type: 'text',
        text: '<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions.\n\n' +
          `Contents of /home/u/.claude/CLAUDE.md (user's private global instructions for all projects):\n\n${GLOBAL_RULE}\n\n` +
          `Contents of /repo/AGENTS.md (project instructions, checked into the codebase):\n\n${PROJECT_RULE}\n</system-reminder>\n` +
          `<system-reminder>\nAuto-memory is shown below.\n\nContents of /home/u/.claude/projects/x/memory/MEMORY.md (user's auto-memory, persists across conversations):\n\n- ${MEMORY_LINE}\n</system-reminder>`
      },
      { type: 'text', text: USER_TEXT }
    ]
  }
};
// The earlier shape: a user entry whose string content opens with the claudeMd context reminder.
const legacy = {
  type: 'user',
  message: {
    role: 'user',
    content: '<system-reminder>\nAs you answer the user\'s questions, you can use the following context:\n# claudeMd\n' +
      `Codebase and user instructions are shown below.\n\n${GLOBAL_RULE}\n</system-reminder>\n${USER_TEXT}`
  }
};

let seq = 0;
async function promptFor(entries, agent = 'claude-code') {
  seq += 1;
  const sessionId = `s-host-${seq}`;
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  db.prepare(
    `INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at)
     VALUES (?, 'demo/repo', 0, 3, 0, ?, ?)`
  ).run(sessionId, entries.length, Date.now());
  rmSync(RECORD, { force: true });
  const taskId = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'running')`
  ).run(JSON.stringify({
    session_id: sessionId, transcript_path: transcriptPath, last_message_seq: entries.length,
    snapshot_observed_at: Date.now(), agent, origin_agent: agent
  }), Date.now(), Date.now()).lastInsertRowid);
  await runSummarizePending(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  return JSON.parse(readFileSync(RECORD, 'utf8')).stdin;
}

const assistant = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ASSISTANT_TEXT }] } };
const prompt0 = { type: 'user', message: { role: 'user', content: USER_TEXT } };

const occurrences = (haystack, needle) => haystack.split(needle).length - 1;

test('Q4/#746: the request blob (instruction files, auto-memory, hook context) never reaches the prompt; the conversation does, once', async () => {
  // Claude Code writes the user's prompt as its own user entry; the blob carries a copy of it next to the host context.
  const prompt = await promptFor([blob, prompt0, assistant]);
  // mutation: let api-request-blob through conversationText -> the instruction texts and the hook context are in the prompt
  for (const leak of [GLOBAL_RULE, PROJECT_RULE, MEMORY_LINE, 'Codebase and user instructions', 'Auto-memory is shown below']) {
    assert.equal(prompt.includes(leak), false, `leaked: ${leak}`);
  }
  // #746 (rev4 R4.1, owner ruling 2026-12-19): hook context is not conversation -- the earlier rule kept it.
  assert.equal(prompt.includes(HOOK_CONTEXT), false);
  assert.equal(occurrences(prompt, USER_TEXT), 1, 'the blob copy of the prompt is not counted');
  assert.ok(prompt.includes(ASSISTANT_TEXT));
});

test('Q4: the earlier claudeMd reminder in a user entry is dropped too, and the user text after it is kept', async () => {
  const prompt = await promptFor([legacy, assistant]);
  // mutation: drop the "As you answer..." marker -> GLOBAL_RULE is in the prompt
  assert.equal(prompt.includes(GLOBAL_RULE), false);
  assert.equal(prompt.includes('# claudeMd'), false);
  assert.ok(prompt.includes(`user: ${USER_TEXT}`));
});

test('Q4: a user who writes about CLAUDE.md in their own words is still extracted from', async () => {
  const own = 'Codebase and user instructions are shown below is the header Claude Code uses; keep CLAUDE.md short.';
  const prompt = await promptFor([{ type: 'user', message: { role: 'user', content: own } }, assistant]);
  // Only a reminder block is host context; the same words outside one are the user talking.
  assert.ok(prompt.includes(own));
});
