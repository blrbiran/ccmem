import { constants as bufferLimits } from 'node:buffer';
import { createHash } from 'node:crypto';
import { accessSync, constants, closeSync, lstatSync, openSync, readFileSync as readFileSyncSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDataRoot } from '../paths.mjs';
import { readRegularBytes } from './release-file.mjs';

/** Read a plist without following a symlink; a symlinked plist is refused (writing through it would replace the link). */
function readPlistText(plist) {
  if (lstatSync(plist).isSymbolicLink()) throw new Error(`release-plist-symlink:${plist}`);
  const fd = openSync(plist, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSyncSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Under test mode, never act on the default installation paths. A criterion that forgot an override must fail loudly. */
function assertRedirected(plugin, bin, plist) {
  if (process.env.CCMEM_TEST_MODE !== '1') return;
  const realPlugin = path.join(os.homedir(), '.claude', 'plugins', 'ccmem');
  const realBin = '/usr/local/bin/ccmem';
  const realLaunchAgentDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  if (plugin === realPlugin || bin === realBin || path.dirname(plist) === realLaunchAgentDir) {
    throw new Error('release-use-real-path-refused');
  }
}

/**
 * Issue #644 round eleven (master spec 2026-12-07 §9.16.D, S11-2): ccmem has no `dist` and is loaded from a working-tree
 * symlink, so a "previous deployment" did not exist to roll back to. This module makes one: `release build` snapshots the
 * runnable tree into `<dataRoot>/releases/<id>/` with a `build-info.json` and a per-file manifest, and `release show
 * --verify` re-hashes it. `release use` (switching the plugin symlink, the bin link and the daemon plist) is deliberately
 * not here: it rewrites the installed plist and restarts the daemon, so it gets its own spec and review.
 *
 * The artifact is a tree snapshot plus the dependency identity (`package-lock.json` hash); node_modules is not bundled
 * because ccmem's core runs on node built-ins and its optional embedding providers are not the daemon's critical path.
 */
export const RELEASE_USAGE = 'ccmem admin release <build [--label <name>]|list [--json]|show <id> [--verify] [--json]|use <id> [--restart]|rollback [--restart]>';

/** A public release ID: the shape `build` accepts and `list`/`show` can look up (staging names excluded). */
export function isCanonicalReleaseId(id) {
  return typeof id === 'string' && CANONICAL_ID.test(id) && id !== '.' && id !== '..' && !RESERVED_ID.test(id);
}

/** The runnable entries a release must contain; everything else in a checkout is tests, docs or data. */
const SOURCE_DIRS = ['scripts', 'bin', 'hooks', 'commands', '.claude-plugin'];
const SOURCE_FILES = ['package.json', 'package-lock.json', 'config.default.json'];
const RELEASE_REQUIRED_FILES = [...SOURCE_FILES, '.claude-plugin/plugin.json', 'hooks/hooks.json', 'scripts/hook.mjs', 'scripts/cli.mjs', 'scripts/daemon/main.mjs', 'bin/ccmem'];
const BUILD_INFO = 'build-info.json';
const BUILD_SCHEMA = 'ccmem-build-info-v1';
const RESERVED_ID = /^\.(claim|stage)-/i;
const CANONICAL_ID = /^[A-Za-z0-9._-]+$/;

export function releasesDir() {
  return path.join(getDataRoot(), 'releases');
}

function repoRootFromModule() {
  // scripts/lib/admin/release.mjs -> the repository root.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
}

function gitHead(root) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

async function lstatOrAbsent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  }
}

function assertOwnedDirectory(dir, entry, forbiddenMode) {
  if (!entry?.isDirectory() || (entry.mode & forbiddenMode) !== 0 ||
      (process.getuid && entry.uid !== process.getuid())) throw new Error(`release-root-unsafe:${dir}`);
}

