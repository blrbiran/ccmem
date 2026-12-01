import os from 'node:os';
import path from 'node:path';
import { installLoader, loaderPath, uninstallLoader } from './extension-loader.mjs';
import { getOmpAgentDir } from './omp.mjs';
import { writeOwnedFile } from './manifest.mjs';

/**
 * `ccmem install|uninstall pi` (#577): writes `<agentDir>/extensions/ccmem.ts`, a three-line loader for
 * integrations/pi/ccmem-extension.ts, and removes it again. pi auto-discovers every `*.ts` / `*.js` directly in the
 * agent directory's `extensions/` (pi 1.6.0 dist/core/extensions/loader.js), so no pi config file is edited. Same
 * backup, manifest and mode rules as omp (extension-loader.mjs).
 */

const AGENT = 'pi';

/**
 * The agent directory pi itself would use (pi 1.6.0 dist/config.js getAgentDir): PI_CODING_AGENT_DIR, else
 * ~/.pi/agent. CCMEM_PI_AGENT_DIR overrides both.
 */
export function getPiAgentDir(env = process.env) {
  if (env.CCMEM_PI_AGENT_DIR !== undefined) {
    return env.CCMEM_PI_AGENT_DIR;
  }
  if (env.PI_CODING_AGENT_DIR) {
    return path.resolve(env.PI_CODING_AGENT_DIR);
  }
  return path.join(os.homedir(), '.pi', 'agent');
}

export function piLoaderSource({ repoRoot, execPath }) {
  return [
    '// Written by `ccmem install pi`; `ccmem uninstall pi` removes it.',
    `import { createCcmemPiExtension } from '${repoRoot}/integrations/pi/ccmem-extension.ts';`,
    `export default createCcmemPiExtension({ node: '${execPath}', hookScript: '${repoRoot}/scripts/hook.mjs' });`,
    ''
  ].join('\n');
}

/**
 * omp also honours PI_CODING_AGENT_DIR, and both agents' loaders are `extensions/ccmem.ts`: in a shared directory one
 * install would overwrite the other's loader and each agent would load the other's extension. Refuse instead.
 */
export function sharedWithOmp(agentDir, env = process.env) {
  return path.resolve(loaderPath(agentDir)) === path.resolve(loaderPath(getOmpAgentDir(env)));
}

// `writeFile` is a seam for failure tests; callers leave it at the default.
export function installPi({ agentDir, dataRoot, repoRoot, execPath, writeFile = writeOwnedFile }) {
  return installLoader({ agent: AGENT, agentDir, dataRoot, repoRoot, execPath, loaderSource: piLoaderSource, writeFile });
}

export function uninstallPi({ agentDir, dataRoot }) {
  return uninstallLoader({ agent: AGENT, envVar: 'CCMEM_PI_AGENT_DIR', agentDir, dataRoot });
}
