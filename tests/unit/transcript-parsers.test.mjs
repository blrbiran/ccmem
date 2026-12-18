import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Codex and oh-my-pi sessions must feed the same summarizer and feedback
// learning that Claude Code transcripts feed. Each agent writes a different
// file format; one parser per agent turns it into the entry shape everything
// downstream already reads. These tests pin what each parser keeps and drops,
// because a parser that lets injected context through turns AGENTS.md, the
// environment block or ccmem's own output into "memories".
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-transcript-parsers-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { parseTranscript, parseTranscriptWindow, parseTranscriptByteRange, countTranscriptLines, computeSessionStats, scanTranscript } = await import('../../scripts/lib/transcript.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');
const { handleStop } = await import('../../scripts/handlers/stop.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/transcripts');
const CODEX_FIXTURE = path.join(FIXTURES, 'codex-rollout.jsonl');
const OMP_FIXTURE = path.join(FIXTURES, 'omp-session.jsonl');

const user = (content) => ({ type: 'user', message: { content } });
const assistant = (content) => ({ type: 'assistant', message: { content } });
const tool = () => ({ type: 'tool', message: { content: '' } });

const CODEX_EXPECTED = [
  user('Please switch the build to pnpm.'),
  tool(),
  tool(),
  assistant('Switched the build to pnpm and regenerated the lockfile.'),
  user('Thanks. Always use pnpm in this repository.'),
  assistant('Noted: \npnpm from now on.')
];

const OMP_EXPECTED = [
  user('How should the config file be formatted?'),
  assistant('Let me check what the loader reads.'),
  tool(),
  user('Use JSON; it is what the loader reads.'),
  assistant('Switched the config to JSON.')
];

// A Claude Code transcript in the shapes it really writes, including a
// tool_result and a non-conversation line.
const CLAUDE_LINES = [
  { type: 'summary', summary: 'fixture summary', leafUuid: 'u0' },
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Please switch the build to pnpm.' } },
  { type: 'assistant', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'Switched.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', uuid: 'u3', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }
];

function writeTemp(name, text) {
  const file = path.join(dataRoot, name);
  writeFileSync(file, text, 'utf8');
  return file;
}

