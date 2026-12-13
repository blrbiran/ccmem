import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { verifyReleaseForInspection, isCanonicalReleaseId, LAUNCHD_LABEL, binLinkPath, launchAgentPath, pluginLinkPath } from './release.mjs';
import { codexEntries, findTomlHookDefinitions, getCodexHome, SHELL_SAFE_PATH } from '../install/codex.mjs';
import { getOmpAgentDir, ompLoaderSource } from '../install/omp.mjs';
import { getPiAgentDir, piLoaderSource } from '../install/pi.mjs';
import { loaderPath } from '../install/extension-loader.mjs';
import { manifestPath } from '../install/manifest.mjs';
import { DAEMON_LAUNCH_FLAGS, parseProgramArguments } from './plist-drift.mjs';
import { getDataRoot } from '../paths.mjs';

/**
 * #686 `admin release inspect <id>` (spec docs/superpowers/specs/2026-12-12-release-inspection-design.md, controlling
 * correction approved 2026-12-12): a read-only report of one declared observation context — the invoked CLI's data
 * root, HOME, PATH and supported path options — against one already published candidate.
 *
 * It performs no supervisor I/O, so the loaded job, the running build and legacy writer exclusion are always `unknown`.
 * It does not execute anything, query launchctl, open the database, or launch agents. Nothing here is a switch
 * authorization: eligibility must be observed anew before changing state.
 *
 * Every reader is bounded to fixed, independently derived paths. Receipts under `<dataRoot>/installs/` are compared,
 * never used to select a path. Values parsed out of configuration (a plist argument, a hook command, a loader import)
 * are compared as paths and are never opened, realpath'd or executed. Link targets are resolved only to classify the
 * link itself, which is what `release use` writes.
 */

export const RELEASE_INSPECT_SCHEMA = 'ccmem-release-inspect-v1';
export const RELEASE_INSPECT_USAGE = 'ccmem admin release inspect <id> [--json]';
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_PATH_ENTRIES = 512;
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_PAYLOAD_FILE_BYTES = 8 * 1024 * 1024;
const MAX_RELEASE_ENTRIES = 4096;
const SURFACES = ['plugin', 'bin-link', 'path-cli', 'launchd-plist', 'codex-hook', 'omp-loader', 'pi-loader', 'marketplace'];
const RUNTIME = Object.freeze({ loadedJob: 'unknown', runningBuild: 'unknown', legacyWriteExclusion: 'unknown' });
const CODEX_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'Stop']);

function route(surface, status, reason, provenance) {
  return { surface, status, reason, provenance };
}

function refused(reason = 'release-inspect-refused') {
  const error = new Error(reason);
  error.code = 'release-inspect-refused';
  return error;
}

/**
 * Read one metadata leaf without following a link: regular file, owner of the bytes unchanged, at most 256 KiB, and
 * strict UTF-8. Returns `{ absent: true }`, `{ ok: true, text }`, or `{ ok: false, reason }` (a fixed code).
 */
function readBounded(file) {
  let entry;
  try {
    entry = lstatSync(file);
  } catch (error) {
    return error?.code === 'ENOENT' ? { absent: true } : { ok: false, reason: 'route-unreadable' };
  }
  // A symlinked or special leaf is outside the declared observation (readers never follow links).
  if (entry.isSymbolicLink() || !entry.isFile()) return { ok: false, reason: 'route-unsupported' };
  if (entry.size > MAX_CONFIG_BYTES) return { ok: false, reason: 'route-oversize' };

  try {
    const bytes = readRegularBytes(file, MAX_CONFIG_BYTES);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes) || text.includes('\0')) return { ok: false, reason: 'route-malformed' };
    return { ok: true, text };
  } catch (error) {
    return { ok: false, reason: error.code === 'EFBIG' ? 'route-oversize' : 'route-unreadable' };
  }
}

