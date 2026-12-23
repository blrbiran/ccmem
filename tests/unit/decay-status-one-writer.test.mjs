import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tester #799: rows left the live pool through raw UPDATEs that recorded nothing, so nobody could say which 35 had been
// judged stale. lifecycle.mjs audits every change it makes; that only holds while nothing else writes the column.
const SCRIPTS = fileURLToPath(new URL('../../scripts/', import.meta.url));
const WRITER = path.join('lib', 'lifecycle.mjs');
const EXEMPT = ['analysis', 'migrations']; // replay copies of a store, and schema changes

/** The `SET` list of every `UPDATE memories` that assigns decay_status, in either `UPDATE x SET` spelling. */
const writesDecayStatus = (source) => [...source.matchAll(/\bUPDATE\s+(?:\w+\.)?memories\b(?:\s+AS\s+\w+)?\s+SET\b((?:(?!\bWHERE\b)[^`;])*)/gi)]
  .some(([, assignments]) => /\bdecay_status\s*=/.test(assignments));

test('the scan sees an assignment and not a comparison', () => {
  assert.equal(writesDecayStatus("UPDATE memories\n SET updated_at = ?, decay_status = 'archived' WHERE id = ?"), true);
  assert.equal(writesDecayStatus("UPDATE memories SET updated_at = ? WHERE decay_status = 'active'"), false);
});

test('only lifecycle.mjs changes decay_status of an existing row', () => {
  const writers = readdirSync(SCRIPTS, { recursive: true })
    .filter((file) => file.endsWith('.mjs') && !EXEMPT.includes(file.split(path.sep)[0]))
    .filter((file) => writesDecayStatus(readFileSync(path.join(SCRIPTS, file), 'utf8')));
  assert.deepEqual(writers, [WRITER]);
});