function withDb(fn) {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function withDbAsync(fn) {
  const db = openDb();
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

test('transcript window omits the large prefix and keeps the last complete assistant entry within its byte limit', () => {
  const maxBytes = 2 * 1024 * 1024;
  const prefix = `${JSON.stringify({ type: 'user', message: { content: 'old' } })}\n`;
  const filler = `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(512) } })}\n`;
  const finalAssistant = { type: 'assistant', message: { content: 'latest reply' } };
  const text = prefix.repeat(1000) + filler.repeat(5000) + `${JSON.stringify(finalAssistant)}\n`;
  const file = writeTemp('large-window.jsonl', text);
  const window = parseTranscriptWindow(file, 'claude-code', maxBytes);
  assert.equal(window.entries.at(-1)?.message?.content, 'latest reply');
  assert.equal(window.entries.some((entry) => entry.message?.content === 'old'), false);
  assert.ok(window.endByte - window.startByte <= maxBytes);
  assert.equal(window.endByte, Buffer.byteLength(text));
});

const JSONL_NEWLINE = String.fromCharCode(10);

function instrumentFs(overrides = {}) {
  const reads = [];
  const fileSystem = {
    ...fs,
    readSync(fd, buffer, offset, length, position) {
      reads.push({ length, position });
      return fs.readSync(fd, buffer, offset, length, position);
    },
    ...overrides
  };
  return { fileSystem, reads };
}

test('transcript window physically reads at most the default 2 MiB from the positioned tail', () => {
  const limit = 2 * 1024 * 1024;
  const file = writeTemp('default-window-limit.jsonl', `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(limit + 100) } })}${JSONL_NEWLINE}`);
  const fileSize = fs.statSync(file).size;
  const { fileSystem, reads } = instrumentFs();
  parseTranscriptWindow(file, 'claude-code', undefined, fileSystem);
  assert.deepEqual(reads, [{ length: limit, position: fileSize - limit }]);
});

test('transcript window handles an exact-cap file without dropping its first record', () => {
  const limit = 2 * 1024 * 1024;
  const last = `${JSON.stringify({ type: 'assistant', message: { content: 'cap reply' } })}${JSONL_NEWLINE}`;
  const text = `${'x'.repeat(limit - Buffer.byteLength(last) - 1)}${JSONL_NEWLINE}${last}`;
  const file = writeTemp(`exact-window-limit-${process.pid}-${Date.now()}.jsonl`, text);
  const { fileSystem, reads } = instrumentFs();
  const window = parseTranscriptWindow(file, 'claude-code', limit, fileSystem);
  assert.deepEqual(reads, [{ length: limit, position: 0 }]);
  assert.equal(window.endByte, limit);
  assert.equal(window.entries.at(-1)?.message?.content, 'cap reply');
});

test('transcript window safely skips a UTF-8 code point split at the byte boundary', () => {
  const prefix = `${JSON.stringify({ type: 'user', message: { content: '🙂'.repeat(40) } })}${JSONL_NEWLINE}`;
  const latest = `${JSON.stringify({ type: 'assistant', message: { content: 'unicode tail' } })}${JSONL_NEWLINE}`;
  const file = writeTemp('utf8-window-boundary.jsonl', prefix + latest);
  const window = parseTranscriptWindow(file, 'claude-code', 64);
  assert.equal(window.entries.at(-1)?.message?.content, 'unicode tail');
  assert.equal(window.entries.some((entry) => entry.message?.content?.includes('🙂')), false);
});

test('oversized transcript window and replay both omit a valid unterminated final record', () => {
  const prefix = `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(2 * 1024 * 1024) } })}${JSONL_NEWLINE}`;
  const complete = `${JSON.stringify({ type: 'assistant', message: { content: 'complete reply' } })}${JSONL_NEWLINE}`;
  const unterminated = JSON.stringify({ type: 'assistant', message: { content: 'valid but unterminated' } });
  const file = writeTemp('incomplete-window-tail.jsonl', prefix + complete + unterminated);
  const window = parseTranscriptWindow(file);
  assert.equal(window.entries.at(-1)?.message?.content, 'complete reply');
  assert.equal(window.entries.some((entry) => entry.message?.content === 'valid but unterminated'), false);
  assert.equal(window.completeLinesOnly, true);
  assert.equal(window.complete, true);
  assert.deepEqual(
    parseTranscriptByteRange(file, 'claude-code', window.startByte, window.endByte, window.completeLinesOnly),
    window.entries
  );
});

test('requested transcript window limits above the default are capped at 2 MiB', () => {
  const limit = 2 * 1024 * 1024;
  const file = writeTemp('requested-large-window.jsonl', `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(limit + 100) } })}${JSONL_NEWLINE}`);
  const fileSize = fs.statSync(file).size;
  const { fileSystem, reads } = instrumentFs();
  parseTranscriptWindow(file, 'claude-code', limit * 4, fileSystem);
  assert.deepEqual(reads, [{ length: limit, position: fileSize - limit }]);
});

test('transcript window treats an open-time ENOENT as an empty snapshot', () => {
  let opened = false;
  const { fileSystem } = instrumentFs({
    openSync() { opened = true; const error = new Error('gone'); error.code = 'ENOENT'; throw error; }
  });
  assert.deepEqual(parseTranscriptWindow('/disappeared.jsonl', 'claude-code', undefined, fileSystem), {
    entries: [], startByte: 0, endByte: 0, completeLinesOnly: false, complete: false
  });
  assert.equal(opened, true);
});

test('a short transcript window read is incomplete even if the file later regrows', () => {
  const original = `${JSON.stringify({ type: 'assistant', message: { content: 'short' } })}${JSONL_NEWLINE}`;
  const file = writeTemp('short-window-read.jsonl', original);
  const { fileSystem, reads } = instrumentFs({
    readSync(fd, buffer, offset, length, position) {
      reads.push({ length, position });
      return fs.readSync(fd, buffer, offset, Math.min(length, 10), position);
    }
  });
  const window = parseTranscriptWindow(file, 'claude-code', 1024, fileSystem);
  writeFileSync(file, `${original}${JSON.stringify({ type: 'user', message: { content: 'regrown' } })}${JSONL_NEWLINE}`);
  assert.equal(window.endByte, reads[0].position + 10);
  assert.equal(window.complete, false);
  assert.deepEqual(window.entries, []);
});

test('a complete full-file window includes a valid final record without a newline', () => {
  const text = JSON.stringify({ type: 'user', message: { content: 'final record' } });
  const file = writeTemp('complete-unterminated-window.jsonl', text);
  const window = parseTranscriptWindow(file);
  assert.equal(window.complete, true);
  assert.equal(window.completeLinesOnly, false);
  assert.deepEqual(window.entries, [{ type: 'user', message: { content: 'final record' } }]);
  assert.deepEqual(
    parseTranscriptByteRange(file, 'claude-code', window.startByte, window.endByte, window.completeLinesOnly),
    window.entries
  );
});

test('byte range parser keeps in-range records and excludes appended out-of-range records', () => {
  const inRange = `${JSON.stringify({ type: 'user', message: { content: 'IN_RANGE_SENTINEL' } })}${JSONL_NEWLINE}`;
  const appended = `${JSON.stringify({ type: 'assistant', message: { content: 'OUT_OF_RANGE_SENTINEL' } })}${JSONL_NEWLINE}`;
  const file = writeTemp('exact-byte-range.jsonl', inRange + appended);

  const entries = parseTranscriptByteRange(file, 'claude-code', 0, Buffer.byteLength(inRange), false);

  assert.deepEqual(entries, [{ type: 'user', message: { content: 'IN_RANGE_SENTINEL' } }]);
  assert.equal(entries.some((entry) => entry.message.content === 'OUT_OF_RANGE_SENTINEL'), false);
});

test('OMP range preserves the snapshot branch after a later branch switch', () => {
  const root = `${JSON.stringify({ type: 'model_change', id: 'root', parentId: null })}${JSONL_NEWLINE}`;
  const snapshotLeaf = `${JSON.stringify({
    type: 'message', id: 'snapshot', parentId: 'root', message: { role: 'assistant', content: 'snapshot branch' }
  })}${JSONL_NEWLINE}`;
  const snapshot = root + snapshotLeaf;
  const file = writeTemp('omp-range-branch-switch.jsonl', snapshot);
  const endByte = Buffer.byteLength(snapshot);
  writeFileSync(file, `${snapshot}${JSON.stringify({
    type: 'message', id: 'appended', parentId: 'root', message: { role: 'assistant', content: 'appended branch' }
  })}${JSONL_NEWLINE}`);

  const captured = parseTranscriptByteRange(file, 'omp', 0, endByte, false);
  const current = parseTranscript(file, 'omp');

  assert.deepEqual(captured, [{ type: 'assistant', message: { content: 'snapshot branch' } }]);
  assert.deepEqual(current, [{ type: 'assistant', message: { content: 'appended branch' } }]);
});

test('codex: keeps the conversation and tool calls, drops injected context', () => {
  const entries = parseTranscript(CODEX_FIXTURE, 'codex');
  // The fixture also holds a developer message, an AGENTS.md item, an
  // environment_context item, a user_instructions item, ccmem's read
  // instruction, tool outputs, reasoning and event lines: none may survive.
  assert.deepEqual(entries, CODEX_EXPECTED);
});

test('codex: no injected or tool-output text reaches the extracted text', () => {
  const joined = parseTranscript(CODEX_FIXTURE, 'codex').map((entry) => entry.message.content).join('\n');
  for (const leak of ['AGENTS.md', 'environment_context', 'user_instructions', 'permissions instructions', '## ccmem context', '=== ccmem:', 'Fixture rule']) {
    assert.equal(joined.includes(leak), false, `codex parser leaked "${leak}"`);
  }
});

test('omp: follows the active branch only, in order', () => {
  const entries = parseTranscript(OMP_FIXTURE, 'omp');
  // e3/e4 are an abandoned branch off e2; the last physical entry (a
  // title_change) is the leaf, and walking parentId from it skips them.
  assert.deepEqual(entries, OMP_EXPECTED);
  assert.equal(entries.some((entry) => entry.message.content.includes('ABANDONED')), false);
});

test('omp: a user message carrying ccmem\'s read instruction is dropped', () => {
  const joined = parseTranscript(OMP_FIXTURE, 'omp').map((entry) => entry.message.content).join('\n');
  assert.equal(joined.includes('## ccmem context'), false);
  assert.equal(joined.includes('=== ccmem:'), false);
});

// pi (#577) writes the omp tree format minus the leading title slot, plus a `system` role. Its expected entries are
// written out literally: "pi parses like omp" alone would pass if both were wrong the same way.
const PI_FIXTURE = path.join(FIXTURES, 'pi-session.jsonl');
const PI_EXPECTED = [
  user('Which test runner does this repo use?'),
  assistant('Let me read package.json.'),
  tool(),
  user('Use node --test from now on.'),
  assistant('Noted: node --test.')
];

test('pi: follows the active branch, drops the system message, the custom entry and the injected custom_message (#577)', () => {
  // mutation: leave pi out of isTreeSession -> the raw lines come back, red
  assert.deepEqual(parseTranscript(PI_FIXTURE, 'pi'), PI_EXPECTED);
  assert.deepEqual(parseTranscriptWindow(PI_FIXTURE, 'pi').entries, PI_EXPECTED);
  assert.deepEqual(scanTranscript(PI_FIXTURE, 'pi'), { entryCount: PI_EXPECTED.length, toolCalls: 1, messageCount: PI_EXPECTED.length });
});

test('omp and pi: a ccmem custom_message is never read back as conversation (#579)', async () => {
  // The injected text carries no CCMEM_MARKERS string, so only its entry type can keep it out.
  const { CCMEM_MARKERS } = await import('../../scripts/lib/transcripts/conversation.mjs');
  const injected = 'INJECTED-OMP: remembered fact about JSON configs';
  assert.equal(CCMEM_MARKERS.some((marker) => injected.includes(marker)), false);
  const pi = readFileSync(PI_FIXTURE, 'utf8');
  assert.equal(CCMEM_MARKERS.some((marker) => pi.includes(marker)), false);
  const omp = writeTemp('omp-injected.jsonl', [
    { type: 'title', title: 't' },
    { type: 'session', version: 3, id: 's', timestamp: '2026-12-01T00:00:00.000Z', cwd: '/w' },
    { type: 'message', id: 'a1', parentId: null, timestamp: 't', message: { role: 'user', content: 'go' } },
    { type: 'custom_message', id: 'a2', parentId: 'a1', timestamp: 't', customType: 'ccmem', content: injected, display: false },
    { type: 'message', id: 'a3', parentId: 'a2', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }
  ].map((line) => JSON.stringify(line)).join('\n'));
  // mutation: map custom_message to a user entry in normalizeOmpEntry -> red
  assert.deepEqual(parseTranscript(omp, 'omp'), [user('go'), assistant('done')]);
  const piText = parseTranscript(PI_FIXTURE, 'pi').map((entry) => entry.message.content).join('\n');
  assert.equal(piText.includes('INJECTED-PI'), false);
  assert.equal(piText.includes('PI-SYSTEM'), false);
});

test('claude-code: output is the raw entries, unchanged, with or without the agent argument', () => {
  const file = writeTemp('claude.jsonl', `${CLAUDE_LINES.map((line) => JSON.stringify(line)).join('\n')}\n`);
  assert.deepEqual(parseTranscript(file), CLAUDE_LINES);
  assert.deepEqual(parseTranscript(file, 'claude-code'), CLAUDE_LINES);
});

test('parsers skip malformed lines', () => {
  // A transcript is read while the agent may still be appending to it, so the
  // last line can be half-written. That must cost one line, not the whole
  // Stop hook (it used to throw out of JSON.parse).
  const cases = [
    ['claude-code', `${CLAUDE_LINES.map((line) => JSON.stringify(line)).join('\n')}\n`, CLAUDE_LINES],
    ['codex', readFileSync(CODEX_FIXTURE, 'utf8'), CODEX_EXPECTED],
    ['omp', readFileSync(OMP_FIXTURE, 'utf8'), OMP_EXPECTED]
  ];
  for (const [agent, text, expected] of cases) {
    const file = writeTemp(`half-${agent}.jsonl`, `${text}{"type":"message","id":"zz","parentId":"e1`);
    assert.deepEqual(parseTranscript(file, agent), expected, `${agent} did not skip the half line`);
  }
  // A malformed line in the middle is skipped too; for omp the leaf is still
  // the last line that parsed.
  const mid = writeTemp('mid-codex.jsonl', `not json\n${readFileSync(CODEX_FIXTURE, 'utf8')}`);
  assert.deepEqual(parseTranscript(mid, 'codex'), CODEX_EXPECTED);
});

test('codex: a zstd-compressed rollout yields no entries and says so on stderr', (t) => {
  const file = writeTemp('rollout-old.jsonl.zst', '\x28\xb5\x2f\xfd binary');
  const writes = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stderr.write = original;
  });
  const entries = parseTranscript(file, 'codex');
  process.stderr.write = original;
  assert.deepEqual(entries, []);
  assert.equal(writes.some((line) => line.includes('.zst')), true, `no stderr notice: ${JSON.stringify(writes)}`);
});

