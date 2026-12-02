/**
 * Frozen memory snapshot + frozen config for an evaluation bundle (spec 2026-12-02-eval-corpus-pooled-model-labels-design.md
 * §2 and Revision 1: MUST 1, SUGGEST 4, 6, 7).
 *
 * The source store is opened read-only and copied with VACUUM INTO under umask 077 -- the approach of db.mjs
 * createMigrationBackup, which cannot be called as is because it publishes its snapshot next to the source. Everything
 * after the copy (dropping expired rows) runs on the copy, never on the source.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { getSchemaVersion } from '../../lib/db.mjs';
import { resolveProjectKey } from '../../lib/project-key.mjs';

const SECRET_KEY = /api_key|token|secret|password/i;

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** A directory created 0700; one that already exists keeps its mode (it is the owner's). */
export function ensurePrivateDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** A file created 0600; an existing file keeps its mode. */
export function writePrivate(file, text) {
  if (existsSync(file)) writeFileSync(file, text);
  else writeFileSync(file, text, { mode: 0o600 });
}

/** The config with every credential-shaped key removed, recursively: no credential enters a bundle. */
export function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key)).map(([key, inner]) => [key, stripSecrets(inner)]));
}

/**
 * Copy `sourceDbPath` into `<bundleDir>/snapshot.db` and the owner's config into `<bundleDir>/config.json`.
 * `asOf` (ms) is recorded; rows already expired at asOf are deleted from the copy, because retrieval filters them by the
 * wall clock and a replay days later must see the same population.
 */
export function buildSnapshot({ sourceDbPath, sourceConfigPath, bundleDir, asOf }) {
  ensurePrivateDir(bundleDir);
  const snapshotPath = path.join(bundleDir, 'snapshot.db');
  if (existsSync(snapshotPath)) throw new Error(`E_EVAL_BUNDLE: ${snapshotPath} already exists; a changed snapshot is a new bundle`);
  const source = new DatabaseSync(sourceDbPath, { readOnly: true });
  let schemaVersion;
  try {
    schemaVersion = getSchemaVersion(source);
    const oldUmask = process.umask(0o077);
    try { source.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`); }
    finally { process.umask(oldUmask); }
  } finally {
    source.close();
  }
  chmodSync(snapshotPath, 0o600);

  const copy = new DatabaseSync(snapshotPath);
  let expiredDropped;
  try {
    expiredDropped = Number(copy.prepare('DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?').run(asOf).changes);
    copy.exec('PRAGMA journal_mode = DELETE');
  } finally {
    copy.close();
  }

  const ownerConfig = existsSync(sourceConfigPath) ? JSON.parse(readFileSync(sourceConfigPath, 'utf8')) : {};
  const configPath = path.join(bundleDir, 'config.json');
  writePrivate(configPath, `${JSON.stringify(stripSecrets(ownerConfig), null, 2)}\n`);
  return { snapshotPath, configPath, schemaVersion, expiredDropped, asOf };
}

/**
 * Where a case's prompt was asked (Revision 1, SUGGEST 7): the project key the same session's memories carry in the
 * snapshot (the most frequent), else the key of its cwd when that directory still exists, else null (case dropped).
 */
export function resolveCaseProject(db, testCase, { resolve = resolveProjectKey } = {}) {
  if (testCase.sessionId) {
    const row = db.prepare(`SELECT project_key, COUNT(*) AS n FROM memories
      WHERE session_id = ? AND project_key IS NOT NULL AND project_key <> ''
      GROUP BY project_key ORDER BY n DESC, project_key LIMIT 1`).get(testCase.sessionId);
    if (row) return { projectKey: row.project_key, projectKeySource: 'session-memories' };
  }
  if (testCase.cwd && existsSync(testCase.cwd)) return { projectKey: resolve(testCase.cwd), projectKeySource: 'cwd' };
  return null;
}
