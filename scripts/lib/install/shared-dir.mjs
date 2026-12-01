import path from 'node:path';
import { loaderPath } from './extension-loader.mjs';
import { readManifest } from './manifest.mjs';
import { getOmpAgentDir } from './omp.mjs';
import { getPiAgentDir } from './pi.mjs';

/**
 * omp and pi both load `<agent dir>/extensions/ccmem.ts`, and both read PI_CODING_AGENT_DIR (#577). Installing one
 * agent's loader where the other's lives would overwrite it, and each agent would then load the other's extension.
 * Returns why `agent`'s loader in `agentDir` would collide with the other agent's, or null.
 *
 * - the other agent is installed there (its install record's target), whatever the environment says now;
 * - the other agent's directory resolves there. For `install omp` this counts only when pi was pointed there
 *   explicitly (CCMEM_PI_AGENT_DIR): with PI_CODING_AGENT_DIR alone pi resolves to omp's directory, and refusing
 *   omp then would break an omp-only setup that has always worked.
 */
export function sharedLoaderConflict(agent, agentDir, dataRoot, env = process.env) {
  const other = agent === 'pi' ? 'omp' : 'pi';
  const target = path.resolve(loaderPath(agentDir));
  let installedTarget = null;
  try {
    installedTarget = readManifest(dataRoot, other)?.target ?? null;
  } catch {
    installedTarget = null; // an unreadable record is reported by that agent's own uninstall, not here
  }
  if (installedTarget && path.resolve(installedTarget) === target) {
    return { other, reason: 'installed there' };
  }
  const resolves = other === 'omp' || env.CCMEM_PI_AGENT_DIR !== undefined;
  const otherDir = other === 'omp' ? getOmpAgentDir(env) : getPiAgentDir(env);
  if (resolves && path.resolve(loaderPath(otherDir)) === target) {
    return { other, reason: 'its agent directory resolves there' };
  }
  return null;
}

export function sharedLoaderMessage(agentDir, { other, reason }) {
  return `${loaderPath(agentDir)} is also ${other}'s extension loader (${reason}); omp and pi both read `
    + `PI_CODING_AGENT_DIR and both load extensions/ccmem.ts. Point CCMEM_OMP_AGENT_DIR or CCMEM_PI_AGENT_DIR elsewhere; nothing was written`;
}
