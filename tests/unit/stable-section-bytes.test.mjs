import test from 'node:test';
import assert from 'node:assert/strict';

import { buildStableSection, PROJECT_STABLE_SHARE_BYTES, STABLE_SECTION_MAX_BYTES } from '../../scripts/lib/stable-section.mjs';
import { renderStableContext } from '../../scripts/lib/render.mjs';

/**
 * buildStableSection used to re-render the whole section for every candidate row (quadratic in the injection cache,
 * ~45 ms of every prompt on real data). It now keeps the size as running sums. The session's stable context is what
 * the agent is told on every prompt, so the new fill must choose exactly the rows, text and messages the old one did.
 * The old implementation is kept below, verbatim, as the oracle.
 */
function oldStableLineBytes(row) {
  return Buffer.byteLength(`- ${row.pinned ? '(pinned) ' : ''}${row.content}\n`, 'utf8');
}

function oldBuildStableSection(projectKey, stableRows, { quiet = false } = {}) {
  const rows = stableRows ?? [];
  const isProject = (row) => row.scope === 'project';
  const pinned = rows.filter((row) => row.pinned);
  const unpinnedProject = rows.filter((row) => !row.pinned && isProject(row));
  const phases = [
    { rows: [...pinned.filter(isProject), ...pinned.filter((row) => !isProject(row))] },
    { rows: unpinnedProject, projectShare: true },
    { rows: rows.filter((row) => !row.pinned && !isProject(row)) },
    { rows: unpinnedProject }
  ];

  const kept = [];
  const keptIds = new Set();
  let projectBytes = 0;
  let text = '';
  for (const phase of phases) {
    for (const row of phase.rows) {
      if (keptIds.has(row.id)) {
        continue;
      }
      const lineBytes = oldStableLineBytes(row);
      if (phase.projectShare && projectBytes + lineBytes > PROJECT_STABLE_SHARE_BYTES) {
        continue;
      }
      const next = renderStableContext(projectKey, [...kept, row]);
      if (Buffer.byteLength(next, 'utf8') > STABLE_SECTION_MAX_BYTES) {
        continue;
      }
      kept.push(row);
      keptIds.add(row.id);
      if (isProject(row)) {
        projectBytes += lineBytes;
      }
      text = next;
    }
  }

  for (const row of quiet ? [] : rows) {
    const soloBytes = Buffer.byteLength(renderStableContext(projectKey, [row]), 'utf8');
    if (soloBytes > STABLE_SECTION_MAX_BYTES) {
      process.stderr.write(`ccmem: stable row m${row.id} skipped (${soloBytes}B > ${STABLE_SECTION_MAX_BYTES}B section)\n`);
    }
  }
  if (!quiet && kept.length < rows.length) {
    process.stderr.write(`ccmem: stable section trimmed to ${kept.length} of ${rows.length} mems\n`);
  }
  const ids = [...kept.filter((row) => !isProject(row)), ...kept.filter(isProject)].map((row) => row.id);
  return { text, ids };
}

let seed = 7;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
const PIECES = ['deploy', 'rule', '部署', '规则', '🚀', 'é', ' ', '  ', '\t', ' ', 'x'.repeat(200), '中'.repeat(300)];
function content() {
  const n = 1 + Math.floor(rand() * 12);
  let text = '';
  for (let i = 0; i < n; i += 1) text += PIECES[Math.floor(rand() * PIECES.length)];
  const end = rand();
  if (end < 0.15) text += '   ';
  else if (end < 0.2) text += '\n\t ';
  else if (end < 0.23) text = ' \t ';
  else if (end < 0.25) text = 'y'.repeat(5000);
  return text;
}

function capture(fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    return { value: fn(), lines };
  } finally {
    process.stderr.write = write;
  }
}

test('the running-sum fill picks the same rows, text and messages as re-rendering every candidate', () => {
  for (let round = 0; round < 400; round += 1) {
    const count = Math.floor(rand() * 60);
    const rows = Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      scope: rand() < 0.45 ? 'project' : 'global',
      pinned: rand() < 0.15 ? 1 : 0,
      content: content()
    }));
    const projectKey = rand() < 0.5 ? 'github.com/acme/widgets' : '项目/repo';
    for (const quiet of [false, true]) {
      const want = capture(() => oldBuildStableSection(projectKey, rows, { quiet }));
      const got = capture(() => buildStableSection(projectKey, rows, { quiet }));
      assert.deepEqual(got.value, want.value, `round ${round} quiet ${quiet}`);
      assert.deepEqual(got.lines, want.lines, `round ${round} quiet ${quiet} messages`);
    }
  }
});

/**
 * Round nine (#644 R9-11): each row's line is measured once per build, split at the ASCII prefix and at the trimmed end,
 * instead of re-rendering the line for every check. The split is exact only if no character straddles it, so this
 * round's edge content goes through the same oracle: empty content, lone surrogates next to the split points, and the
 * non-ASCII whitespace trimEnd() removes (U+3000, U+00A0, U+FEFF, U+2028), at the end of a row and as a whole row.
 */
const EDGE_PIECES = ['', '\uD83D', '\uDE80', '🚀', '　', ' ', '﻿', ' ', ' ', '规则', 'a', 'é'.repeat(40), '中'.repeat(700)];
function edgeContent() {
  const n = Math.floor(rand() * 5);
  let text = '';
  for (let i = 0; i < n; i += 1) text += EDGE_PIECES[Math.floor(rand() * EDGE_PIECES.length)];
  return text;
}

test('measuring each line once picks the same rows, text and messages on empty, surrogate and Unicode-whitespace content', () => {
  for (let round = 0; round < 400; round += 1) {
    const count = Math.floor(rand() * 80);
    const rows = Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      scope: rand() < 0.45 ? 'project' : 'global',
      pinned: rand() < 0.2 ? 1 : 0,
      content: edgeContent()
    }));
    const projectKey = rand() < 0.5 ? 'github.com/acme/widgets' : '项目/repo';
    for (const quiet of [false, true]) {
      const want = capture(() => oldBuildStableSection(projectKey, rows, { quiet }));
      const got = capture(() => buildStableSection(projectKey, rows, { quiet }));
      assert.deepEqual(got.value, want.value, `edge round ${round} quiet ${quiet}`);
      assert.deepEqual(got.lines, want.lines, `edge round ${round} quiet ${quiet} messages`);
    }
  }
});
