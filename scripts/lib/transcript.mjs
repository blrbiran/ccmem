import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { normalizeCodexLine, parseCodexLines } from './transcripts/codex.mjs';
import { normalizeOmpEntry, parseOmpLines, OMP_HEADER_TYPES } from './transcripts/omp.mjs';

// omp and pi write the same session tree (pi without omp's leading title slot, which the header filter skips anyway).
function isTreeSession(agent) {
  return agent === 'omp' || agent === 'pi';
}

// A transcript is read while its agent may still be appending, so a line can be
// half-written. Skip it rather than lose the whole transcript.
function readJsonLines(transcriptPath) {
  const lines = [];
  for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!line) {
      continue;
    }
    try {
      lines.push(JSON.parse(line));
    } catch {}
  }
  return lines;
}

function parseLines(lines, transcriptPath, agent) {
  const parsed = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      parsed.push(JSON.parse(line));
    } catch {}
  }
  if (agent === 'codex') {
    if (transcriptPath.endsWith('.zst')) {
      process.stderr.write(`ccmem: skipping compressed Codex rollout ${transcriptPath} (.zst is not read)\n`);
      return [];
    }
    return parseCodexLines(parsed);
  }
  if (isTreeSession(agent)) return parseOmpLines(parsed);
  return parsed;
}

export function parseTranscriptWindow(transcriptPath, agent = 'claude-code', maxBytes = 2 * 1024 * 1024, io = fs) {
  if (!transcriptPath) {
    return { entries: [], startByte: 0, endByte: 0, completeLinesOnly: false, complete: false, completeEnd: null, size: 0 };
  }
  let fd;
  try {
    fd = io.openSync(transcriptPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { entries: [], startByte: 0, endByte: 0, completeLinesOnly: false, complete: false, completeEnd: null, size: 0 };
    }
    throw error;
  }
  try {
    const snapshotSize = io.fstatSync(fd).size;
    const requestedLimit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
    const limit = Math.min(2 * 1024 * 1024, requestedLimit);
    const rawStart = Math.max(0, snapshotSize - limit);
    const buffer = Buffer.alloc(Math.min(limit, snapshotSize));
    const bytesRead = buffer.length ? io.readSync(fd, buffer, 0, buffer.length, rawStart) : 0;
    const complete = bytesRead >= buffer.length;
    const endByte = bytesRead < buffer.length ? rawStart + bytesRead : snapshotSize;
    const data = buffer.subarray(0, bytesRead);
    // Transcript cursor R2.5: the byte after the window's last newline -- the newest end a cursor may reach.
    const lastNewline = data.lastIndexOf(0x0a);
    const completeEnd = lastNewline < 0 ? null : rawStart + lastNewline + 1;
    let startByte = rawStart;
    if (rawStart > 0) {
      const newline = data.indexOf(0x0a);
      if (newline < 0) {
        return { entries: [], startByte: endByte, endByte, completeLinesOnly: true, complete: false, completeEnd, size: snapshotSize };
      }
      startByte += newline + 1;
    }
    const completeLinesOnly = rawStart > 0;
    const completeThrough = data.lastIndexOf(0x0a);
    const contentStart = rawStart > 0 ? data.indexOf(0x0a) + 1 : 0;
    const contentEnd = completeLinesOnly
      ? completeThrough + 1
      : (complete && endByte === snapshotSize ? data.length : completeThrough + 1);
    const content = contentEnd <= contentStart ? Buffer.alloc(0) : data.subarray(contentStart, contentEnd);
    return {
      entries: parseLines(content.toString('utf8').split('\n'), transcriptPath, agent),
      startByte,
      endByte,
      completeLinesOnly,
      complete,
      completeEnd,
      size: snapshotSize
    };
  } finally {
    io.closeSync(fd);
  }
}

export function parseTranscriptByteRange(transcriptPath, agent = 'claude-code', startByte, endByte, completeLinesOnly = false) {
  if (
    !transcriptPath ||
    !Number.isSafeInteger(startByte) ||
    !Number.isSafeInteger(endByte) ||
    startByte < 0 ||
    endByte < startByte
  ) {
    return [];
  }

  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  try {
    const buffer = Buffer.alloc(endByte - startByte);
    const bytesRead = buffer.length ? fs.readSync(fd, buffer, 0, buffer.length, startByte) : 0;
    const data = buffer.subarray(0, bytesRead);
    if (completeLinesOnly) {
      const completeThrough = data.lastIndexOf(0x0a);
      const complete = completeThrough < 0 ? Buffer.alloc(0) : data.subarray(0, completeThrough + 1);
      return parseLines(complete.toString('utf8').split('\n'), transcriptPath, agent);
    }
    return parseLines(data.toString('utf8').split('\n'), transcriptPath, agent);
  } finally {
    fs.closeSync(fd);
  }
}

const RANGE_MAX_LINE_BYTES = 4 * 1024 * 1024;
const RANGE_BUFFER_BYTES = 1 << 20;
const FINGERPRINT_BYTES = 4096;

// One complete line of a range read -> its per-agent entry, or null when it carries none.
function rangeEntry(text, agent) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  let entry = parsed;
  if (agent === 'codex') entry = normalizeCodexLine(parsed);
  else if (isTreeSession(agent)) entry = OMP_HEADER_TYPES.has(parsed.type) ? null : normalizeOmpEntry(parsed);
  if (!entry) return null;
  const timestamp = Date.parse(parsed.timestamp);
  return { entry, timestamp: Number.isFinite(timestamp) ? timestamp : null };
}