function readRegularBytes(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new Error('unsupported leaf');
    if (before.size > limit) throw Object.assign(new Error('size limit'), { code: 'EFBIG' });
    const bytes = Buffer.alloc(before.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const n = readSync(fd, bytes, total, bytes.length - total, null);
      if (n === 0) break;
      total += n;
    }
    const after = fstatSync(fd);
    if (total !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('leaf changed');
    return bytes.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Physical identity of a link's target, used to deduplicate aliases. Never called on parsed configuration. */
function physical(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
}

function samePhysical(a, b) {
  const left = physical(a);
  const right = physical(b);
  return left !== null && right !== null && left === right;
}

/** Compare with the verified candidate's spellings, never resolving a path taken from configuration. */
function sameConfiguredPath(named, selected) {
  return named === selected || named === physical(selected);
}

// --- candidate ----------------------------------------------------------------------------------------------------

async function inspectCandidate(id) {
  if (!isCanonicalReleaseId(id)) throw refused('release-inspect-usage');
  let budgetExceeded = false;
  try {
    let remainingBytes = MAX_PAYLOAD_BYTES;
    let remainingEntries = MAX_RELEASE_ENTRIES;
    function readBudgeted(file, limit) {
      try { return readRegularBytes(file, limit); }
      catch (error) {
        if (error.code === 'EFBIG') budgetExceeded = true;
        throw error;
      }
    }
    const verified = await verifyReleaseForInspection(id, {
      readMetadata: file => readBudgeted(file, MAX_CONFIG_BYTES),
      readBytes(file) {
        const bytes = readBudgeted(file, Math.min(remainingBytes, MAX_PAYLOAD_FILE_BYTES));
        remainingBytes -= bytes.length;
        return bytes;
      },
      *list(dir) {
        const entries = opendirSync(dir);
        try {
          for (let entry; (entry = entries.readSync()) !== null;) {
            if (--remainingEntries < 0) {
              budgetExceeded = true;
              throw refused();
            }
            yield entry.name;
          }
        } finally {
          entries.closeSync();
        }
      }
    });
    if (budgetExceeded) throw refused();
    return { id, ...verified, integrity: verified.mismatchCount === 0 ? 'verified' : 'invalid' };
  } catch (error) {
    // The strict reader wraps malformed bytes and read errors alike. A budget refusal isn't a verdict on the artifact.
    if (!budgetExceeded && String(error?.message).startsWith('release-build-info-invalid')) {
      return { id, dir: null, integrity: 'invalid', requiredMissing: [], mismatchCount: null };
    }
    // A root/ownership refusal names a local path; report a fixed code instead.
    throw refused();
  }
}

// --- recorded selection -------------------------------------------------------------------------------------------

function inspectRecorded(id) {
  const read = readBounded(path.join(getDataRoot(), 'release-state.json'));
  if (read.absent) return { status: 'absent', current: null };
  if (!read.ok) return { status: 'unknown', current: null };
  const state = parseJson(read.text);
  if (!state || state.schema !== 'ccmem-release-state-v1' || !isCanonicalReleaseId(state.current)) {
    return { status: 'unknown', current: null };
  }
  return { status: state.current === id ? 'matches' : 'differs', current: state.current };
}

// --- plugin / bin links -------------------------------------------------------------------------------------------

function inspectLink(surface, linkPath, selected) {
  let entry;
  try {
    entry = lstatSync(linkPath);
  } catch (error) {
    return error?.code === 'ENOENT' ? route(surface, 'absent', 'route-absent', 'absent') : route(surface, 'unknown', 'route-unreadable', 'unknown');
  }
  if (entry.isSymbolicLink()) {
    // Resolve the link itself, without lexically folding its target's parent traversal.
    return samePhysical(linkPath, selected)
      ? route(surface, 'matches', 'route-matches', 'link')
      : route(surface, 'differs', 'route-differs', 'link');
  }
  // A regular file or directory at a link path is not what `release use` writes; report it, do not read it.
  return route(surface, 'differs', 'route-differs', 'unmanaged');
}

// --- PATH selection -----------------------------------------------------------------------------------------------

function inspectPathCli(selected, pathEnv) {
  if (typeof pathEnv !== 'string' || pathEnv.length > MAX_CONFIG_BYTES) return route('path-cli', 'unknown', 'route-unsupported', 'unknown');
  const seen = new Set();
  for (const raw of pathEnv.split(path.delimiter)) {
    // Let the filesystem resolve relative/empty paths and components after symlinks.
    const dir = raw === '' ? process.cwd() : raw;
    if (seen.has(dir)) continue;
    if (seen.size >= MAX_PATH_ENTRIES) return route('path-cli', 'unknown', 'route-unsupported', 'unknown');
    seen.add(dir);
    const candidate = `${dir}${path.sep}ccmem`;
    let entry;
    try {
      entry = statSync(candidate);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return route('path-cli', 'unknown', 'route-unreadable', 'unknown');
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    // The first reachable executable is the one a shell would run; later matches are shadowed.
    return samePhysical(candidate, selected)
      ? route('path-cli', 'matches', 'route-matches', 'link')
      : route('path-cli', 'differs', 'route-path-shadow', 'unmanaged');
  }
  return route('path-cli', 'absent', 'route-absent', 'absent');
}

// --- launchd plist ------------------------------------------------------------------------------------------------

// Recognize the installer’s flat XML dictionary and its string-only argument array and environment dictionary.
// Do not resolve entities, process a DTD or let a nested/commented key supply a top-level launch fact.
function plistFields(text) {
  const plist = /^\s*(?:<\?xml version="1\.0" encoding="UTF-8"\?>\s*)?(?:<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">\s*)?<plist version="1\.0">\s*<dict>([\s\S]*?)<\/dict>\s*<\/plist>\s*$/.exec(text);
  if (plist === null) return null;
  const source = plist[1].trimEnd();
  const pair = /\s*<key>([^<&]+)<\/key>\s*(<string>[^<]*<\/string>|<integer>-?\d+<\/integer>|<(?:true|false)\s*\/>|<array>(?:\s*<string>[^<]*<\/string>)*\s*<\/array>|<dict>(?:\s*<key>[^<]*<\/key>\s*<string>[^<]*<\/string>)*\s*<\/dict>)/y;
  const fields = new Map();
  while (pair.lastIndex < source.length) {
    const entry = pair.exec(source);
    if (entry === null || fields.has(entry[1])) return null;
    fields.set(entry[1], entry[2]);
  }
  return fields;
}

function inspectPlist(plistPath, selectedMain) {
  const read = readBounded(plistPath);
  if (read.absent) return route('launchd-plist', 'absent', 'route-absent', 'absent');
  if (!read.ok) return route('launchd-plist', 'unknown', read.reason, 'unknown');
  const fields = plistFields(read.text);
  const args = parseProgramArguments(`<key>ProgramArguments</key>${fields?.get('ProgramArguments') ?? ''}`);
  if (fields?.get('Label') !== `<string>${LAUNCHD_LABEL}</string>` || fields.has('Program') || fields.has('BundleProgram') ||
      args === null || args.length !== DAEMON_LAUNCH_FLAGS.length + 2 || !path.isAbsolute(args[0]) ||
      !['node', 'nodejs'].includes(path.basename(args[0])) || !DAEMON_LAUNCH_FLAGS.every((flag, index) => args[index + 1] === flag)) {
    return route('launchd-plist', 'unknown', 'route-ambiguous', 'unknown');
  }
  const mains = args.filter(arg => typeof arg === 'string' && path.isAbsolute(arg) && arg.endsWith('/scripts/daemon/main.mjs'));
  if (mains.length !== 1 || args[args.length - 1] !== mains[0]) {
    return route('launchd-plist', 'unknown', 'route-ambiguous', 'unknown');
  }
  return sameConfiguredPath(mains[0], selectedMain)
    ? route('launchd-plist', 'matches', 'route-matches', 'unmanaged')
    : route('launchd-plist', 'unknown', 'route-unverified-target', 'unmanaged');
}

// --- Codex hooks --------------------------------------------------------------------------------------------------

/**
 * Is this group exactly one of the three `installCodex` writes? Split the command at the fixed hook-script marker,
 * take the node from its first token and the repository root from what precedes the marker, then require the
 * installer's own generator to reproduce the whole group. No second grammar for the command.
 */
function ownedCodexGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks) || group.hooks.length !== 1) return null;
  const hook = group.hooks[0];
  if (!hook || hook.type !== 'command' || typeof hook.command !== 'string') return null;
  const marker = '/scripts/hook.mjs ';
  const at = hook.command.indexOf(marker);
  if (at <= 0 || hook.command.indexOf(marker, at + 1) !== -1 || !path.isAbsolute(hook.command)) return null;
  const execPath = hook.command.split(' ')[0];
  const flags = ` --no-warnings --experimental-sqlite `;
  if (!hook.command.startsWith(`${execPath}${flags}`)) return null;
  const root = hook.command.slice(execPath.length + flags.length, at);
  if (!path.isAbsolute(root) || !SHELL_SAFE_PATH.test(root) || !SHELL_SAFE_PATH.test(execPath)) return null;
  const entry = codexEntries({ repoRoot: root, execPath }).find(candidate => isDeepStrictEqual(candidate.group, group));
  return entry === undefined ? null : { event: entry.event, root };
}

/**
 * Recognized ccmem hook groups, plus whether anything *looks* like ccmem's hook without matching the exact generated
 * shape (a hand-edited command, another node, a wrapper). An unrecognized ccmem-looking hook is unknown, never ignored:
 * the report cannot say which route it loads.
 */
function collectCodexHooks(hooks) {
  const owned = [];
  let unrecognized = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return null;
    for (const group of groups) {
      const root = ownedCodexGroup(group);
      if (root !== null) {
        if (root.event !== event) unrecognized = true;
        else owned.push({ ...root, group });
        continue;
      }
      const commands = Array.isArray(group?.hooks) ? group.hooks.map((hook) => hook?.command) : [];
      if (commands.some((command) => typeof command === 'string'
        && (command.includes('scripts/hook.mjs') || command.includes('--agent codex')))) unrecognized = true;
    }
  }
  return { owned, unrecognized };
}

