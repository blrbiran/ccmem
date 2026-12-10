import { createHash } from 'node:crypto';
import { accessSync, constants, closeSync, lstatSync, openSync, readFileSync as readFileSyncSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readFile, readdir, readlink, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDataRoot } from '../paths.mjs';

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

/** The runnable entries a release must contain; everything else in a checkout is tests, docs or data. */
const SOURCE_ENTRIES = ['scripts', 'bin', 'hooks', 'commands', '.claude-plugin', 'package.json', 'package-lock.json', 'config.default.json'];
const BUILD_INFO = 'build-info.json';
const BUILD_SCHEMA = 'ccmem-build-info-v1';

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

async function sha256File(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function walkFiles(root, base = root, out = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) await walkFiles(full, base, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function releaseId(now, label) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const safe = label === null || label === undefined ? '' : `-${String(label).replace(/[^A-Za-z0-9._-]+/g, '_')}`;
  return `${stamp}${safe}`;
}

export async function cmdAdminReleaseBuild({ repoRoot = repoRootFromModule(), label = null, now = Date.now() } = {}) {
  const id = releaseId(now, label);
  const dir = path.join(releasesDir(), id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const missing = [];
  for (const entry of SOURCE_ENTRIES) {
    const source = path.join(repoRoot, entry);
    if (!existsSync(source)) {
      missing.push(entry);
      continue;
    }
    await cp(source, path.join(dir, entry), { recursive: true, force: true });
  }
  const files = {};
  for (const rel of (await walkFiles(dir)).sort()) files[rel] = await sha256File(path.join(dir, rel));
  const build = {
    schema: BUILD_SCHEMA,
    id,
    commit: gitHead(repoRoot),
    builtAt: new Date(now).toISOString(),
    node: process.version,
    sourceRoot: repoRoot,
    missing,
    dependencyClosure: {
      packageLock: files['package-lock.json'] ?? null,
      nodeModules: 'not-bundled'
    },
    files
  };
  await writeFile(path.join(dir, BUILD_INFO), `${JSON.stringify(build, null, 2)}\n`, { mode: 0o600 });
  return { id, dir, files: Object.keys(files).length, missing };
}

async function readBuild(id) {
  // An id is a directory name under releases/; traversal or a separator is refused before any path is joined.
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') throw new Error(`release-build-info-invalid:${id}`);
  const dir = path.join(releasesDir(), id);
  if (path.dirname(dir) !== releasesDir()) throw new Error(`release-build-info-invalid:${id}`);
  const info = JSON.parse(await readFile(path.join(dir, BUILD_INFO), 'utf8'));
  if (info.schema !== BUILD_SCHEMA || info.id !== id) throw new Error(`release-build-info-invalid:${id}`);
  return { dir, info };
}

function verifyRelease(dir, info) {
  // Synchronous re-hash: `release show --verify` is a person's diagnostic, not a routine gate.
  const mismatched = [];
  for (const [rel, expected] of Object.entries(info.files)) {
    const file = path.join(dir, rel);
    try {
      const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
      if (actual !== expected) mismatched.push(rel);
    } catch {
      mismatched.push(rel);
    }
  }
  return mismatched;
}

export async function cmdAdminReleaseList() {
  if (!existsSync(releasesDir())) return [];
  const entries = (await readdir(releasesDir(), { withFileTypes: true })).filter((entry) => entry.isDirectory());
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
const LAUNCHD_LABEL = 'com.ccmem.daemon';

function statePath() {
  return path.join(getDataRoot(), 'release-state.json');
}
function pluginLinkPath() {
  return process.env.CCMEM_PLUGIN_LINK ?? path.join(os.homedir(), '.claude', 'plugins', 'ccmem');
}
function binLinkPath() {
  return process.env.CCMEM_BIN_LINK ?? '/usr/local/bin/ccmem';
}
function launchAgentPath() {
  return path.join(process.env.CCMEM_LAUNCHAGENT_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents'), `${LAUNCHD_LABEL}.plist`);
}
function launchCtlBin() {
  return process.env.CCMEM_LAUNCHCTL_BIN ?? 'launchctl';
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
  return text.replace(pattern, `<string>${escapeXml(newMain)}</string>`);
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

/**
 * `release use <id>`: verify the release, back up and rewrite the plist, switch the two symlinks, then commit the state
 * atomically. A refusal or a failure before the state commit leaves the previous deployment (and the old state) intact; a
 * failure during the switch restores what it changed, or keeps the state so `rollback` can still reach the previous
 * deployment.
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

  const plugin = pluginLinkPath();
  const bin = binLinkPath();
  const plist = launchAgentPath();
  assertRedirected(plugin, bin, plist);
  if (!existsSync(plist)) throw new Error(`release-plist-missing:${plist}`);
  const pluginTarget = await linkTargetOrNull(plugin);
  const binTarget = await linkTargetOrNull(bin);

  // Everything that can refuse runs before the first mutation.
  const plistMode = lstatSync(plist).mode & 0o777;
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
  const nextState = `${statePath()}.next`;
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
  if (!existsSync(statePath())) throw new Error('release-no-previous');
  const state = JSON.parse(await readFile(statePath(), 'utf8'));
  if (state?.schema !== STATE_SCHEMA || !state.previous) throw new Error('release-no-previous');
  const { plugin, bin, plist } = state.previous;

  // Verify everything before the first mutation: a rollback must not half-restore.
  if (!existsSync(plist.backup)) throw new Error(`release-backup-missing:${plist.backup}`);
  for (const entry of [plugin, bin]) {
    if (entry.target === null) continue;
    const target = await lstat(entry.target).catch(() => null);
    if (!target) throw new Error(`release-target-missing:${entry.target}`);
  }

  await copyFile(plist.backup, plist.path);
  for (const entry of [plugin, bin]) {
    if (entry.target === null) await unlink(entry.path).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
    else await switchLink(entry.path, entry.target);
  }
  await unlink(statePath());
  if (restart) await reloadDaemon(plist.path, null);
  return { restored: { plugin: plugin.target, bin: bin.target, plist: plist.path }, restarted: restart };
}