async function releaseRoot(create = false) {
  const root = path.resolve(releasesDir());
  const parent = path.dirname(root);
  if (create) await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentEntry = await lstatOrAbsent(parent);
  if (!parentEntry) return null;
  assertOwnedDirectory(parent, parentEntry, 0o022);
  if (create) {
    try {
      await mkdir(root, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  const entry = await lstatOrAbsent(root);
  if (!entry && !create) return null;
  // A v1 builder could publish under an existing 0755 root. Reading those releases does not grant publication access.
  assertOwnedDirectory(root, entry, create ? 0o077 : 0o022);
  return root;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function copyPayload(source, stage, rel, files) {
  const src = path.join(source, rel);
  const dest = path.join(stage, rel);
  const entry = await lstatOrAbsent(src);
  if (!entry) throw new Error(`release-incomplete:${rel}`);
  if (entry.isDirectory()) {
    await mkdir(dest, { mode: 0o700 });
    for (const name of await readdir(src)) await copyPayload(source, stage, `${rel}/${name}`, files);
  } else if (entry.isFile()) {
    const bytes = await readFile(src);
    await writeFile(dest, bytes, { mode: entry.mode & 0o111 ? 0o700 : 0o600, flag: 'wx' });
    files.set(rel, sha256(bytes));
  } else {
    throw new Error(`release-source-type:${rel}`);
  }
}

function releaseId(now, label) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const safe = label === null || label === undefined ? '' : `-${String(label).replace(/[^A-Za-z0-9._-]+/g, '_')}`;
  return `${stamp}${safe}`;
}

export async function cmdAdminReleaseBuild({ repoRoot = repoRootFromModule(), label = null, now = Date.now() } = {}) {
  const id = releaseId(now, label);
  const root = await releaseRoot(true);
  const dir = path.join(root, id);
  const claim = path.join(root, `.claim-${id}`);
  try {
    await mkdir(claim, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`release-busy:${id}: choose a fresh ID`);
    throw error;
  }

  let stage;
  let result;
  let failure;
  try {
    const candidate = path.join(root, `.stage-${randomUUID()}`);
    await mkdir(candidate, { mode: 0o700 });
    stage = candidate;
    const payload = new Map();
    for (const entry of [...SOURCE_DIRS, ...SOURCE_FILES]) await copyPayload(repoRoot, stage, entry, payload);
    const missing = RELEASE_REQUIRED_FILES.filter(file => !payload.has(file));
    if (missing.length) throw new Error(`release-incomplete:${missing.join(',')}`);
    const files = Object.fromEntries([...payload.keys()].sort().map(rel => [rel, payload.get(rel)]));
    const build = {
      schema: BUILD_SCHEMA,
      id,
      commit: gitHead(repoRoot),
      builtAt: new Date(now).toISOString(),
      node: process.version,
      sourceRoot: repoRoot,
      missing,
      dependencyClosure: { packageLock: files['package-lock.json'], nodeModules: 'not-bundled' },
      files
    };
    await writeFile(path.join(stage, BUILD_INFO), buildInfoText(build), { mode: 0o600, flag: 'wx' });
    const mismatched = verifyRelease(stage, readBuildInfo(stage, id));
    if (mismatched.length) throw new Error(`release-invalid:${id}:${mismatched.join(',')}`);

    // Local atomic rename under the claim protects against cooperating publishers, not another writer ignoring it.
    if (await lstatOrAbsent(dir)) throw new Error(`release-exists:${id}: choose a fresh ID`);
    await rename(stage, dir);
    stage = undefined;
    result = { id, dir, files: payload.size, missing };
  } catch (error) {
    failure = error;
  }

  const residue = [];
  if (stage) {
    try { await rm(stage, { recursive: true, force: true }); }
    catch (error) { residue.push(`${stage}: ${error.message}`); }
  }
  try { await rmdir(claim); }
  catch (error) { residue.push(`${claim}: ${error.message}`); }
  if (failure) {
    if (residue.length) throw new Error(`${failure.message}; cleanup failed: ${residue.join('; ')}`, { cause: failure });
    throw failure;
  }
  if (residue.length) result.cleanupWarning = `release-published-with-residue:${id}: ${residue.join('; ')}`;
  return result;
}

function buildInfoText(info) {
  return `${JSON.stringify(info, null, 2)}\n`;
}

function isPayloadPath(rel) {
  const parts = rel.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f\x7f]/.test(part))) return false;
  return parts.length === 1 ? SOURCE_FILES.includes(rel) : SOURCE_DIRS.includes(parts[0]);
}

function isMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readBuildInfo(dir, id, readBytes = readFileSync) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error('not a release directory');
    const file = path.join(dir, BUILD_INFO);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('not a regular build-info file');
    const raw = readBytes(file);
    const info = JSON.parse(raw.toString('utf8'));
    // Compare bytes so v1 round-tripping rejects duplicate keys as well as lossy UTF-8 decoding.
    if (!isMap(info) || !raw.equals(Buffer.from(buildInfoText(info))) || info.schema !== BUILD_SCHEMA || info.id !== id ||
        typeof info.commit !== 'string' || !/^(unknown|[0-9a-f]{40}|[0-9a-f]{64})$/.test(info.commit) ||
        typeof info.builtAt !== 'string' || new Date(info.builtAt).toISOString() !== info.builtAt ||
        typeof info.node !== 'string' || !info.node || typeof info.sourceRoot !== 'string' || !info.sourceRoot ||
        !Array.isArray(info.missing) || info.missing.length || !isMap(info.files) ||
        !isMap(info.dependencyClosure) || info.dependencyClosure.nodeModules !== 'not-bundled' ||
        !Object.hasOwn(info.files, 'package-lock.json') || info.dependencyClosure.packageLock !== info.files['package-lock.json'] ||
        Object.entries(info.files).some(([rel, hash]) => !isPayloadPath(rel) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('invalid fields');
    }
    return info;
  } catch (error) {
    throw new Error(`release-build-info-invalid:${id}:${error.message}`, { cause: error });
  }
}

async function readBuild(id, readBytes) {
  // Claim and staging names are not public IDs, even if a stage contains a generated manifest.
  if (!isCanonicalReleaseId(id)) {
    throw new Error(`release-build-info-invalid:${id}`);
  }
  const root = await releaseRoot();
  if (!root) throw new Error(`release-build-info-invalid:${id}`);
  const dir = path.join(root, id);
  return { dir, info: readBuildInfo(dir, id, readBytes) };
}

function verifyRelease(dir, info, { readBytes = readFileSync, list = readdirSync } = {}) {
  const expected = new Set(Object.keys(info.files));
  const directories = new Set();
  for (const rel of expected) {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) directories.add(rel.slice(0, slash));
  }
  const mismatched = new Set(RELEASE_REQUIRED_FILES.filter(rel => !expected.has(rel)));
  for (const name of SOURCE_DIRS) if (!directories.has(name)) mismatched.add(name);

  function walk(parent) {
    for (const name of list(path.join(dir, parent))) {
      if (!parent && name === BUILD_INFO) continue;
      const rel = parent ? `${parent}/${name}` : name;
      const file = path.join(dir, rel);
      try {
        const entry = lstatSync(file);
        if (entry.isDirectory() && directories.has(rel)) {
          walk(rel);
        } else if (!expected.delete(rel) || !entry.isFile() || entry.nlink !== 1 || sha256(readBytes(file)) !== info.files[rel]) {
          mismatched.add(rel);
        } else if (rel === 'bin/ccmem') {
          accessSync(file, constants.X_OK);
        }
      } catch {
        mismatched.add(rel);
      }
    }
  }

  // Walk actual spellings, never open a path constructed from metadata. Filesystems that fold names cannot alias a key.
  walk('');
  return [...new Set([...mismatched, ...expected])].sort();
}

/** The inspection budget applies only to the opt-in observer. The verifier still walks actual directory entries. */
export async function verifyReleaseForInspection(id, { readMetadata, readBytes, list }) {
  const { dir, info } = await readBuild(id, readMetadata);
  const mismatched = verifyRelease(dir, info, { readBytes, list });
  const bad = new Set(mismatched);
  return {
    dir,
    mismatchCount: mismatched.length,
    requiredMissing: RELEASE_REQUIRED_FILES.filter(file => !Object.hasOwn(info.files, file) || bad.has(file)),
    hasVerifiedFile: file => Object.hasOwn(info.files, file) && !bad.has(file)
  };
}

