import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCurrentLink } from '../paths.mjs';
import { CODE_ROOT, ensureCurrentLink, swapLink } from './current.mjs';
import { getCodexHome } from './codex.mjs';
import { getOmpAgentDir } from './omp.mjs';
import { getPiAgentDir } from './pi.mjs';
import { loaderPath } from './extension-loader.mjs';
import { parseProgramArguments, splitPlist } from '../admin/plist-drift.mjs';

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
 * npm link under nvm is user-writable and is what the shell actually runs), else /usr/local/bin/ccmem. Under
 * CCMEM_TEST_MODE the PATH is the human's, so only an explicit CCMEM_BIN_LINK is accepted.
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
  return REAL_BIN_DEFAULT;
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
    { name: 'bin', path: bin, read: routeOfLink },
    { name: 'plist', path: launchAgentPath(), read: routeOfPlist },
    { name: 'codex', path: path.join(getCodexHome(), 'hooks.json'), read: routeOfCodex },
    { name: 'omp', path: loaderPath(getOmpAgentDir()), read: routeOfLoader },
    { name: 'pi', path: loaderPath(getPiAgentDir()), read: routeOfLoader }
  ];
  const surfaces = rows.map(({ name, path: file, read }) => file === null
    ? { name, path: null, route: 'unconfigured' }
    : { name, path: file, ...read(file, current) });
  const onPath = firstOnPath();
  return { surfaces, pathCcmem: onPath ? { path: onPath, ...routeOfLink(onPath, current) } : null };
}

function assertWritableParent(dir, link) {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(`install-link-parent-not-writable:${dir}: run \`sudo ln -sfn ${link.target} ${link.path}\` then re-run, or pass --bin-link <a writable path on PATH>`);
  }
}

/**
 * `ccmem install claude`: the plugin link -> <current> and the CLI link -> <current>/bin/ccmem. Every check runs before
 * the first write; a link that already names its target is left alone (so `sudo ln` by hand, then this, succeeds).
 */
export function installClaude({ pluginLink = pluginLinkPath(), binLink = binLinkPath(), codeRoot = CODE_ROOT } = {}) {
  // Under test mode only an explicitly redirected plugin link (HOME may be the human's) and never /usr/local/bin.
  if (process.env.CCMEM_TEST_MODE === '1' && ((process.env.CCMEM_PLUGIN_LINK === undefined && pluginLink === realPluginDefault()) || binLink === REAL_BIN_DEFAULT)) {
    throw new Error('install-real-path-refused');
  }
  const current = getCurrentLink();
  const links = [
    { name: 'plugin', path: pluginLink, target: current },
    { name: 'bin', path: binLink, target: path.join(current, 'bin', 'ccmem') }
  ];
  for (const link of links) {
    if (!path.isAbsolute(link.path) || link.path.endsWith(path.sep)) throw new Error(`install-link-not-absolute:${JSON.stringify(link.path)}`);
    let entry = null;
    try {
      entry = lstatSync(link.path);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`install-link-unreadable:${link.path}`);
    }
    if (entry && !entry.isSymbolicLink()) throw new Error(`install-link-not-symlink:${link.path}: move it away (a plugin cloned in place?), then re-run`);
    link.changed = !entry || readlinkSync(link.path) !== link.target;
    if (!link.changed) continue;
    const parent = path.dirname(link.path);
    if (link.name === 'plugin') {
      try { mkdirSync(parent, { recursive: true, mode: 0o700 }); } catch { /* reported by the writability check */ }
    }
    assertWritableParent(parent, link);
  }
  const ensured = ensureCurrentLink({ codeRoot });
  for (const link of links) if (link.changed) swapLink(link.path, link.target);
  return { current: ensured, links: links.map(({ name, path: file, target, changed }) => ({ name, path: file, target, changed })) };
}
