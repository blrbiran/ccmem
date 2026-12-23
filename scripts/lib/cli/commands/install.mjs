import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../config.mjs';
import { getCodexHome, installCodex, uninstallCodex } from '../../install/codex.mjs';
import { ensureCurrentLink } from '../../install/current.mjs';
import { resolveHookNodePath } from '../../install/node-path.mjs';
import { getOmpAgentDir, installOmp, uninstallOmp } from '../../install/omp.mjs';
import { getPiAgentDir, installPi, uninstallPi } from '../../install/pi.mjs';
import { sharedLoaderConflict, sharedLoaderMessage } from '../../install/shared-dir.mjs';
import { installClaude, installTargets, readSurfaces } from '../../install/surfaces.mjs';
import { CliError } from '../../cli-intent.mjs';
import { getDataRoot } from '../../paths.mjs';

/** Every installer failure is the person's next step, not a crash: its message alone, exit 1. */
function orExplain(run) {
  try {
    return run();
  } catch (error) {
    throw new CliError(error.message);
  }
}

// #625: the node an install writes into the agent's hooks; an unversioned one when there is one, so an nvm upgrade
// does not strand them. Printed, so the person sees which node their hooks will run.
function installNodePath() {
  const node = resolveHookNodePath({ fallbacks: loadConfig().daemon?.platform_install_fallback_node_paths ?? [] });
  process.stdout.write(`ccmem: the hooks will run ${node}\n`);
  return node;
}

// #686: installs name <dataRoot>/current, never this checkout's path, so a release switch never rewrites them.
function installRoot() {
  const ensured = ensureCurrentLink();
  process.stdout.write(`ccmem: code route ${ensured.link} -> ${ensured.target}${ensured.created ? ' (created)' : ''}\n`);
  return ensured.link;
}

/**
 * #686: one command for every place that loads ccmem code outside `current`. Each install runs as its own CLI call, so its
 * checks, backups and messages are exactly those of `ccmem install <target>`. `current` is the one shared precondition, so
 * it is ensured once here and its failure stops everything; the places are independent, so a failing install no longer
 * hides the others (spec 2026-12-21 D4, S7).
 */
export function installAll() {
  const cli = fileURLToPath(new URL('../../../cli.mjs', import.meta.url));
  ensureCurrentLink();
  const planned = installTargets(readSurfaces());
  if (planned.length === 0) {
    process.stdout.write('ccmem: every installed place already loads ccmem through current; nothing to do\n');
  }
  const failed = [];
  for (const { argv } of planned) {
    process.stdout.write(`ccmem install: ccmem ${argv.join(' ')}\n`);
    const run = spawnSync(process.execPath, [...process.execArgv, cli, ...argv], { stdio: 'inherit' });
    if (run.status !== 0) failed.push({ argv, status: run.status ?? run.signal });
  }
  if (failed.length) {
    process.stderr.write(`ccmem install: failed: ${failed.map(({ argv, status }) => `ccmem ${argv.join(' ')} (exit ${status})`).join(', ')}${failed.length < planned.length ? '; the others ran' : ''}\n`);
    return typeof failed[0].status === 'number' && failed[0].status !== 0 ? failed[0].status : 1;
  }
}

export function installClaudeLinks({ 'bin-link': binLink }) {
  const result = orExplain(() => installClaude(binLink ? { binLink: path.resolve(binLink) } : {}));
  let failed = false;
  process.stdout.write(`ccmem: code route ${result.current.link} -> ${result.current.target}${result.current.created ? ' (created)' : ''}\n`);
  for (const link of result.links) {
    if (link.error) {
      process.stderr.write(`ccmem: ${link.name} ${link.path}: ${link.error}\n`);
      failed = true;
    } else {
      process.stdout.write(`ccmem: ${link.name} ${link.path} -> ${link.follows ? `${link.follows} (unchanged; its launcher follows current)` : `${link.target}${link.changed ? '' : ' (unchanged)'}`}\n`);
    }
  }
  for (const fix of result.marketplace) {
    process.stdout.write(`ccmem: removed ${fix.removed.join(', ')} from ${fix.file} (its directory ${fix.dir} is gone); the previous file is backed up at ${fix.backup}\n`);
  }
  process.stdout.write('Claude Code picks the plugin up in new sessions.\n');
  return failed ? 1 : 0;
}

/** `ccmem install|uninstall <codex|omp|pi>`: `verb` is the agent. */
export const install = (_intent, { verb }) => (verb === 'codex' ? installCodexHooks() : installExtension(verb));
export const uninstall = (_intent, { verb }) => (verb === 'codex' ? uninstallCodexHooks() : uninstallExtension(verb));

