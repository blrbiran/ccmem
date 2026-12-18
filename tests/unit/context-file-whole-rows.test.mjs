// #744: a retrieved row is written whole or not at all, and one that does not fit does not end the fill.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_CONTEXT_FILE_BYTES, getContextFilePath, writeContextFile } from '../../scripts/lib/context-file.mjs';

const row = (id, content) => ({ id, type: 'fact', scope: 'project', content });
const quietly = (work) => {
  const original = process.stderr.write;
  process.stderr.write = () => true;
  try { return work(); } finally { process.stderr.write = original; }
};
const inDir = (work) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ccmem-whole-rows-'));
  try { return work(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};

test('a row larger than the remaining budget is skipped whole and a later smaller row still fits', () => inDir((cwd) => {
  const big = 'B'.repeat(MAX_CONTEXT_FILE_BYTES);
  const result = quietly(() => writeContextFile(cwd, [row(1, 'small one'), row(2, big), row(3, 'small three')]));
  const text = readFileSync(getContextFilePath(cwd), 'utf8');
  assert.deepEqual(result.retrievedIds, [1, 3]);
  assert.equal(text.includes('BBBB'), false, 'no part of the skipped row is written');
  assert.match(text, /\[m1\] fact \| project small one/);
  assert.match(text, /\[m3\] fact \| project small three/);
  assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_CONTEXT_FILE_BYTES);
}));

test('a single oversized row is never cut to a prefix', () => inDir((cwd) => {
  const result = quietly(() => writeContextFile(cwd, [row(7, 'Z'.repeat(MAX_CONTEXT_FILE_BYTES * 2))]));
  const text = readFileSync(getContextFilePath(cwd), 'utf8');
  assert.deepEqual(result.retrievedIds, []);
  assert.equal(text.includes('[m7]'), false);
}));