/**
 * Transcript cursor spec R2.5/R4.5/R5.6: the complete lines of [startByte, endByte), streamed through one fixed buffer.
 * `startByte` is a line boundary (cursor values are line ends). Each returned line carries `endByte`, the offset just
 * past its newline -- the next cursor value. A line without its newline before `endByte` is not returned. A line longer
 * than `maxLineBytes` is skipped by discarding bytes to its newline (never held whole) and counted in `oversizedLines`.
 * omp/pi ranges observe appended lines whatever branch they are on: no active-branch walk.
 * Returns { lines: [{ entry, endByte, timestamp }], endByte (end of the last complete line read, >= startByte),
 * oversizedLines, missing (no file, or a .zst rollout), size (the file's size) }.
 */
export function readTranscriptRange(transcriptPath, agent, startByte, endByte, {
  io = fs,
  maxLineBytes = RANGE_MAX_LINE_BYTES,
  bufferBytes = RANGE_BUFFER_BYTES
} = {}) {
  const result = { lines: [], endByte: startByte, oversizedLines: 0, missing: false, size: 0 };
  if (!transcriptPath || (agent === 'codex' && transcriptPath.endsWith('.zst'))) {
    return { ...result, missing: true };
  }
  let fd;
  try {
    fd = io.openSync(transcriptPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return { ...result, missing: true };
    throw error;
  }
  try {
    result.size = io.fstatSync(fd).size;
    const end = Math.min(endByte, result.size);
    const buffer = Buffer.alloc(Math.max(1, Math.min(bufferBytes, Math.max(0, end - startByte))));
    let pending = [];
    let pendingBytes = 0;
    let discarding = false;
    let position = startByte;
    while (position < end) {
      const bytesRead = io.readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
      if (bytesRead <= 0) break;
      let from = 0;
      for (;;) {
        // Split on 0x0A over bytes: a multi-byte UTF-8 character never contains that byte.
        const at = buffer.subarray(from, bytesRead).indexOf(0x0a);
        if (at < 0) break;
        const lineEnd = position + from + at + 1;
        if (!discarding) {
          const tail = buffer.subarray(from, from + at);
          if (pendingBytes + tail.length > maxLineBytes) {
            result.oversizedLines += 1;
          } else {
            const parsed = rangeEntry((pending.length ? Buffer.concat([...pending, tail]) : tail).toString('utf8'), agent);
            if (parsed) result.lines.push({ entry: parsed.entry, endByte: lineEnd, timestamp: parsed.timestamp });
          }
        }
        result.endByte = lineEnd;
        pending = [];
        pendingBytes = 0;
        discarding = false;
        from += at + 1;
      }
      if (from < bytesRead && !discarding) {
        const rest = bytesRead - from;
        if (pendingBytes + rest > maxLineBytes) {
          // Too long to hold: drop what we have and discard to this line's newline.
          result.oversizedLines += 1;
          pending = [];
          pendingBytes = 0;
          discarding = true;
        } else {
          pending.push(Buffer.from(buffer.subarray(from, bytesRead)));
          pendingBytes += rest;
        }
      }
      position += bytesRead;
    }
    return result;
  } finally {
    io.closeSync(fd);
  }
}

/** I6: sha256 (hex) of the up-to-4 KiB before `byte`; it tells a rewritten file from the one the cursor was set on. */
export function fingerprintBefore(transcriptPath, byte, { io = fs } = {}) {
  const hash = createHash('sha256');
  const length = Math.max(0, Math.min(FINGERPRINT_BYTES, byte));
  if (length > 0) {
    const fd = io.openSync(transcriptPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const bytesRead = io.readSync(fd, buffer, 0, length, byte - length);
      hash.update(buffer.subarray(0, bytesRead));
    } finally {
      io.closeSync(fd);
    }
  }
  return hash.digest('hex');
}

// claude-code: the raw transcript entries, as before. codex / omp: normalized
// entries { type: 'user'|'assistant'|'tool', message: { content: string } }.
export function parseTranscript(transcriptPath, agent = 'claude-code') {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return [];
  }

  if (agent === 'codex') {
    // Codex compresses older rollouts; ccmem ships no zstd decoder.
    if (transcriptPath.endsWith('.zst')) {
      process.stderr.write(`ccmem: skipping compressed Codex rollout ${transcriptPath} (.zst is not read)\n`);
      return [];
    }
    return parseCodexLines(readJsonLines(transcriptPath));
  }

  if (isTreeSession(agent)) {
    return parseOmpLines(readJsonLines(transcriptPath));
  }

  return readJsonLines(transcriptPath);
}

function extractContentText(content) {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

export function extractEntryText(entry) {
  return extractContentText(entry?.message?.content);
}

// The entry count of this agent's parser output (compare-summarizers' sequence number).
function countTranscriptLinesOf(entries) {
  return entries.length;
}

export function computeSessionStatsOf(entries) {
  return {
    toolCalls: entries.filter((entry) => entry.type === 'tool').length,
    messageCount: entries.length,
    durationMs: 0
  };
}

export function countTranscriptLines(transcriptPath, agent = 'claude-code') {
  return countTranscriptLinesOf(parseTranscript(transcriptPath, agent));
}

export function computeSessionStats(transcriptPath, agent = 'claude-code') {
  return computeSessionStatsOf(parseTranscript(transcriptPath, agent));
}

export function extractAssistantText(entry) {
  return extractEntryText(entry);
}