function sameCodexGroup(a, b) {
  return isDeepStrictEqual(a.group, b.group);
}

function inspectCodexHook(candidateDir, dataRoot) {
  const codexHome = getCodexHome();
  const target = path.join(codexHome, 'hooks.json');
  const read = readBounded(target);
  if (!read.absent && !read.ok) return route('codex-hook', 'unknown', read.reason, 'unknown');
  const parsed = read.absent ? {} : parseJson(read.text);
  if (!parsed || (parsed.hooks !== undefined && (parsed.hooks === null || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)))) {
    return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
  }
  const collected = collectCodexHooks(parsed.hooks ?? {});
  if (collected === null) return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
  const { owned, unrecognized } = collected;

  const toml = readBounded(path.join(codexHome, 'config.toml'));
  if (!toml.absent && (!toml.ok || findTomlHookDefinitions(toml.text).length > 0)) {
    return route('codex-hook', 'unknown', 'route-unsupported', 'unknown');
  }
  const receiptRead = readBounded(manifestPath(dataRoot, 'codex'));
  if (receiptRead.absent) {
    // A missing receipt is not absence: ccmem-shaped hooks without a record are explicitly unowned.
    return owned.length === 0 && !unrecognized
      ? route('codex-hook', 'absent', 'route-absent', 'absent')
      : route('codex-hook', 'unknown', 'route-unowned', 'unknown');
  }
  if (!receiptRead.ok) return route('codex-hook', 'unknown', receiptRead.reason, 'unknown');
  const receipt = parseJson(receiptRead.text);
  if (!receipt || receipt.target !== target) return route('codex-hook', 'unknown', 'route-receipt-stale', 'unknown');
  if (!Array.isArray(receipt.entries) || receipt.entries.length !== CODEX_EVENTS.size) {
    return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
  }

  if (unrecognized) return route('codex-hook', 'unknown', 'route-unowned', 'unknown');
  const receiptOwned = [];
  for (const entry of receipt.entries) {
    const root = entry && typeof entry.event === 'string' && CODEX_EVENTS.has(entry.event) ? ownedCodexGroup(entry.group) : null;
    if (root === null || root.event !== entry.event) return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
    receiptOwned.push({ event: entry.event, group: entry.group, root: root.root });
  }
  if (new Set(receiptOwned.map((entry) => entry.event)).size !== CODEX_EVENTS.size) {
    return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
  }
  // Recorded hooks that are no longer in the file, or an owned shape the record does not name, disagree.
  for (const entry of receiptOwned) {
    if (!(parsed.hooks?.[entry.event] ?? []).some((group) => isDeepStrictEqual(group, entry.group))) {
      return route('codex-hook', 'unknown', 'route-receipt-stale', 'unknown');
    }
  }
  for (const entry of owned) {
    if (!receiptOwned.some((recorded) => sameCodexGroup(recorded, entry))) {
      return route('codex-hook', 'unknown', 'route-unowned', 'unknown');
    }
  }
  const roots = new Set(receiptOwned.map(entry => entry.root));
  if (roots.size !== 1) return route('codex-hook', 'unknown', 'route-malformed', 'unknown');
  const [root] = roots;
  return sameConfiguredPath(root, candidateDir)
    ? route('codex-hook', 'matches', 'route-matches', 'receipt')
    : route('codex-hook', 'unknown', 'route-unverified-target', 'receipt');
}

