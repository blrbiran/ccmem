import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, readdir, readlink, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getDataRoot } from '../paths.mjs';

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
const SOURCE_ENTRIES = ['scripts', 'bin', 'hooks', 'commands', 'package.json', 'package-lock.json', 'config.default.json'];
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
  const dir = path.join(releasesDir(), id);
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

function kickstart() {
  execFileSync(launchCtlBin(), ['kickstart', '-k', `gui/${process.getuid()}/${LAUNCHD_LABEL}`], { stdio: 'pipe' });
}

/**
 * `release use <id>`: verify the release, record the current deployment, back up and rewrite the plist, switch the two
 * symlinks, and (only with `--restart`) kickstart the daemon. A failure after the first mutation restores what it
 * changed; the state file is written before any mutation so a crash still leaves a rollback target.
 */
export async function cmdAdminReleaseUse(id, { restart = false, now = Date.now() } = {}) {
  const { dir, info } = await readBuild(id);
  const mismatched = verifyRelease(dir, info);
  if (mismatched.length !== 0) throw new Error(`release-invalid:${id}:${mismatched.slice(0, 3).join(',')}`);
  const releaseMain = path.join(dir, 'scripts', 'daemon', 'main.mjs');
  const releaseBin = path.join(dir, 'bin', 'ccmem');
  if (!existsSync(releaseMain)) throw new Error(`release-incomplete:${id}:no-daemon`);
  if (!existsSync(releaseBin)) throw new Error(`release-incomplete:${id}:no-bin`);

  const plugin = pluginLinkPath();
  const bin = binLinkPath();
  const plist = launchAgentPath();
  if (!existsSync(plist)) throw new Error(`release-plist-missing:${plist}`);
  const pluginTarget = await linkTargetOrNull(plugin);
  const binTarget = await linkTargetOrNull(bin);

  const backups = path.join(getDataRoot(), 'release-backups');
  await mkdir(backups, { recursive: true, mode: 0o700 });
  const plistBackup = path.join(backups, `${now}.plist`);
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
  await writeFile(statePath(), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });

  const newText = rewritePlistMain(readFileSync(plist, 'utf8'), releaseMain);
  try {
    await copyFile(plist, plistBackup);
    await writeFileAtomic(plist, newText);
  } catch (error) {
    await unlink(statePath()).catch(() => {});
    throw error;
  }

  const switched = [];
  try {
    for (const [linkPath, target] of [[plugin, dir], [bin, releaseBin]]) {
      await switchLink(linkPath, target);
      switched.push([linkPath, target]);
    }
  } catch (error) {
    // Put the plist and any already-switched link back before rethrowing.
    await copyFile(plistBackup, plist).catch(() => {});
    for (const [linkPath] of switched.reverse()) {
      const previousTarget = linkPath === plugin ? pluginTarget : binTarget;
      if (previousTarget === null) await unlink(linkPath).catch(() => {});
      else await switchLink(linkPath, previousTarget).catch(() => {});
    }
    await unlink(statePath()).catch(() => {});
    throw error;
  }

  if (restart) kickstart();
  return { id, dir, plugin, bin, plist, restarted: restart };
}

/** `release rollback`: restore the deployment the last `use` recorded, then forget it (one step). */
export async function cmdAdminReleaseRollback({ restart = false } = {}) {
  if (!existsSync(statePath())) throw new Error('release-no-previous');
  const state = JSON.parse(await readFile(statePath(), 'utf8'));
  if (state?.schema !== STATE_SCHEMA || !state.previous) throw new Error('release-no-previous');
  const { plugin, bin, plist } = state.previous;

  for (const entry of [plugin, bin]) {
    if (entry.target === null) {
      await unlink(entry.path).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
    } else {
      await switchLink(entry.path, entry.target);
    }
  }
  if (!existsSync(plist.backup)) throw new Error(`release-backup-missing:${plist.backup}`);
  await copyFile(plist.backup, plist.path);
  await unlink(statePath());
  if (restart) kickstart();
  return { restored: { plugin: plugin.target, bin: bin.target, plist: plist.path }, restarted: restart };
}