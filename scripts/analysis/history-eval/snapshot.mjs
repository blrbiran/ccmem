/**
 * Private files of an evaluation bundle, its credential-free config, and the project a case was asked in (spec
 * 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1: MUST 1, SUGGEST 7).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

import { resolveProjectKey } from '../../lib/project-key.mjs';

const SECRET_KEY = /api_key|token|secret|password/i;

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