test('scanTranscript counts the whole file exactly as a full parse does', () => {
  // The Stop hook reads only a 2 MiB tail, but last_message_seq and
  // session_context must keep meaning "the whole transcript": a daemon that
  // predates the window parses the full file and slices it with that number.
  for (const [agent, fixture] of [['codex', CODEX_FIXTURE], ['omp', OMP_FIXTURE], ['claude-code', null]]) {
    const file = fixture ?? writeTemp('scan-claude.jsonl', [
      JSON.stringify({ type: 'user', message: { content: 'one' } }),
      JSON.stringify({ type: 'tool', message: { content: '' } }),
      JSON.stringify({ type: 'assistant', message: { content: 'two' } }),
      'not json at all',
      ''
    ].join('\n'));
    const entries = parseTranscript(file, agent);
    assert.deepEqual(
      scanTranscript(file, agent),
      { entryCount: entries.length, toolCalls: computeSessionStats(file, agent).toolCalls, messageCount: entries.length },
      `scanTranscript disagreed with parseTranscript for ${agent}`
    );
  }
});

test('scanTranscript skips an unterminated final record and a missing file', () => {
  const complete = `${JSON.stringify({ type: 'user', message: { content: 'kept' } })}\n`;
  const file = writeTemp('scan-unterminated.jsonl', `${complete}{"type":"assistant","message":{"cont`);
  assert.deepEqual(scanTranscript(file, 'claude-code'), { entryCount: 1, toolCalls: 0, messageCount: 1 });
  assert.deepEqual(scanTranscript('/no/such/transcript.jsonl', 'claude-code'), { entryCount: 0, toolCalls: 0, messageCount: 0 });
});

