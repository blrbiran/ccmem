import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrentLink, getDataRoot } from '../paths.mjs';

/**
 * #686 (spec 2026-12-18-current-link-install-design.md): every installed surface names a path under
 * `<dataRoot>/current`, and switching code is one atomic rename of that link. This module owns the link primitives.
 */

/** The real root of the code running this module (Node has already resolved symlinks in import.meta.url). */
export const CODE_ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));

function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** The raw target of a symlink, or null when the path is absent. A non-link refuses. */
export function readLinkOrNull(link) {
  const entry = lstatOrNull(link);
  if (!entry) return null;
  if (!entry.isSymbolicLink()) throw new Error(`not-a-symlink:${link}`);
  return readlinkSync(link);
}

/** The real directory a link resolves to, or null when it is absent or dangling. */
export function resolveLinkOrNull(link) {
  try {
    return realpathSync(link);
  } catch {
    return null;
  }
}

/**
 * Point `link` at `target` with one rename: a sibling temp link is created and renamed over the old entry, so a reader
 * sees the old or the new target, never a missing link. The temp link is removed when the rename fails.
 */
export function swapLink(link, target) {
  const temp = path.join(path.dirname(link), `.${path.basename(link)}.tmp-${randomUUID().slice(0, 8)}`);
  symlinkSync(target, temp);
  try {
    renameSync(temp, link);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* best effort; the name is unique */ }
    throw error;
  }
}

/** The target to store for a code root: relative inside the data root (survives a data-root move), else absolute. */
export function linkTargetFor(link, codeRoot) {
  // Compare real paths: the data root may be reached through a symlink (/tmp -> /private/tmp) and codeRoot is real.
  const relative = path.relative(resolveLinkOrNull(path.dirname(link)) ?? path.dirname(link), codeRoot);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : codeRoot;
}

/**
 * Make sure `<dataRoot>/current` exists and return its path (the path installers write). Absent: created pointing at
 * `codeRoot` (a first install from a checkout is dev mode). Present: left alone. Not a symlink: refused.
 */
export function ensureCurrentLink({ dataRoot = getDataRoot(), codeRoot = CODE_ROOT } = {}) {
  if (process.env.CCMEM_TEST_MODE === '1' && process.env.CCMEM_DATA_ROOT === undefined) {
    throw new Error('current-link-real-path-refused: set CCMEM_DATA_ROOT under CCMEM_TEST_MODE');
  }
  const link = getCurrentLink(dataRoot);
  const entry = lstatOrNull(link);
  if (entry) {
    if (!entry.isSymbolicLink()) throw new Error(`current-link-not-symlink:${link}`);
    return { link, created: false, target: readlinkSync(link) };
  }
  // A v1 `release use` recorded a selection the surfaces may still name; which tree wins is the human's choice.
  if (existsSync(path.join(dataRoot, 'release-state.json'))) {
    throw new Error(`current-link-legacy-selection:${path.join(dataRoot, 'release-state.json')}`);
  }
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const target = linkTargetFor(link, codeRoot);
  swapLink(link, target);
  return { link, created: true, target };
}
