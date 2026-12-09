import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every module a file reaches through static and dynamic imports: relative files and `node:` builtins. */
function importGraph(entry) {
  const files = new Set();
  const builtins = new Set();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:from\s+|import\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
      if (match[1].startsWith('.')) stack.push(path.resolve(path.dirname(file), match[1]));
      else builtins.add(match[1].startsWith('node:') ? match[1] : `node:${match[1]}`);
    }
  }
  return { files, builtins };
}

/**
 * Concurrency spec §4.1, criterion A5. The acceptor exists to answer within the 100 ms window while the compute thread
 * is busy, so its own thread must not hold what made the single worker slow: no SQLite (a synchronous query blocks the
 * thread) and no synchronous file-system work on a request. The code-stamp walk is synchronous; it runs on the
 * acceptor's timer (hook-acceptor.mjs), never on the request path (hook-acceptor-core.mjs).
 */
test('the acceptor thread imports no node:sqlite', () => {
  const { builtins, files } = importGraph(path.join(REPO, 'scripts', 'daemon', 'hook-acceptor.mjs'));
  assert.ok(files.has(path.join(REPO, 'scripts', 'daemon', 'hook-acceptor-core.mjs')), 'the walk reached the request path');
  assert.ok(!builtins.has('node:sqlite'), `node:sqlite reached through ${[...files].map((f) => path.relative(REPO, f)).join(', ')}`);
});

test('the request path does no synchronous file-system work and never walks the code stamp', () => {
  const { files } = importGraph(path.join(REPO, 'scripts', 'daemon', 'hook-acceptor-core.mjs'));
  const offenders = [];
  for (const file of files) {
    const code = readFileSync(file, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    if (/\b\w+Sync\s*\(/.test(code) || /codeTreeStamp|code-stamp\.mjs/.test(code)) offenders.push(path.relative(REPO, file));
  }
  assert.ok(files.size >= 2, 'the walk reached the wire module');
  assert.deepEqual(offenders, []);
});