test('count and stats are taken from the agent\'s normalized entries', () => {
  // last_message_seq slices this same parser output, so it must count
  // normalized entries, not raw lines (the codex fixture has 19 raw lines).
  assert.equal(countTranscriptLines(CODEX_FIXTURE, 'codex'), 6);
  assert.equal(countTranscriptLines(OMP_FIXTURE, 'omp'), 5);
  assert.deepEqual(computeSessionStats(CODEX_FIXTURE, 'codex'), { toolCalls: 2, messageCount: 6, durationMs: 0 });
  assert.deepEqual(computeSessionStats(OMP_FIXTURE, 'omp'), { toolCalls: 1, messageCount: 5, durationMs: 0 });
});

test('stop: a codex session is counted and learned from through the codex parser', async () => {
  const sessionId = 'sess-codex-stop';
  const memId = withDb((db) => {
    const now = Date.now();
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score,
                             status, decay_status, created_at, updated_at, last_touched_at)
       VALUES ('global', NULL, 'rule', 'pnpm from now on.', 'auto_inferred', 0.5,
               'active', 'active', ?, ?, ?)`
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at)
       VALUES (?, 1, 'user_prompt_submit', ?, ?)`
    ).run(sessionId, JSON.stringify([Number(lastInsertRowid)]), now);
    db.prepare(
      `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, recorded_at)
       VALUES (?, 'user_prompt_submit', ?, ?)`
    ).run(sessionId, JSON.stringify([Number(lastInsertRowid)]), now);
    return Number(lastInsertRowid);
  });

  await withDbAsync((db) => handleStop(db, {
    session_id: sessionId,
    transcript_path: CODEX_FIXTURE,
    cwd: dataRoot,
    ccmem_agent: 'codex'
  }));

  withDb((db) => {
    const ctx = db.prepare('SELECT message_count, tool_calls, last_seq, agent FROM session_context WHERE session_id = ?').get(sessionId);
    assert.deepEqual({ ...ctx }, { message_count: 6, tool_calls: 2, last_seq: 6, agent: 'codex' });
    const task = db.prepare(
      `SELECT payload FROM tasks WHERE type = 'summarize_pending'
       AND json_extract(payload, '$.session_id') = ?`
    ).get(sessionId);
    const payload = JSON.parse(task.payload);
    assert.equal(payload.last_message_seq, 6);
    assert.equal(Number.isFinite(payload.snapshot_observed_at), true);
    assert.deepEqual(payload.transcript_window, {
      startByte: 0,
      endByte: Buffer.byteLength(readFileSync(CODEX_FIXTURE)),
      completeLinesOnly: false,
      complete: true
    });
    // The last codex assistant reply quotes the injected memory, so implicit
    // feedback must see it. Read as a Claude transcript it has no assistant
    // entry at all, and this row would stay 'unknown'.
    const feedback = db.prepare('SELECT outcome FROM memory_feedback WHERE session_id = ?').get(sessionId);
    assert.equal(feedback.outcome, 'helpful_implicit', `memory ${memId} not credited`);
  });

  // The L2.5 probe reads the same last reply; without the codex parser it
  // finds no reply and writes no row.
  const probeRows = readFileSync(path.join(dataRoot, 'l25-probe.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => row.session_id === sessionId && row.mem_id === memId);
  assert.equal(probeRows.length, 1);
  assert.equal(probeRows[0].reply_head, 'Noted: \npnpm from now on.');
});

