import { DatabaseSync } from 'node:sqlite';
import { ensureSchema, getSchemaVersion, latestMigrationVersion } from '../db.mjs';

function definition(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'memory_feedback'").get()?.sql;
  if (!sql) return null;
  // Ignore layout and comments, but keep quoted text byte-for-byte: changing 'pi' to 'PI' changes the CHECK.
  return sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|[^\s]/g)
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'))
    .map((token) => /^\w/.test(token) ? token.toLowerCase() : token)
    .join(' ');
}

export function describeFeedbackSchema(db) {
  // Comparing an older store with today's DDL would mistake a pending migration for drift.
  if (getSchemaVersion(db) !== latestMigrationVersion()) {
    return { status: 'not_checked', message: 'memory_feedback shape check requires the current schema version' };
  }

  const reference = new DatabaseSync(':memory:');
  try {
    ensureSchema(reference);
    const expected = definition(reference);
    if (!expected) throw new Error('migrations did not create memory_feedback');
    const actual = definition(db);
    if (actual === expected) return { status: 'match' };
    const difference = actual == null ? 'is missing' : 'definition differs (check its columns or CHECK constraints)';
    return { status: 'mismatch', message: `memory_feedback ${difference} compared with the shipped migrations. Back up the database and ask a ccmem maintainer to help repair it.` };
  } finally {
    reference.close();
  }
}