export async function cmdAdminReleaseList() {
  const root = await releaseRoot();
  if (!root) return [];
  const entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && !RESERVED_ID.test(entry.name));
  const rows = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const { info } = await readBuild(entry.name);
      rows.push({ id: info.id, builtAt: info.builtAt, commit: info.commit, files: Object.keys(info.files).length });
    } catch {
      rows.push({ id: entry.name, builtAt: null, commit: null, files: 0 });
    }
  }
  return rows;
}

export async function cmdAdminReleaseShow(id, { verify = false } = {}) {
  const { dir, info } = await readBuild(id);
  const rows = {
    id: info.id,
    dir,
    builtAt: info.builtAt,
    commit: info.commit,
    node: info.node,
    files: Object.keys(info.files).length,
    missing: info.missing ?? [],
    dependencyClosure: info.dependencyClosure
  };
  if (verify) rows.mismatched = verifyRelease(dir, info);
  return rows;
}

/**
 * `store backup`: one `VACUUM INTO` snapshot beside global.db, named the way the handoff's manual backups are
 * (`global.db.bak.<ms>`), so an operator's existing globs keep working. Refuses to overwrite an existing file.
 */
export async function cmdAdminStoreBackup(db, { dbPath, now = Date.now() } = {}) {
  if (!dbPath) throw new Error('store-backup-needs-a-path');
  const target = `${dbPath}.bak.${now}`;
  if (existsSync(target)) throw new Error(`store-backup-exists:${target}`);
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  const info = await stat(target);
  return { path: target, bytes: info.size };
}

// --- release use / rollback (spec 2026-12-10-release-use-design.md) -----------------------------------------------

const STATE_SCHEMA = 'ccmem-release-state-v1';
const MAX_SELECTION_BYTES = 256 * 1024;
export const LAUNCHD_LABEL = 'com.ccmem.daemon';

function statePath() {
  return path.join(getDataRoot(), 'release-state.json');
}

async function assertNoPendingSelection(nextState) {
  // Legacy residue cannot distinguish an interrupted route change from a write with no routed effects.
  try {
    await lstat(nextState);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw new Error('release-selection-pending-unreadable');
  }
  throw new Error('release-selection-pending');
}

function selectionTime(state) {
  const time = typeof state.at === 'string' ? Date.parse(state.at) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === state.at ? time : null;
}

function validPreviousTarget(target) {
  return target === null || (typeof target === 'string' && target.length > 0);
}

function readRecordedSelection() {
  try {
    const bytes = readRegularBytes(statePath(), MAX_SELECTION_BYTES);
    // Keep a BOM visible to JSON.parse, just as in rollback's UTF-8 read.
    const state = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    const previous = state?.previous;
    const absolute = file => typeof file === 'string' && path.isAbsolute(file);
    if (state?.schema !== STATE_SCHEMA || !isCanonicalReleaseId(state.current) || selectionTime(state) === null ||
        !absolute(previous?.plugin?.path) || !validPreviousTarget(previous.plugin.target) ||
        !absolute(previous?.bin?.path) || !validPreviousTarget(previous.bin.target) ||
        !absolute(previous?.plist?.path) || !absolute(previous.plist.backup)) {
      throw new Error('invalid selection shape');
    }
    return state;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('release-selection-invalid');
  }
}