test('stop: an omp self-correction marks the turn unhelpful', async () => {
  const sessionId = 'sess-omp-selfcorrect';
  const file = writeTemp('omp-selfcorrect.jsonl', [
    { type: 'title', title: 't' },
    { type: 'session', version: 3, id: 's', timestamp: '2026-10-17T00:00:00.000Z', cwd: '/w' },
    { type: 'message', id: 'a1', parentId: null, timestamp: 't', message: { role: 'user', content: 'go' } },
    { type: 'message', id: 'a2', parentId: 'a1', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'Actually, I was wrong about the flag.' }] } }
  ].map((line) => JSON.stringify(line)).join('\n'));
  withDb((db) => db.prepare(
    `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, recorded_at)
     VALUES (?, 'user_prompt_submit', '[]', ?)`
  ).run(sessionId, Date.now()));

  // Through the Stop hook, so the agent must reach inferFromTranscript. Read
  // as a Claude transcript, the omp lines hold no assistant entry and the row
  // would stay 'unknown'.
  await withDbAsync((db) => handleStop(db, {
    session_id: sessionId,
    transcript_path: file,
    cwd: dataRoot,
    ccmem_agent: 'omp'
  }));

  withDb((db) => {
    const row = db.prepare('SELECT outcome FROM memory_feedback WHERE session_id = ?').get(sessionId);
    assert.equal(row.outcome, 'unhelpful');
  });
});

