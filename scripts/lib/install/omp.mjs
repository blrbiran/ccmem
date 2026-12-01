import os from 'node:os';
import path from 'node:path';
import { installLoader, uninstallLoader } from './extension-loader.mjs';
import { writeOwnedFile } from './manifest.mjs';

/**
 * `ccmem install|uninstall omp`: writes `<agentDir>/extensions/ccmem.ts`, a
 * three-line loader for integrations/omp/ccmem-extension.ts, and removes it
 * again. OMP auto-discovers every `*.ts` / `*.js` directly in the agent
 * directory's `extensions/` (docs/extension-loading.md, "Auto-discovered native
 * extension modules"), so no OMP config file is edited.
 *
 * A different ccmem.ts already there is backed up, replaced, and put back on
 * uninstall. Backups are named `ccmem.ts.bak.<ms>`, which OMP's `*.{ts,js}`
 * scan does not pick up.
 */

const AGENT = 'omp';

/**
 * The agent directory OMP itself would use (pi-utils src/dirs.ts in the
 * installed 18.10.1): a named profile (OMP_PROFILE, else PI_PROFILE) gets
 * `~/<PI_CONFIG_DIR|.omp>/profiles/<name>/agent` and ignores
 * PI_CODING_AGENT_DIR; otherwise PI_CODING_AGENT_DIR replaces
 * `~/<PI_CONFIG_DIR|.omp>/agent`. CCMEM_OMP_AGENT_DIR overrides all of it.
 */
export function getOmpAgentDir(env = process.env) {
  if (env.CCMEM_OMP_AGENT_DIR !== undefined) {
    return env.CCMEM_OMP_AGENT_DIR;
  }

  const configRoot = path.join(os.homedir(), env.PI_CONFIG_DIR || '.omp');
  const profile = (env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE)?.trim();
  if (profile) {
    return path.join(configRoot, 'profiles', profile, 'agent');
  }
  if (env.PI_CODING_AGENT_DIR) {
    return path.resolve(env.PI_CODING_AGENT_DIR);
  }
  return path.join(configRoot, 'agent');
}

export function ompLoaderSource({ repoRoot, execPath }) {
  return [
    '// Written by `ccmem install omp`; `ccmem uninstall omp` removes it.',
    `import { createCcmemExtension } from '${repoRoot}/integrations/omp/ccmem-extension.ts';`,
    `export default createCcmemExtension({ node: '${execPath}', hookScript: '${repoRoot}/scripts/hook.mjs' });`,
    ''
  ].join('\n');
}

// `writeFile` is a seam for the failure tests; callers leave it at the default.
export function installOmp({ agentDir, dataRoot, repoRoot, execPath, writeFile = writeOwnedFile }) {
  return installLoader({ agent: AGENT, agentDir, dataRoot, repoRoot, execPath, loaderSource: ompLoaderSource, writeFile });
}

export function uninstallOmp({ agentDir, dataRoot }) {
  return uninstallLoader({ agent: AGENT, envVar: 'CCMEM_OMP_AGENT_DIR', agentDir, dataRoot });
}