// --- OMP / pi loader ----------------------------------------------------------------------------------------------

function loaderShape(agent, text) {
  const factory = agent === 'omp' ? 'createCcmemExtension' : 'createCcmemPiExtension';
  const source = agent === 'omp' ? ompLoaderSource : piLoaderSource;
  const lines = text.split('\n');
  if (lines.length !== 4 || lines[3] !== '') return null;
  const imported = new RegExp(`^import \\{ ${factory} \\} from '(.+)/integrations/${agent}/ccmem-extension\\.ts';$`).exec(lines[1]);
  const exported = new RegExp(`^export default ${factory}\\(\\{ node: '([^']+)', hookScript: '(.+)/scripts/hook\\.mjs' \\}\\);$`).exec(lines[2]);
  if (!imported || !exported || imported[1] !== exported[2] || !path.isAbsolute(imported[1]) || path.isAbsolute(exported[1]) === false) return null;
  const root = path.resolve(imported[1]);
  if (text !== source({ repoRoot: root, execPath: exported[1] })) return null;
  return { root };
}

/** The verified artifact must itself carry what a loader that imports it would need. #685 does not package it. */
function loaderSupport(candidate, agent) {
  return [`integrations/${agent}/ccmem-extension.ts`, 'integrations/shared/hook-runner.ts', 'scripts/hook.mjs']
    .every(candidate.hasVerifiedFile);
}

