import os from 'node:os';
import path from 'node:path';

/**
 * The one place that decides where ccmem's files live.
 *
 * db.mjs re-exports getDataRoot() for its existing importers; config.mjs needs
 * the same answer but cannot import db.mjs, which already imports config.mjs.
 * Resolving it separately in each would be two sources of truth for one
 * location — and Finding 12 is what that costs: the config file and the store
 * drifted apart, so half the processes ran a different embedding provider
 * against the same database and retrieval degraded to lexical in silence.
 *
 * #695: every other module that needs the default (the plist planner, the eval
 * tools' production-store guards) asks defaultDataRoot() here, so moving the
 * default means editing this file plus a data migration.
 */
export function defaultDataRoot(home = os.homedir()) {
  return path.join(home, '.claude', 'ccmem');
}

export function getDataRoot() {
  return process.env.CCMEM_DATA_ROOT ?? defaultDataRoot();
}

/** The config file that belongs to the store at getDataRoot(). */
export function getConfigPath() {
  return path.join(getDataRoot(), 'config.json');
}

/**
 * #686: the stable code route. Every installed surface names a path under this link; `release use` and `rollback`
 * move only it (spec 2026-12-18-current-link-install-design.md).
 */
export function getCurrentLink(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'current');
}

/** The rollback edge: the target `current` had before the last switch. */
export function getPreviousLink(dataRoot = getDataRoot()) {
  return path.join(dataRoot, 'previous');
}

/** Offline evaluation bundles (scripts/analysis/history-eval.mjs); CCMEM_EVAL_DIR redirects. */
export function defaultEvalDir(home = os.homedir()) {
  return path.join(home, '.claude', 'ccmem-eval');
}

export function getEvalDir() {
  return process.env.CCMEM_EVAL_DIR ?? defaultEvalDir();
}