test('summarize: a codex session is summarized from the codex parser and stored as origin_agent=codex', async () => {
  const sessionId = 'sess-codex-summary';
  const configPath = path.join(dataRoot, 'summarize-config.json');
  writeFileSync(configPath, JSON.stringify({
    summarize: { min_transcript_after_clean: 1, content_refiner: { enabled: false } },
    save: { max_chars_per_memory: 500 }
  }));
  const previous = process.env.CCMEM_CONFIG_PATH;
  process.env.CCMEM_CONFIG_PATH = configPath;
  try {
    const task = withDb((db) => {
      db.prepare(
        `INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at, agent)
         VALUES (?, 'demo/repo', 2, 6, 0, 6, ?, 'codex')`
      ).run(sessionId, Date.now());
      db.prepare(
        `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
         VALUES ('summarize_pending', ?, ?, ?, 'queued')`
      ).run(JSON.stringify({
        session_id: sessionId,
        transcript_path: CODEX_FIXTURE,
        last_message_seq: 6,
        agent: 'codex',
        llm_output: JSON.stringify({
          synthesized: [{ content: 'This repository builds with pnpm, never npm or yarn.', type: 'rule', scope: 'project', tags: ['build'] }]
        })
      }), Date.now(), Date.now());
      return db.prepare(`SELECT * FROM tasks WHERE type = 'summarize_pending' ORDER BY id DESC LIMIT 1`).get();
    });

    await withDbAsync((db) => runSummarizePending(db, task));

    withDb((db) => {
      const audit = db.prepare(
        `SELECT details FROM audit_log WHERE action = 'summarize_pending_applied'
         AND json_extract(details, '$.session_id') = ?`
      ).get(sessionId);
      assert.ok(audit, 'summary was not applied');
      const excerpt = JSON.parse(audit.details).transcript_excerpt;
      assert.match(excerpt, /switch the build to pnpm/);
      assert.equal(excerpt.includes('AGENTS.md'), false);
      const row = db.prepare('SELECT origin_agent FROM memories WHERE content = ?').get('This repository builds with pnpm, never npm or yarn.');
      assert.equal(row?.origin_agent, 'codex');
    });
  } finally {
    if (previous === undefined) {
      delete process.env.CCMEM_CONFIG_PATH;
    } else {
      process.env.CCMEM_CONFIG_PATH = previous;
    }
  }
});