function inspectLoader(agent, candidate, dataRoot) {
  const target = loaderPath(agent === 'omp' ? getOmpAgentDir() : getPiAgentDir());
  const observed = { route: null, physical: null };
  const read = readBounded(target);
  if (read.absent) {
    observed.route = route(`${agent}-loader`, 'absent', 'route-absent', 'absent');
    return observed;
  }
  observed.physical = physical(target);
  if (!read.ok) {
    observed.route = route(`${agent}-loader`, 'unknown', read.reason, 'unknown');
    return observed;
  }
  const shape = loaderShape(agent, read.text);
  if (shape === null) {
    observed.route = route(`${agent}-loader`, 'unknown', 'route-malformed', 'unknown');
    return observed;
  }

  const receiptRead = readBounded(manifestPath(dataRoot, agent));
  if (receiptRead.absent) {
    observed.route = route(`${agent}-loader`, 'unknown', 'route-unowned', 'unknown');
    return observed;
  }
  if (!receiptRead.ok) {
    observed.route = route(`${agent}-loader`, 'unknown', receiptRead.reason, 'unknown');
    return observed;
  }
  const receipt = parseJson(receiptRead.text);
  if (!receipt || receipt.target !== target || typeof receipt.content !== 'string') {
    observed.route = route(`${agent}-loader`, 'unknown', 'route-receipt-stale', 'unknown');
    return observed;
  }
  if (receipt.content !== read.text) {
    observed.route = route(`${agent}-loader`, 'unknown', 'route-receipt-stale', 'unknown');
    return observed;
  }

  if (!sameConfiguredPath(shape.root, candidate.dir)) {
    observed.route = route(`${agent}-loader`, 'unknown', 'route-unverified-target', 'receipt');
  } else if (!loaderSupport(candidate, agent)) {
    observed.route = route(`${agent}-loader`, 'incompatible', 'route-candidate-missing-dependency', 'receipt');
  } else {
    observed.route = route(`${agent}-loader`, 'matches', 'route-matches', 'receipt');
  }
  return observed;
}

