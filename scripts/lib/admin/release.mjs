import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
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
export const RELEASE_USAGE = 'ccmem admin release <build [--label <name>]|list [--json]|show <id> [--verify] [--json]>';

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