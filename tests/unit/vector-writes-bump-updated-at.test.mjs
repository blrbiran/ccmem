import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Spec 2026-12-09-warm-hook-service-design.md §4. The warm service keeps vectors in memory and learns that one changed
 * only from `updated_at` (scripts/lib/vector-index.mjs). A statement that rewrites a stored vector without bumping
 * `updated_at` would leave the service scoring the old vector -- a different memory set than the hook would inject,
 * silently. scripts/analysis/ is exempt: it writes evaluation copies, never the person's store.
 */
const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

function sources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join(SCRIPTS, 'analysis')) sources(full, out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

/** Every SET clause on the memories table (UPDATE memories … SET …, and an upsert's DO UPDATE SET), up to its WHERE. */
export function vectorWritesWithoutUpdatedAt(source) {
  // Comment lines name old statements in prose (admin/semantic.mjs quotes one it retired); only code counts.
  const text = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  const offenders = [];
  const clause = /(UPDATE\s+memories\b[\s\S]*?\bSET\b|ON\s+CONFLICT[\s\S]*?DO\s+UPDATE\s+SET\b)([\s\S]*?)(\bWHERE\b|`|;)/gi;
  for (const match of text.matchAll(clause)) {
    if (/^ON/i.test(match[1]) && !/INSERT\s+INTO\s+memories\b/i.test(text.slice(Math.max(0, match.index - 2000), match.index))) continue;
    const set = match[2];
    if (/\bembedding\s*=/i.test(set) && !/\bupdated_at\s*=/i.test(set)) offenders.push(match[0].slice(0, 120).replace(/\s+/g, ' '));
  }
  return offenders;
}

test('every statement that rewrites a stored vector also bumps updated_at', () => {
  const offenders = [];
  for (const file of sources(SCRIPTS)) {
    for (const statement of vectorWritesWithoutUpdatedAt(readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(SCRIPTS, file)}: ${statement}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the scan sees the shapes it must refuse (so an empty answer above means something)', () => {
  assert.equal(vectorWritesWithoutUpdatedAt('db.prepare(`UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?`)').length, 1);
  assert.equal(vectorWritesWithoutUpdatedAt('db.prepare(`UPDATE memories\n SET embedding = NULL\n WHERE id = ?`)').length, 1);
  assert.equal(vectorWritesWithoutUpdatedAt('`INSERT INTO memories (id, embedding) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET embedding = excluded.embedding`').length, 1);
  assert.equal(vectorWritesWithoutUpdatedAt('`UPDATE memories SET embedding = ?, embedding_sig = ?, updated_at = ? WHERE id = ?`').length, 0);
  assert.equal(vectorWritesWithoutUpdatedAt('`UPDATE memories SET embedding_sig = ? WHERE id = ?`').length, 0);
  assert.equal(vectorWritesWithoutUpdatedAt('    // `UPDATE memories SET embedding = NULL` across the whole store').length, 0);
});
