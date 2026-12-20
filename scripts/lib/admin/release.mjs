import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { getCurrentLink, getDataRoot, getPreviousLink } from '../paths.mjs';
import { getDbPath, getSchemaVersion, latestMigrationVersion } from '../db.mjs';
import { linkTargetFor, swapLink } from '../install/current.mjs';
import { waitForStartAllowingMigration } from '../../daemon/migration-marker.mjs';
import { LAUNCHD_LABEL, launchAgentPath, readSurfaces, remedyLine, surfacesOutside } from '../install/surfaces.mjs';

/**
 * Issue #644 round eleven (master spec 2026-12-07 §9.16.D, S11-2): ccmem has no `dist` and is loaded from a working-tree
 * symlink, so a "previous deployment" did not exist to roll back to. This module makes one: `release build` snapshots the
 * runnable tree into `<dataRoot>/releases/<id>/` with a `build-info.json` and a per-file manifest, and `release show
 * --verify` re-hashes it. `release use` / `rollback` move the one `<dataRoot>/current` link every installed surface
 * routes through (#686, spec 2026-12-18-current-link-install-design.md).
 *
 * The artifact is a tree snapshot plus the dependency identity (`package-lock.json` hash); node_modules is not bundled
 * because ccmem's core runs on node built-ins and its optional embedding providers are not the daemon's critical path.
 */
export const RELEASE_USAGE = 'ccmem admin release <build [--label <name>]|list [--json]|show <id> [--verify] [--json]|use <id> [--restart]|rollback [--restart]|status [--json]>';

/** A public release ID: the shape `build` accepts and `list`/`show` can look up (staging names excluded). */
export function isCanonicalReleaseId(id) {
  return typeof id === 'string' && CANONICAL_ID.test(id) && id !== '.' && id !== '..' && !RESERVED_ID.test(id);
}

/** The runnable entries a release must contain; everything else in a checkout is tests, docs or data. */
// #686: integrations/ is what the OMP and Pi loaders import; a tree without it cannot serve them through current.
const SOURCE_DIRS = ['scripts', 'bin', 'hooks', 'commands', '.claude-plugin', 'integrations'];
const SOURCE_FILES = ['package.json', 'package-lock.json', 'config.default.json'];
const RELEASE_REQUIRED_FILES = [...SOURCE_FILES, '.claude-plugin/plugin.json', 'hooks/hooks.json', 'scripts/hook.mjs', 'scripts/cli.mjs', 'scripts/daemon/main.mjs', 'bin/ccmem', 'integrations/omp/ccmem-extension.ts', 'integrations/pi/ccmem-extension.ts'];
const BUILD_INFO = 'build-info.json';
const BUILD_SCHEMA = 'ccmem-build-info-v1';
const RESERVED_ID = /^\.(claim|stage)-/i;
const CANONICAL_ID = /^[A-Za-z0-9._-]+$/;

export function releasesDir() {
  return path.join(getDataRoot(), 'releases');
}

function realOrSelf(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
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
  // Spec 2026-12-21 §9 B1: a release is built from a checkout. A source inside the releases directory (a PATH call
  // that reached a release without coming from a checkout) would re-snapshot an installed release under a new id.
  const releasesReal = realOrSelf(releasesDir());
  const sourceReal = realOrSelf(repoRoot);
  if (sourceReal === releasesReal || sourceReal.startsWith(`${releasesReal}${path.sep}`)) {
    throw new Error(`release-build-source-is-a-release:${sourceReal}: build from a checkout (run <checkout>/bin/ccmem admin release build)`);
  }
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

// --- release use / rollback / status (spec 2026-12-18-current-link-install-design.md) -------------------------------

export { LAUNCHD_LABEL };

function launchCtlBin() {
  return process.env.CCMEM_LAUNCHCTL_BIN ?? 'launchctl';
}

/** The tree a code link resolves to, or null when absent or dangling. */
function resolved(link) {
  try {
    return realpathSync(link);
  } catch {
    return null;
  }
}

/** Read-only store facts a switch must respect: the schema the store is at, and the daemon's recorded startup. */
function readStore() {
  const file = getDbPath();
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const kv = key => {
      const hasKv = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_kv'").get();
      return hasKv ? db.prepare('SELECT value, set_at FROM config_kv WHERE key = ?').get(key) ?? null : null;
    };
    const stampRow = kv('daemon_startup_code_stamp');
    let stamp = null;
    try { stamp = stampRow?.value ? JSON.parse(stampRow.value) : null; } catch { stamp = null; }
    const pidRow = kv('daemon_startup_pid');
    return {
      schema: Number(getSchemaVersion(db) ?? 0),
      stamp,
      stampAt: stampRow?.set_at ?? null,
      pid: pidRow?.value == null ? null : Number(pidRow.value)
    };
  } finally {
    db.close();
  }
}

/** A target behind the store would run old code on a newer schema; a target ahead is migrated by the daemon at start. */
function migrationGap(root, store) {
  if (store === null) return 0;
  return latestMigrationVersion(path.join(root, 'scripts', 'migrations')) - store.schema;
}

