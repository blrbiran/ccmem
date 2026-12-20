import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCurrentLink } from '../paths.mjs';
import { CODE_ROOT, ensureCurrentLink, swapLink } from './current.mjs';
import { getCodexHome } from './codex.mjs';
import { getOmpAgentDir } from './omp.mjs';
import { getPiAgentDir } from './pi.mjs';
import { loaderPath } from './extension-loader.mjs';
import { parseProgramArguments, splitPlist } from '../admin/plist-drift.mjs';
import { backupFile, writeOwnedFile } from './manifest.mjs';

/**
 * #686 (spec 2026-12-18-current-link-install-design.md): the one list of places that load ccmem code, how each names
 * the code it loads, and whether that name routes through `<dataRoot>/current`. `release status` reads it; `install
 * claude` writes the two links Claude Code and the shell use.
 */

export const LAUNCHD_LABEL = 'com.ccmem.daemon';
const REAL_BIN_DEFAULT = '/usr/local/bin/ccmem';

function realPluginDefault() {
  return path.join(os.homedir(), '.claude', 'plugins', 'ccmem');
}

export function pluginLinkPath() {
  return process.env.CCMEM_PLUGIN_LINK ?? realPluginDefault();
}

export function launchAgentPath() {
  return path.join(process.env.CCMEM_LAUNCHAGENT_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents'), `${LAUNCHD_LABEL}.plist`);
}

/** The first executable `ccmem` on PATH, or null. */
export function firstOnPath(env = process.env) {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'ccmem');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * The CLI link `install claude` maintains: CCMEM_BIN_LINK, else the `ccmem` first on PATH when it is a symlink (an
 * npm link under nvm is user-writable and is what the shell actually runs). With no `ccmem` on PATH at all (a fresh
 * machine), the first of /usr/local/bin and ~/.local/bin that is on PATH and writable, else /usr/local/bin/ccmem (spec
 * 2026-12-21 D3, M3). Under CCMEM_TEST_MODE the PATH is the human's, so only an explicit CCMEM_BIN_LINK is accepted.
 */
export function binLinkPath(env = process.env) {
  if (env.CCMEM_BIN_LINK) return env.CCMEM_BIN_LINK;
  if (env.CCMEM_TEST_MODE === '1') throw new Error('install-real-path-refused: set CCMEM_BIN_LINK under CCMEM_TEST_MODE');
  const first = firstOnPath(env);
  try {
    if (first && lstatSync(first).isSymbolicLink()) return first;
  } catch {
    // vanished: fall through
  }
  if (first === null) {
    const onPath = new Set((env.PATH ?? '').split(path.delimiter));
    for (const dir of [path.dirname(REAL_BIN_DEFAULT), env.HOME ? path.join(env.HOME, '.local', 'bin') : null]) {
      if (dir === null || !onPath.has(dir)) continue;
      try {
        accessSync(dir, constants.W_OK | constants.X_OK);
        return path.join(dir, 'ccmem');
      } catch {
        // not writable: next
      }
    }
  }
  return REAL_BIN_DEFAULT;
}

/**
 * Spec 2026-12-21-path-launcher-follows-current-design.md D1/D2: `bin/ccmem` carries this line, and when reached through
 * a symlink it execs the tree `<dataRoot>/current` names. A link whose chain ends at such a launcher therefore runs
 * `current` -- but only when `current` resolves to a runnable, non-symlink `bin/ccmem` (the launcher's own condition) and,
 * under CCMEM_TEST_MODE, only with an explicit CCMEM_DATA_ROOT.
 */
export const LAUNCHER_MARKER = 'CCMEM_LAUNCHER_FOLLOWS_CURRENT=1';

function launcherFollows(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(4096);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString('utf8').split('\n').includes(LAUNCHER_MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether `current` is somewhere a following launcher would go (D1's own test). */
function currentRunnable(current, env = process.env) {
  if (env.CCMEM_TEST_MODE === '1' && env.CCMEM_DATA_ROOT === undefined) return false;
  try {
    const bin = path.join(realpathSync(current), 'bin', 'ccmem');
    if (lstatSync(bin).isSymbolicLink()) return false;
    accessSync(bin, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The route of a CLI link (the bin surface, the PATH's first `ccmem`): routeOfLink's, except that a symlink whose chain
 * ends directly at a following launcher runs `current` and so is `through-current` (via the launcher).
 */
export function routeOfCliLink(link, current = getCurrentLink()) {
  const route = routeOfLink(link, current);
  if (route.route !== 'direct') return route;
  try {
    if (!lstatSync(link).isSymbolicLink()) return route;
  } catch {
    return route;
  }
  return launcherFollows(route.points) && currentRunnable(current) ? { route: 'through-current', points: route.points, via: 'launcher' } : route;
}

function insideCurrent(file, current) {
  return file === current || file.startsWith(`${current}${path.sep}`);
}

/** Classify a code path a surface names. */
function routeOfPath(file, current) {
  return insideCurrent(path.resolve(file), current) ? { route: 'through-current', points: file } : { route: 'direct', points: file };
}

/** Follow a symlink chain hop by hop; any hop inside `current` means the surface routes through it. */
export function routeOfLink(link, current = getCurrentLink()) {
  let file = link;
  for (let hop = 0; hop < 40; hop += 1) {
    let entry;
    try {
      entry = lstatSync(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return { route: hop === 0 ? 'absent' : 'dangling', points: file };
      return { route: 'unreadable', points: file };
    }
    if (!entry.isSymbolicLink()) break;
    const next = path.resolve(path.dirname(file), readlinkSync(file));
    if (insideCurrent(next, current)) return { route: 'through-current', points: next };
    file = next;
  }
  try {
    return { route: 'direct', points: realpathSync(file) };
  } catch {
    return { route: 'dangling', points: file };
  }
}

function readText(file) {
  try {
    if (lstatSync(file).isSymbolicLink()) return { error: 'unreadable' };
    return { text: readFileSync(file, 'utf8') };
  } catch (error) {
    return { error: error?.code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
}

function routeOfPlist(file, current) {
  const { text, error } = readText(file);
  if (error) return { route: error, points: file };
  const main = (parseProgramArguments(splitPlist(text).programArgs) ?? []).find((arg) => arg.endsWith('scripts/daemon/main.mjs'));
  return main ? routeOfPath(main, current) : { route: 'unreadable', points: file };
}

function routeOfCodex(file, current) {
  const { text, error } = readText(file);
  if (error) return { route: error, points: file };
  let hooks;
  try {
    hooks = JSON.parse(text).hooks ?? {};
  } catch {
    return { route: 'unreadable', points: file };
  }
  const scripts = Object.values(hooks).flat().flatMap((group) => group?.hooks ?? [])
    .map((hook) => typeof hook?.command === 'string' && hook.command.includes('--agent codex')
      ? hook.command.split(' ').find((token) => token.endsWith('/scripts/hook.mjs')) : null)
    .filter(Boolean);
  if (scripts.length === 0) return { route: 'absent', points: file };
  const direct = scripts.find((script) => !insideCurrent(path.resolve(script), current));
  return direct ? { route: 'direct', points: direct } : { route: 'through-current', points: scripts[0] };
}

function routeOfLoader(file, current) {
  const { text, error } = readText(file);
  if (error) return { route: error, points: file };
  const imported = /from '([^']+)\/integrations\//.exec(text);
  return imported ? routeOfPath(imported[1], current) : { route: 'foreign', points: file };
}

/**
 * #686: a Claude Code plugin marketplace named `ccmem`. ccmem never installs through a marketplace (`install claude`
 * links `<claude dir>/plugins/ccmem`), but an older setup may have added one; when its directory is gone Claude Code
 * keeps naming a ccmem checkout that no longer exists. Claude Code keeps the entry in two files, both under the
 * directory that holds the plugin link, so CCMEM_PLUGIN_LINK redirects them with it: `<claude dir>/settings.json`
 * (`extraKnownMarketplaces`, plus the `enabledPlugins` key `<plugin>@ccmem` that installs from it) and
 * `<claude dir>/plugins/known_marketplaces.json` (top level).
 */
const MARKETPLACE = 'ccmem';

/** Claude Code's config directory: the one holding `plugins/`, where the plugin link lives. */
function claudeDirOf(pluginLink) {
  return path.dirname(path.dirname(pluginLink));
}

function marketplaceFiles(claudeDir) {
  return [
    { file: path.join(claudeDir, 'settings.json'), table: (json) => json.extraKnownMarketplaces, settings: true },
    { file: path.join(claudeDir, 'plugins', 'known_marketplaces.json'), table: (json) => json }
  ];
}

const isTable = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The `ccmem` entry of one file: { json, dir, stale } when present, { route } when absent or unreadable. */
function readMarketplaceEntry({ file, table }) {
  let json;
  try {
    // Followed through a symlink (a managed dotfile); writeOwnedFile writes through it too.
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { route: error?.code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
  const entries = isTable(json) ? table(json) : null;
  const entry = isTable(entries) ? entries[MARKETPLACE] : undefined;
  if (entry === undefined) return { route: 'absent' };
  // A directory source names a path on this machine; any other source (git, github, url) is Claude Code's to fetch.
  const dir = entry?.source?.source === 'directory' && typeof entry.source.path === 'string' ? entry.source.path : null;
  return { json, dir, stale: dir !== null && !existsSync(dir) };
}

/** The marketplace surface: 'stale' when any file names a ccmem directory that is gone (`install claude` removes it). */
function routeOfMarketplace(claudeDir, current) {
  let found = null;
  for (const spec of marketplaceFiles(claudeDir)) {
    const entry = readMarketplaceEntry(spec);
    if (entry.stale) return { route: 'stale', points: entry.dir, file: spec.file };
    if (found !== null) continue;
    if (entry.route === 'unreadable') found = { route: 'unreadable', points: spec.file };
    else if (entry.json) found = entry.dir === null ? { route: 'foreign', points: spec.file } : routeOfPath(entry.dir, current);
  }
  return found ?? { route: 'absent', points: claudeDir };
}

/** Plan the removal of every stale `ccmem` marketplace entry; nothing is written. */
function planMarketplaceRepair(claudeDir) {
  const edits = [];
  for (const spec of marketplaceFiles(claudeDir)) {
    const entry = readMarketplaceEntry(spec);
    if (!entry.stale) continue;
    const { json } = entry;
    delete spec.table(json)[MARKETPLACE];
    const removed = [`marketplace ${MARKETPLACE}`];
    if (spec.settings && isTable(json.enabledPlugins)) {
      for (const key of Object.keys(json.enabledPlugins)) {
        if (key.endsWith(`@${MARKETPLACE}`)) {
          delete json.enabledPlugins[key];
          removed.push(`enabledPlugins ${key}`);
        }
      }
    }
    edits.push({ file: spec.file, dir: entry.dir, removed, text: `${JSON.stringify(json, null, 2)}\n` });
  }
  return edits;
}

const REMEDY_NOTE = {
  codex: 'Codex then asks you to approve the changed hooks in /hooks; until then it skips them',
  omp: 'if it says the file changed since install, run `ccmem uninstall omp` first',
  pi: 'if it says the file changed since install, run `ccmem uninstall pi` first'
};

/** What moves one code-loading place onto `current`: `ccmem install`, or the specific command or edit it needs. */
function remedyOf(entry) {
  if (entry.name === 'path') return `ccmem install claude --bin-link ${entry.path}`;
  if (entry.name === 'marketplace' && entry.route !== 'stale') return `remove the "ccmem" marketplace that names ${entry.points} from Claude Code's settings`;
  return 'ccmem install';
}

/**
 * #686: `ccmem install` with no target runs, in this order, the installs that move every place that loads ccmem code
 * but does not route through `current`. A place that is absent, unconfigured, foreign or already through `current` is
 * left alone (install never adds an agent the person does not use); a stale marketplace is removed by `install claude`.
 */
const INSTALL_ORDER = ['claude', 'daemon', 'codex', 'omp', 'pi'];
const INSTALL_ARGV = { claude: ['install', 'claude'], daemon: ['admin', 'daemon', 'install'], codex: ['install', 'codex'], omp: ['install', 'omp'], pi: ['install', 'pi'] };
// The one table from a code-loading place to the install that moves it onto `<dataRoot>/current`.
const TARGET_OF = { plugin: 'claude', bin: 'claude', plist: 'daemon', codex: 'codex', omp: 'omp', pi: 'pi', marketplace: 'claude' };
const NEEDS_INSTALL = new Set(['direct', 'dangling', 'stale']);

/** The argv lists `ccmem install` runs for `report` (readSurfaces), in order, each once. */
export function installTargets(report) {
  const wanted = new Set();
  for (const row of report.surfaces) {
    if (!NEEDS_INSTALL.has(row.route)) continue;
    // A live marketplace naming a directory is the person's edit (remedyOf); only a stale one is install's to remove.
    if (row.name === 'marketplace' && row.route !== 'stale') continue;
    wanted.add(TARGET_OF[row.name]);
  }
  return INSTALL_ORDER.filter((target) => wanted.has(target)).map((target) => ({ target, argv: INSTALL_ARGV[target] }));
}

/**
 * Spec 2026-12-20-release-surfaces-and-backup-retention R1, #686: the de-duplicated remedies of `entries`, in order,
 * joined for one line, with each one's caveat. `release status` and the switch refusal both read it.
 */
export function remedyLine(entries) {
  const commands = [...new Set(entries.map(remedyOf))];
  const notes = [...new Set(entries.map((entry) => REMEDY_NOTE[entry.name]).filter(Boolean))];
  return `run: ${commands.join(' && ')}${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

/** The real path of what a place loads, or null when it is gone (a place naming nothing loads no ccmem code). */
function realOrNull(file) {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * R2: the code-loading places that would still load a tree other than `toRoot` after `current` moves there. A place
 * routed through `current` follows the switch; a direct one is outside when its real path is not inside the target's.
 * The PATH's first `ccmem` counts when it is not the bin surface itself. Absent, dangling, unreadable and foreign
 * places, and a direct one naming a path that is gone, load no ccmem code (or nothing can be said) and never count.
 */
export function surfacesOutside(report, toRoot) {
  const target = realOrNull(toRoot) ?? path.resolve(toRoot);
  const inside = (file) => file === null || file === target || file.startsWith(`${target}${path.sep}`);
  const out = [];
  for (const row of report.surfaces) {
    if (row.route !== 'direct') continue;
    const loads = realOrNull(row.points);
    if (!inside(loads)) out.push({ name: row.name, path: row.path, points: row.points, loads });
  }
  const onPath = report.pathCcmem;
  const bin = report.surfaces.find((row) => row.name === 'bin');
  if (onPath && onPath.route === 'direct' && onPath.path !== bin?.path) {
    const loads = realOrNull(onPath.points);
    if (!inside(loads)) out.push({ name: 'path', path: onPath.path, points: onPath.points, loads });
  }
  return out;
}

/** Every surface that loads ccmem code, with its route. `env` only selects paths; nothing is written. */
export function readSurfaces({ current = getCurrentLink() } = {}) {
  let bin;
  try {
    bin = binLinkPath();
  } catch {
    bin = null;
  }
  const rows = [
    { name: 'plugin', path: pluginLinkPath(), read: routeOfLink },
    { name: 'bin', path: bin, read: routeOfCliLink },
    { name: 'plist', path: launchAgentPath(), read: routeOfPlist },
    { name: 'codex', path: path.join(getCodexHome(), 'hooks.json'), read: routeOfCodex },
    { name: 'omp', path: loaderPath(getOmpAgentDir()), read: routeOfLoader },
    { name: 'pi', path: loaderPath(getPiAgentDir()), read: routeOfLoader },
    { name: 'marketplace', path: claudeDirOf(pluginLinkPath()), read: routeOfMarketplace }
  ];
  const surfaces = rows.map(({ name, path: file, read }) => file === null
    ? { name, path: null, route: 'unconfigured' }
    : { name, path: file, ...read(file, current) });
  const onPath = firstOnPath();
  return { surfaces, pathCcmem: onPath ? { path: onPath, ...routeOfCliLink(onPath, current) } : null };
}

function assertWritableParent(dir, link) {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(`install-link-parent-not-writable:${dir}: run \`sudo ln -sfn ${link.target} ${link.path}\` then re-run, or pass --bin-link <a writable path on PATH>`);
  }
}

/**
 * `ccmem install claude`: the plugin link -> <current> and the CLI link -> <current>/bin/ccmem. `current` is ensured
 * first; then each link is checked and written on its own (spec 2026-12-21 D3, correcting the 12-18 spec's
 * all-before-any rule): a link that already reaches `current` -- by naming a path inside it, or (the CLI link) by ending
 * at a launcher that follows it -- is left alone, and a link that cannot be written (its parent not writable, a file in
 * its place) is reported in `error` without stopping the other. A `ccmem` marketplace entry whose directory is gone is
 * removed (each file backed up to `<file>.bak.<ms>`, then replaced atomically); a live one is left alone.
 */
export function installClaude({ pluginLink = pluginLinkPath(), binLink = binLinkPath(), codeRoot = CODE_ROOT } = {}) {
  // Under test mode only an explicitly redirected plugin link (HOME may be the human's) and never /usr/local/bin.
  if (process.env.CCMEM_TEST_MODE === '1' && ((process.env.CCMEM_PLUGIN_LINK === undefined && pluginLink === realPluginDefault()) || binLink === REAL_BIN_DEFAULT)) {
    throw new Error('install-real-path-refused');
  }
  for (const file of [pluginLink, binLink]) {
    if (!path.isAbsolute(file) || file.endsWith(path.sep)) throw new Error(`install-link-not-absolute:${JSON.stringify(file)}`);
  }
  const ensured = ensureCurrentLink({ codeRoot });
  const current = getCurrentLink();
  const links = [
    { name: 'plugin', path: pluginLink, target: current },
    { name: 'bin', path: binLink, target: path.join(current, 'bin', 'ccmem') }
  ];
  for (const link of links) {
    try {
      let entry = null;
      try {
        entry = lstatSync(link.path);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw new Error(`install-link-unreadable:${link.path}`);
      }
      if (entry && !entry.isSymbolicLink()) throw new Error(`install-link-not-symlink:${link.path}: move it away (a plugin cloned in place?), then re-run`);
      const follows = entry && link.name === 'bin' && readlinkSync(link.path) !== link.target ? routeOfCliLink(link.path, current) : null;
      if (follows?.via === 'launcher') link.follows = follows.points;
      link.changed = !entry || (readlinkSync(link.path) !== link.target && link.follows === undefined);
      if (!link.changed) continue;
      const parent = path.dirname(link.path);
      if (link.name === 'plugin') {
        try { mkdirSync(parent, { recursive: true, mode: 0o700 }); } catch { /* reported by the writability check */ }
      }
      assertWritableParent(parent, link);
      swapLink(link.path, link.target);
    } catch (error) {
      link.changed = false;
      link.error = error.message;
    }
  }
  const marketplace = planMarketplaceRepair(claudeDirOf(pluginLink)).map(({ file, dir, removed, text }) => {
    const backup = backupFile(file);
    writeOwnedFile(file, text);
    return { file, dir, removed, backup };
  });
  return { current: ensured, links: links.map(({ name, path: file, target, changed, follows, error }) => ({ name, path: file, target, changed, ...(follows ? { follows } : {}), ...(error ? { error } : {}) })), marketplace };
}
