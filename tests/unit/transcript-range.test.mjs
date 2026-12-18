import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Transcript cursor spec R2.5/R4.5/R5.6: the summarize task reads [observed_byte, target_byte) of a transcript that
// can reach 45 MB, with single lines up to ~26 MB. The reader streams that range through one fixed buffer, returns
// only complete lines with the byte offset just past each line's newline (the next cursor value), and skips a line
// longer than the cap without holding it.
const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-transcript-range-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const { readTranscriptRange, fingerprintBefore } = await import('../../scripts/lib/transcript.mjs');

function write(name, text) {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}
const line = (object) => `${JSON.stringify(object)}\n`;
const u = (text, ts = '2026-12-19T00:00:00.000Z') => ({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });

test('returns complete lines with their end offsets for [0, size) and from a line boundary', () => {
  const lines = [line(u('one')), line(u('two')), line(u('three'))];
  const file = write('three.jsonl', lines.join(''));
  const ends = [];
  let at = 0;
  for (const text of lines) { at += Buffer.byteLength(text); ends.push(at); }
  const all = readTranscriptRange(file, 'claude-code', 0, ends[2]);
  assert.deepEqual(all.lines.map((entry) => entry.endByte), ends);
  assert.deepEqual(all.lines.map((entry) => entry.entry.message.content), ['one', 'two', 'three']);
  assert.equal(all.endByte, ends[2]);
  assert.equal(all.size, ends[2]);
  assert.equal(all.missing, false);
  assert.equal(all.lines[0].timestamp, Date.parse('2026-12-19T00:00:00.000Z'));
  const tail = readTranscriptRange(file, 'claude-code', ends[0], ends[2]);
  assert.deepEqual(tail.lines.map((entry) => entry.endByte), ends.slice(1));
  // An end inside a line stops at the last complete line before it.
  const cut = readTranscriptRange(file, 'claude-code', 0, ends[1] + 3);
  assert.deepEqual(cut.lines.map((entry) => entry.endByte), ends.slice(0, 2));
  assert.equal(cut.endByte, ends[1]);
});

test('an unterminated last line is not returned', () => {
  const first = line(u('done'));
  const file = write('open.jsonl', `${first}${JSON.stringify(u('half'))}`);
  const read = readTranscriptRange(file, 'claude-code', 0, fs.statSync(file).size);
  assert.deepEqual(read.lines.map((entry) => entry.entry.message.content), ['done']);
  assert.equal(read.endByte, Buffer.byteLength(first));
});

test('unparsable and non-entry lines advance the range end without being returned', () => {
  const text = `not json\n${line(u('kept'))}${line({ type: 'title', title: 'x' })}`;
  const file = write('mixed.jsonl', text);
  const read = readTranscriptRange(file, 'omp', 0, Buffer.byteLength(text));
  assert.deepEqual(read.lines, []);
  assert.equal(read.endByte, Buffer.byteLength(text));
  const raw = readTranscriptRange(file, 'claude-code', 0, Buffer.byteLength(text));
  assert.deepEqual(raw.lines.map((entry) => entry.entry.type), ['user', 'title']);
});

test('a line longer than the cap is skipped, counted, and later lines are returned (R5.6)', () => {
  const big = line(u('x'.repeat(5 * 1024 * 1024)));
  const after = line(u('after'));
  const file = write('big.jsonl', `${line(u('before'))}${big}${after}`);
  const size = fs.statSync(file).size;
  const read = readTranscriptRange(file, 'claude-code', 0, size);
  assert.deepEqual(read.lines.map((entry) => entry.entry.message.content), ['before', 'after']);
  assert.equal(read.oversizedLines, 1);
  assert.equal(read.lines[1].endByte, size);
});

test('reads through one fixed buffer: no read is longer than the buffer (R4.5)', () => {
  const text = Array.from({ length: 100 }, (_, index) => line(u(`line ${index} ${'y'.repeat(60)}`))).join('');
  assert.ok(Buffer.byteLength(text) > 10_000);
  const file = write('ten-k.jsonl', text);
  const lengths = [];
  const io = { ...fs, readSync: (fd, buffer, offset, length, position) => { lengths.push(length); return fs.readSync(fd, buffer, offset, length, position); } };
  const read = readTranscriptRange(file, 'claude-code', 0, Buffer.byteLength(text), { io, bufferBytes: 1024 });
  assert.equal(read.lines.length, 100);
  // mutation: allocate Buffer.alloc(endByte - startByte) and read once -> one read of the whole range, red
  assert.ok(lengths.length > 1);
  assert.ok(lengths.every((length) => length <= 1024), `reads: ${lengths.join(',')}`);
});

test('a missing file and a .zst codex rollout report missing', () => {
  const missing = readTranscriptRange(path.join(dir, 'nope.jsonl'), 'claude-code', 0, 100);
  assert.equal(missing.missing, true);
  assert.deepEqual(missing.lines, []);
  const zst = write('rollout.jsonl.zst', 'binary');
  assert.equal(readTranscriptRange(zst, 'codex', 0, 6).missing, true);
});

test('codex and omp lines are normalized; their timestamps are carried', () => {
  const codex = line({ timestamp: '2026-12-19T01:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } });
  const file = write('codex.jsonl', codex);
  const read = readTranscriptRange(file, 'codex', 0, Buffer.byteLength(codex));
  assert.deepEqual(read.lines[0].entry, { type: 'user', message: { content: 'hi' } });
  assert.equal(read.lines[0].timestamp, Date.parse('2026-12-19T01:00:00.000Z'));
});

test('fingerprintBefore hashes up to 4 KiB before the byte', () => {
  const text = 'a'.repeat(5000) + 'b'.repeat(100);
  const file = write('fp.txt', text);
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  assert.equal(fingerprintBefore(file, 5100), sha(text.slice(5100 - 4096, 5100)));
  assert.equal(fingerprintBefore(file, 10), sha(text.slice(0, 10)));
  assert.equal(fingerprintBefore(file, 0), sha(''));
});