function installCodexHooks() {
  const result = orExplain(() => installCodex({ codexHome: getCodexHome(), dataRoot: getDataRoot(), repoRoot: installRoot(), execPath: installNodePath() }));
  const target = `${getCodexHome()}/hooks.json`;
  if (result.changed) {
    process.stdout.write(`ccmem: added the ccmem hooks to ${target}\n`);
    if (result.backup) {
      process.stdout.write(`ccmem: the previous file is backed up at ${result.backup}\n`);
    }
    process.stdout.write(`\n${result.diff}\n`);
  } else {
    process.stdout.write(`ccmem: the ccmem hooks are already in ${target}; nothing changed\n`);
  }
  process.stdout.write('Codex hooks run only after you trust them: open codex and run /hooks to approve the three ccmem hooks.\n');
  process.stdout.write('Until you do, non-interactive `codex exec` skips them silently: /hooks is the only way to approve, so do it once in an interactive Codex session.\n');
  process.stdout.write(`Codex tracks their approval under these keys (any change to a hook needs a new approval):\n${result.hookKeys.map((key) => `  ${key}\n`).join('')}`);
}

function uninstallCodexHooks() {
  const result = orExplain(() => uninstallCodex({ codexHome: getCodexHome(), dataRoot: getDataRoot() }));
  const target = `${getCodexHome()}/hooks.json`;
  if (!result.changed) {
    process.stdout.write('ccmem: no ccmem hooks to remove from Codex\n');
  } else if (result.restored) {
    if (result.damagedBackup) {
      process.stdout.write(`ccmem: ${target} did not parse (likely a failed ccmem write); its damaged bytes are saved at ${result.damagedBackup}\n`);
    }
    process.stdout.write(`ccmem: ${target} is back to what it was before install\n`);
  } else {
    process.stdout.write(`ccmem: removed ${result.removed} of ${result.total} ccmem hooks from ${target} and kept the edits made since install\n`);
    if (result.missing.length > 0) {
      process.stdout.write(`ccmem: not found (changed by hand?), left as they are: ${result.missing.join(', ')}\n`);
    }
    process.stdout.write(`ccmem: the edited file is backed up at ${result.backup}\n`);
  }
  if (result.changed) {
    process.stdout.write('Codex\'s own approval records for the removed hooks stay in its config.toml; ccmem never edits that file.\n');
  }
}

/** The two agents that load `<agent dir>/extensions/ccmem.ts`. */
const EXTENSION_AGENTS = {
  omp: {
    label: 'OMP',
    dir: getOmpAgentDir,
    rule: 'CCMEM_OMP_AGENT_DIR, else OMP\'s own profile / PI_CODING_AGENT_DIR rules',
    install: installOmp,
    uninstall: uninstallOmp,
    after: 'OMP loads it the next time it starts; ccmem skips subagents and print-mode runs.'
  },
  pi: {
    label: 'pi',
    dir: getPiAgentDir,
    rule: 'CCMEM_PI_AGENT_DIR, else PI_CODING_AGENT_DIR, else ~/.pi/agent',
    install: installPi,
    uninstall: uninstallPi,
    after: 'pi loads it the next time it starts; ccmem skips print- and json-mode runs.'
  }
};

function installExtension(name) {
  const agent = EXTENSION_AGENTS[name];
  const agentDir = agent.dir();
  process.stdout.write(`ccmem: ${agent.label} agent directory ${agentDir} (${agent.rule})\n`);
  const result = orExplain(() => {
    const conflict = sharedLoaderConflict(name, agentDir, getDataRoot());
    if (conflict) throw new Error(sharedLoaderMessage(agentDir, conflict));
    return agent.install({ agentDir, dataRoot: getDataRoot(), repoRoot: installRoot(), execPath: installNodePath() });
  });
  const target = `${agentDir}/extensions/ccmem.ts`;
  if (result.changed) {
    process.stdout.write(`ccmem: added the ccmem extension at ${target}\n`);
    if (result.backup) {
      process.stdout.write(`ccmem: the previous file is backed up at ${result.backup}\n`);
    }
    process.stdout.write(`\n${result.diff}\n`);
    process.stdout.write(`${agent.after}\n`);
  } else {
    process.stdout.write(`ccmem: the ccmem extension is already installed; nothing changed (${target})\n`);
  }
}

function uninstallExtension(name) {
  const agent = EXTENSION_AGENTS[name];
  const agentDir = agent.dir();
  const result = orExplain(() => agent.uninstall({ agentDir, dataRoot: getDataRoot() }));
  const target = `${agentDir}/extensions/ccmem.ts`;
  if (!result.changed) {
    process.stdout.write(`ccmem: no ccmem extension to remove from ${agent.label}\n`);
  } else {
    if (result.editedBackup) {
      process.stdout.write(`ccmem: ${target} was changed since install; those bytes are saved at ${result.editedBackup}\n`);
    }
    process.stdout.write(`ccmem: removed the ccmem extension; ${target} is back to what it was before install\n`);
  }
}