export function pluginLinkPath() {
  return process.env.CCMEM_PLUGIN_LINK ?? path.join(os.homedir(), '.claude', 'plugins', 'ccmem');
}
export function binLinkPath() {
  return process.env.CCMEM_BIN_LINK ?? '/usr/local/bin/ccmem';
}
export function launchAgentPath() {
  return path.join(process.env.CCMEM_LAUNCHAGENT_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents'), `${LAUNCHD_LABEL}.plist`);
}
function launchCtlBin() {
  return process.env.CCMEM_LAUNCHCTL_BIN ?? 'launchctl';
}

function releaseRoutes() {
  const routes = { plugin: pluginLinkPath(), bin: binLinkPath(), plist: launchAgentPath() };
  assertRedirected(routes.plugin, routes.bin, routes.plist);
  for (const file of Object.values(routes)) {
    if (!path.isAbsolute(file)) throw new Error(`release-route-not-absolute:${JSON.stringify(file)}`);
  }
  return routes;
}

async function preflightStat(file, lookup, prefix) {
  try {
    return await lookup(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    const reason = error?.code === 'ENOTDIR' ? 'not-directory' : 'inaccessible';
    throw new Error(`${prefix}-${reason}:${JSON.stringify(file)}`);
  }
}

function preflightAccess(file, mode, reason) {
  try {
    accessSync(file, mode);
  } catch {
    throw new Error(`${reason}:${JSON.stringify(file)}`);
  }
}

// This checks foreseeable failures on an unchanged filesystem, not a fence against late changes.
async function preflightReleaseRoutes({ plugin, bin, plist }, { rollback = false } = {}) {
  for (const parent of new Set([path.dirname(plugin), path.dirname(bin), path.dirname(plist)])) {
    const entry = await preflightStat(parent, stat, 'release-parent');
    if (!entry) throw new Error(`release-parent-missing:${JSON.stringify(parent)}`);
    if (!entry.isDirectory()) throw new Error(`release-parent-not-directory:${JSON.stringify(parent)}`);
    preflightAccess(parent, constants.W_OK | constants.X_OK, 'release-parent-not-writable');
  }
  for (const link of [plugin, bin]) {
    // A trailing separator names a directory, even if lstat would report that it is absent.
    if (link.endsWith(path.sep)) throw new Error(`release-link-not-symlink:${JSON.stringify(link)}`);
    const entry = await preflightStat(link, lstat, 'release-link');
    if (entry && !entry.isSymbolicLink()) throw new Error(`release-link-not-symlink:${link}`);
  }
  const entry = await preflightStat(plist, lstat, 'release-plist');
  if (!entry) {
    if (!rollback) throw new Error(`release-plist-missing:${plist}`);
    return null;
  }
  if (entry.isSymbolicLink()) throw new Error(`release-plist-symlink:${plist}`);
  if (!entry.isFile()) throw new Error(`release-plist-not-regular:${JSON.stringify(plist)}`);
  // Use reads and renames the plist. Legacy rollback copies into the existing file.
  if (rollback) preflightAccess(plist, constants.W_OK, 'release-plist-not-writable');
  else preflightAccess(plist, constants.R_OK, 'release-plist-not-readable');
  return entry;
}

function assertRollbackRoutes(state, routes) {
  for (const [name, file] of Object.entries(routes)) {
    if (state.previous[name]?.path !== file) throw new Error('release-rollback-route-mismatch');
  }
}

async function rollbackLinks(previous, routes) {
  const links = [[routes.plugin, previous.plugin.target], [routes.bin, previous.bin.target]];
  for (const [file, target] of links) {
    if (target === null) continue;
    if (!validPreviousTarget(target)) throw new Error('release-no-previous');
    // Resolve relative targets as the filesystem will after restoration. Join without folding '..' across symlinks.
    const location = path.isAbsolute(target) ? target : `${path.dirname(file)}${path.sep}${target}`;
    if (!(await stat(location).catch(() => null))) throw new Error(`release-target-missing:${JSON.stringify(file)}`);
  }
  return links;
}

async function rollbackBackupPath(state) {
  const time = selectionTime(state);
  if (time === null) throw new Error('release-rollback-backup-mismatch');
  const root = path.join(getDataRoot(), 'release-backups');
  const backup = path.join(root, `${time}.plist`);
  // A v1 record is a claim; neither the backup directory nor the filename comes from it.
  if (state.previous.plist.backup !== backup) throw new Error('release-rollback-backup-mismatch');
  const dir = await preflightStat(root, lstat, 'release-backup-root');
  if (!dir) throw new Error(`release-backup-missing:${JSON.stringify(backup)}`);
  if (!dir.isDirectory()) throw new Error(`release-backup-root-not-directory:${JSON.stringify(root)}`);
  const entry = await preflightStat(backup, lstat, 'release-backup');
  if (!entry) throw new Error(`release-backup-missing:${JSON.stringify(backup)}`);
  if (!entry.isFile() || entry.nlink !== 1) throw new Error(`release-backup-not-regular:${JSON.stringify(backup)}`);
  preflightAccess(backup, constants.R_OK, 'release-backup-not-readable');
  return backup;
}

async function linkTargetOrNull(linkPath) {
  try {
    return await readlink(linkPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null; // absent
    if (error?.code === 'EINVAL') throw new Error(`release-link-not-symlink:${linkPath}`);
    throw error;
  }
}

function escapeXml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Replace exactly the one daemon-main string a generated plist names; zero or several matches refuse. */
function rewritePlistMain(text, newMain) {
  const pattern = /<string>([^<]*scripts\/daemon\/main\.mjs)<\/string>/g;
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(`release-plist-ambiguous:${matches.length}`);
  return text.replace(pattern, () => `<string>${escapeXml(newMain)}</string>`);
}

async function writeFileAtomic(target, text, mode = 0o644) {
  const temp = `${target}.tmp-${randomUUID().slice(0, 8)}`;
  await writeFile(temp, text, { mode });
  await rename(temp, target);
}

async function switchLink(linkPath, target) {
  const parent = path.dirname(linkPath);
  if (!existsSync(parent)) throw new Error(`release-link-parent-missing:${parent}`);
  const temp = `${linkPath}.tmp-${randomUUID().slice(0, 8)}`;
  await symlink(target, temp);
  try {
    await rename(temp, linkPath);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/**
 * The plist on disk changed, so the loaded job must be re-read: `kickstart` restarts the job with the arguments launchd
 * already has, which is the old daemon. Boot out (ignore "not loaded") and bootstrap the plist, as `admin daemon install`
 * does; a bootstrap failure puts the caller's fallback plist back and loads it before rethrowing, so a failed switch does
 * not leave the daemon down on the new plist.
 */
async function reloadDaemon(plistPath, fallbackPlist) {
  const domain = `gui/${process.getuid()}`;
  const launchctl = launchCtlBin();
  try {
    execFileSync(launchctl, ['bootout', domain, plistPath], { stdio: 'pipe' });
  } catch {
    // Not loaded (launchctl exit 3) is fine: bootstrap loads it either way.
  }
  try {
    execFileSync(launchctl, ['bootstrap', domain, plistPath], { stdio: 'pipe' });
  } catch (error) {
    if (fallbackPlist && existsSync(fallbackPlist)) {
      await copyFile(fallbackPlist, plistPath);
      try {
        execFileSync(launchctl, ['bootstrap', domain, plistPath], { stdio: 'pipe' });
      } catch {
        // The original error is the one worth reporting; the daemon may need `admin daemon install`.
      }
    }
    throw error;
  }
}

function readRetryPlist(file) {
  try {
    // The legacy writer accepts plists larger than the receipt limit.
    return readRegularBytes(file, bufferLimits.MAX_LENGTH - 1);
  } catch {
    throw new Error('release-selection-plist-unreadable');
  }
}

/**
 * `release use <id>`: verify the release, back up and rewrite the plist, switch the two symlinks, then publish selection.
 * A repeat may confirm an existing disk selection without creating a new rollback edge. This is not recovery from
 * partial writes or proof that the daemon loaded that selection.
 */
export async function cmdAdminReleaseUse(id, { restart = false, now = Date.now() } = {}) {
  const { dir, info } = await readBuild(id);
  const mismatched = verifyRelease(dir, info);
  if (mismatched.length !== 0) throw new Error(`release-invalid:${id}:${mismatched.slice(0, 3).join(',')}`);
  if ((info.missing ?? []).length !== 0) throw new Error(`release-incomplete:${id}:${(info.missing ?? []).join(',')}`);
  const releaseMain = path.join(dir, 'scripts', 'daemon', 'main.mjs');
  const releaseBin = path.join(dir, 'bin', 'ccmem');
  if (!existsSync(releaseMain)) throw new Error(`release-incomplete:${id}:no-daemon`);
  try {
    accessSync(releaseBin, constants.X_OK);
  } catch {
    throw new Error(`release-incomplete:${id}:bin-not-executable`);
  }

  const routes = releaseRoutes();
  const { plugin, bin, plist } = routes;
  const plistMode = (await preflightReleaseRoutes(routes)).mode & 0o777;
  const pluginTarget = await linkTargetOrNull(plugin);
  const binTarget = await linkTargetOrNull(bin);
  const nextState = `${statePath()}.next`;
  await assertNoPendingSelection(nextState);
  const recorded = readRecordedSelection();
  if (recorded?.current === id) {
    assertRollbackRoutes(recorded, routes);
    if (pluginTarget !== dir || binTarget !== releaseBin) throw new Error('release-selection-drift');
    const backup = await rollbackBackupPath(recorded);
    await rollbackLinks(recorded.previous, routes);
    const expected = rewritePlistMain(readRetryPlist(backup).toString('utf8'), releaseMain);
    if (!readRetryPlist(plist).equals(Buffer.from(expected))) throw new Error('release-selection-drift');
    if (restart) {
      // Unlike a disk-only confirmation, reloading requires the operator still be able to roll back the plist.
      preflightAccess(plist, constants.W_OK, 'release-plist-not-writable');
      try {
        // This confirms B, not a new A -> B switch. Restoring only the historical A plist would break the selection.
        await reloadDaemon(plist, null);
      } catch {
        throw new Error('release-selected-reload-failed: disk selection unchanged; running state unknown');
      }
    }
    return { id, dir, plugin, bin, plist, restarted: restart, alreadySelected: true };
  }

  const newText = rewritePlistMain(readPlistText(plist), releaseMain);
  const backups = path.join(getDataRoot(), 'release-backups');
  await mkdir(backups, { recursive: true, mode: 0o700 });
  const plistBackup = path.join(backups, `${now}.plist`);
  await copyFile(plist, plistBackup);
  const state = {
    schema: STATE_SCHEMA,
    at: new Date(now).toISOString(),
    current: id,
    previous: {
      plugin: { path: plugin, target: pluginTarget },
      bin: { path: bin, target: binTarget },
      plist: { path: plist, backup: plistBackup }
    }
  };
  await writeFile(nextState, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });

  try {
    await writeFileAtomic(plist, newText, plistMode);
  } catch (error) {
    await unlink(nextState).catch(() => {});
    throw error;
  }

  const switched = [];
  try {
    for (const [linkPath, target] of [[plugin, dir], [bin, releaseBin]]) {
      await switchLink(linkPath, target);
      switched.push(linkPath);
    }
  } catch (error) {
    let restored = true;
    try { await copyFile(plistBackup, plist); } catch { restored = false; }
    for (const linkPath of switched.reverse()) {
      const previousTarget = linkPath === plugin ? pluginTarget : binTarget;
      try {
        if (previousTarget === null) await unlink(linkPath);
        else await switchLink(linkPath, previousTarget);
      } catch { restored = false; }
    }
    if (restored) await unlink(nextState).catch(() => {});
    else await rename(nextState, statePath()).catch(() => {});
    throw error;
  }

  await rename(nextState, statePath());
  if (restart) await reloadDaemon(plist, plistBackup);
  return { id, dir, plugin, bin, plist, restarted: restart };
}

/** `release rollback`: restore the deployment the last `use` recorded, then forget it (one step). */
export async function cmdAdminReleaseRollback({ restart = false } = {}) {
  await assertNoPendingSelection(`${statePath()}.next`);
  if (!existsSync(statePath())) throw new Error('release-no-previous');
  const state = JSON.parse(await readFile(statePath(), 'utf8'));
  if (state?.schema !== STATE_SCHEMA || !state.previous) throw new Error('release-no-previous');
  const routes = releaseRoutes();
  const previous = state.previous;
  assertRollbackRoutes(state, routes);
  await preflightReleaseRoutes(routes, { rollback: true });
  const backup = await rollbackBackupPath(state);
  const links = await rollbackLinks(previous, routes);

  await copyFile(backup, routes.plist);
  for (const [file, target] of links) {
    if (target === null) await unlink(file).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
    else await switchLink(file, target);
  }
  await unlink(statePath());
  if (restart) await reloadDaemon(routes.plist, null);
  return { restored: { plugin: previous.plugin.target, bin: previous.bin.target, plist: routes.plist }, restarted: restart };
}