/** A tree a link may name: a verified release, or (rollback only) a checkout with the runnable entries. */
async function assertRunnableTree(root) {
  const releases = resolved(releasesDir());
  if (releases && path.dirname(root) === releases) {
    const id = path.basename(root);
    const { dir, info } = await readBuild(id);
    const mismatched = verifyRelease(dir, info);
    if (mismatched.length) throw new Error(`release-invalid:${id}:${mismatched.slice(0, 3).join(',')}`);
    return;
  }
  for (const rel of ['scripts/daemon/main.mjs', 'scripts/hook.mjs', 'scripts/cli.mjs', 'bin/ccmem']) {
    if (!existsSync(path.join(root, rel))) throw new Error(`release-target-incomplete:${root}:${rel}`);
  }
}

async function reloadAndVerify(target, { before, swappedAt }) {
  const domain = `gui/${process.getuid()}`;
  const launchctl = launchCtlBin();
  try {
    execFileSync(launchctl, ['kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'pipe' });
  } catch {
    // Not loaded: load the installed plist (it names <dataRoot>/current, so it starts the new tree).
    try {
      execFileSync(launchctl, ['bootstrap', domain, launchAgentPath()], { stdio: 'pipe' });
    } catch {
      throw new Error(`release-reload-failed: ${target} is selected on disk; the daemon did not restart. Check \`ccmem admin daemon status\`; \`ccmem admin release rollback --restart\` returns to the previous tree`);
    }
  }
  const timeout = Number(process.env.CCMEM_RELEASE_VERIFY_TIMEOUT_MS ?? 30_000);
  // Spec 2026-12-20-daemon-applies-migrations §3.5: the budget covers a start, not the backup a migration takes first
  // (12 s on a 1.73 GB store); while the new daemon says it is migrating, the wait goes on.
  const pid = await waitForStartAllowingMigration(() => {
    let store = null;
    try { store = readStore(); } catch { store = null; }
    // Loaded, not healthy: the stamp is written once the new process holds the daemon lock.
    return store?.stamp?.root === target && store.stampAt >= swappedAt && store.pid !== null && store.pid !== before?.pid ? store.pid : null;
  }, timeout);
  if (pid !== null) return pid;
  throw new Error(`release-reload-unverified: ${target} is selected on disk, but no daemon reported loading it within ${timeout} ms. Check \`ccmem admin daemon status\` (a plist from before the current-link install needs \`ccmem admin daemon install\`); \`ccmem admin release rollback --restart\` returns to the previous tree`);
}

/**
 * Spec 2026-12-20-release-surfaces-and-backup-retention R2/R2b: refuse a switch that would leave code running outside
 * its target -- a place that names a tree directly, or a daemon that did not start through `current` and so would not
 * follow it without a restart. Checked before the first rename; nothing changes on a refusal.
 */
function assertSwitchFollowed(toRoot, store, restart) {
  const outside = surfacesOutside(readSurfaces({ current: getCurrentLink() }), toRoot);
  if (outside.length) {
    throw new Error(`release-surfaces-outside-target: after this switch ${outside.map((e) => `${e.name} would still load ${e.loads}`).join('; ')}. ${remedyLine(outside)}, then switch again`);
  }
  if (!restart && store?.stamp?.via_current === false) {
    throw new Error('release-daemon-not-via-current: the running daemon did not start through current, so it would not follow this switch; add --restart (it loads the plist), or run `ccmem admin daemon install` first');
  }
}

async function switchTo(fromRoot, toRoot, { restart, rollback }) {
  const current = getCurrentLink();
  const previous = getPreviousLink();
  const store = readStore();
  assertSwitchFollowed(toRoot, store, restart);
  const gap = migrationGap(toRoot, store);
  if (gap < 0) throw new Error(`release-schema-ahead: the store is at schema ${store.schema}, newer than ${toRoot} knows; that code would refuse it`);
  const swappedAt = Date.now();
  if (rollback) {
    // The rollback lands first: a crash before the second rename leaves current on the target, previous on it too.
    swapLink(current, linkTargetFor(current, toRoot));
    swapLink(previous, linkTargetFor(previous, fromRoot));
  } else {
    // The edge first: a crash before the second rename leaves current unchanged (previous names the same tree).
    swapLink(previous, linkTargetFor(previous, fromRoot));
    swapLink(current, linkTargetFor(current, toRoot));
  }
  const pid = restart ? await reloadAndVerify(toRoot, { before: store, swappedAt }) : null;
  return { migrationPending: gap > 0 ? gap : 0, restarted: restart, pid };
}

function assertInstalled() {
  const current = getCurrentLink();
  let entry = null;
  try { entry = lstatSync(current); } catch { /* absent */ }
  if (!entry?.isSymbolicLink()) throw new Error(`release-not-installed:${current}: run the installs first (\`ccmem admin release status\` lists them)`);
  const root = resolved(current);
  if (root === null) throw new Error(`release-current-dangling:${current}`);
  return root;
}

/** `release use <id>`: verify the release, record the rollback edge, move `current` (two renames, no surface touched). */
export async function cmdAdminReleaseUse(id, { restart = false } = {}) {
  const { dir, info } = await readBuild(id);
  const mismatched = verifyRelease(dir, info);
  if (mismatched.length !== 0) throw new Error(`release-invalid:${id}:${mismatched.slice(0, 3).join(',')}`);
  const fromRoot = assertInstalled();
  const toRoot = realpathSync(dir);
  if (fromRoot === toRoot) {
    // Already selected: keep the rollback edge; a reload only confirms the daemon loaded it.
    const pid = restart ? await reloadAndVerify(toRoot, { before: readStore(), swappedAt: Date.now() }) : null;
    return { id, dir, current: getCurrentLink(), alreadySelected: true, restarted: restart, pid, migrationPending: 0 };
  }
  return { id, dir, current: getCurrentLink(), previous: fromRoot, ...(await switchTo(fromRoot, toRoot, { restart, rollback: false })) };
}

/** `release rollback`: swap `current` and `previous` (a toggle: a second rollback returns). */
export async function cmdAdminReleaseRollback({ restart = false } = {}) {
  const fromRoot = assertInstalled();
  const previousLink = getPreviousLink();
  const toRoot = resolved(previousLink);
  if (toRoot === null || toRoot === fromRoot) throw new Error('release-no-previous');
  await assertRunnableTree(toRoot);
  return { restored: toRoot, previous: fromRoot, ...(await switchTo(fromRoot, toRoot, { restart, rollback: true })) };
}

function describeTree(root) {
  const releases = resolved(releasesDir());
  if (root === null) return null;
  return releases && path.dirname(root) === releases ? { kind: 'release', id: path.basename(root), root } : { kind: 'dev', root };
}

/** `release status`: read-only. Which tree current/previous name, how every surface routes, what the daemon loaded. */
export async function cmdAdminReleaseStatus() {
  const current = getCurrentLink();
  const previous = getPreviousLink();
  const currentRoot = resolved(current);
  const { surfaces, pathCcmem } = readSurfaces({ current });
  let store = null;
  try { store = readStore(); } catch { store = null; }
  const loaded = store?.stamp?.root ?? null;
  const legacy = ['release-state.json', 'release-state.json.next', 'release-backups']
    .map(name => path.join(getDataRoot(), name)).filter(file => existsSync(file));
  return {
    schema: 'ccmem-release-status-v1',
    current: { link: current, ...(describeTree(currentRoot) ?? { kind: 'absent' }) },
    previous: { link: previous, ...(describeTree(resolved(previous)) ?? { kind: 'absent' }) },
    surfaces,
    path_ccmem: pathCcmem,
    daemon: {
      loaded_root: loaded,
      via_current: store?.stamp?.via_current ?? null,
      matches_current: loaded !== null && currentRoot !== null ? loaded === currentRoot && store.stamp.via_current === true : null
    },
    legacy
  };
}

export function formatReleaseStatus(report) {
  const tree = t => t.kind === 'release' ? `release ${t.id} (${t.root})` : t.kind === 'dev' ? `dev checkout ${t.root}` : 'absent';
  const lines = [`current  ${report.current.link} -> ${tree(report.current)}`, `previous ${report.previous.link} -> ${tree(report.previous)}`, 'surfaces:'];
  for (const row of report.surfaces) lines.push(`  ${row.name.padEnd(11)} ${row.route.padEnd(16)} ${row.path ?? ''}${row.route === 'direct' || row.route === 'stale' ? ` -> ${row.points}` : ''}${row.via === 'launcher' ? ` -> ${row.points} (its launcher follows current)` : ''}`);
  if (report.path_ccmem) lines.push(`ccmem on PATH: ${report.path_ccmem.path} (${report.path_ccmem.route}${report.path_ccmem.via === 'launcher' ? ', via its launcher' : ''})`);
  const d = report.daemon;
  lines.push(`daemon loaded: ${d.loaded_root ?? 'unknown'}${d.matches_current === true ? ' (matches current)' : d.matches_current === false ? ` (NOT current${d.via_current === false ? '; started without current: run `ccmem admin daemon install`' : ''})` : ''}`);
  // A live marketplace is the human's choice; only a stale one is ccmem's to fix. R3: each direct surface, then the exact
  // de-duplicated commands that move them (the same table the switch refusal names).
  const direct = report.surfaces.filter(row => row.route === 'direct' && row.name !== 'marketplace');
  if (direct.length) lines.push(`not through current: ${direct.map(row => row.name).join(', ')} -- ${remedyLine(direct)}`);
  const stale = report.surfaces.find(row => row.name === 'marketplace' && row.route === 'stale');
  if (stale) lines.push(`stale marketplace: ${stale.file} names ccmem at ${stale.points}, which is gone -- run \`ccmem install\` to remove it`);
  if (report.legacy.length) lines.push(`legacy v1 release files (no longer used): ${report.legacy.join(', ')}`);
  return `${lines.join('\n')}\n`;
}