function inspectSurfaces(candidate) {
  const candidateDir = candidate.dir;
  const dataRoot = getDataRoot();
  const omp = inspectLoader('omp', candidate, dataRoot);
  const pi = inspectLoader('pi', candidate, dataRoot);
  // Both agents load `extensions/ccmem.ts`; one physical file reachable from both roots is not attributable.
  if (omp.physical !== null && pi.physical !== null && omp.physical === pi.physical) {
    omp.route = route('omp-loader', 'unknown', 'route-shared-loader', 'unknown');
    pi.route = route('pi-loader', 'unknown', 'route-shared-loader', 'unknown');
  }

  const routes = {
    plugin: inspectLink('plugin', pluginLinkPath(), candidateDir),
    'bin-link': inspectLink('bin-link', binLinkPath(), path.join(candidateDir, 'bin', 'ccmem')),
    'path-cli': inspectPathCli(path.join(candidateDir, 'bin', 'ccmem'), process.env.PATH),
    'launchd-plist': inspectPlist(launchAgentPath(), path.join(candidateDir, 'scripts', 'daemon', 'main.mjs')),
    'codex-hook': inspectCodexHook(candidateDir, dataRoot),
    'omp-loader': omp.route,
    'pi-loader': pi.route,
    marketplace: route('marketplace', 'unknown', 'route-marketplace-unknown', 'unknown')
  };
  return SURFACES.map((surface) => routes[surface]);
}

/**
 * Produce the `ccmem-release-inspect-v1` report. Exit-code policy lives in the CLI: this returns a report for both a
 * valid and an invalid candidate, and throws a fixed-code refusal (no path, no message from the filesystem) only when
 * the release root itself cannot be inspected. An invalid candidate is report data, because its observed routes are
 * not evidence either way.
 */
export async function cmdAdminReleaseInspect(id) {
  try {
    const candidate = await inspectCandidate(id);
    const recorded = inspectRecorded(id);
    const routes = candidate.integrity === 'verified'
      ? inspectSurfaces(candidate)
      : SURFACES.map((surface) => route(surface, 'unknown', 'route-invalid-candidate', 'unknown'));
    return {
      schema: RELEASE_INSPECT_SCHEMA,
      candidate: {
        id: candidate.id,
        integrity: candidate.integrity,
        requiredMissing: candidate.requiredMissing,
        mismatchCount: candidate.mismatchCount
      },
      recorded,
      routes,
      runtime: { ...RUNTIME }
    };
  } catch (error) {
    if (error?.code === 'release-inspect-usage' || error?.code === 'release-inspect-refused') throw error;
    throw refused();
  }
}

export function formatReleaseInspect(report) {
  const candidate = report.candidate.integrity === 'verified'
    ? 'verified'
    : `invalid mismatches=${report.candidate.mismatchCount ?? '?'} required-missing=${report.candidate.requiredMissing.length}`;
  const recorded = report.recorded.current === null ? report.recorded.status : `${report.recorded.status} ${report.recorded.current}`;
  const lines = [
    `ccmem: release inspect ${report.candidate.id}`,
    `candidate: ${candidate}`,
    `recorded: ${recorded}`,
    ...report.routes.map((entry) => `route ${entry.surface} ${entry.status} ${entry.reason} ${entry.provenance}`),
    `runtime loaded-job=${report.runtime.loadedJob} running-build=${report.runtime.runningBuild} legacy-write-exclusion=${report.runtime.legacyWriteExclusion}`
  ];
  return `${lines.join('\n')}\n`;
}
