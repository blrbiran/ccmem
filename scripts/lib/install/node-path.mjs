import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readManifest } from './manifest.mjs';

/**
 * #625: which node an agent's hooks run on, and whether the node an install recorded is still there.
 *
 * An install writes an absolute node path into the agent's hook commands (Codex) or loader (omp, pi). The node that
 * runs `ccmem install` is usually nvm's versioned one (`bin/ccmem` execs `node` from PATH), so a later
 * `nvm uninstall` of that version left every hook of that agent failing silently. The pi install on this machine
 * recorded `~/.nvm/versions/node/v22.23.4/bin/node`.
 */

const AGENTS = ['codex', 'omp', 'pi'];

function uniq(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim()))];
}

// A node that can run the hooks: node:sqlite opens, with FTS5 (without it retrieval falls back to LIKE).
export function nodeCanRunHooks(node) {
  const probe = "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)')";
  const result = spawnSync(node, ['--no-warnings', '--experimental-sqlite', '-e', probe], { stdio: 'ignore', timeout: 10_000 });
  return result.status === 0;
}

/**
 * The node to record: CCMEM_INSTALL_NODE_PATH when it exists (an explicit choice, used as given); else the first of
 * `fallbacks` (the daemon's own list, `daemon.platform_install_fallback_node_paths`: unversioned paths such as
 * /usr/local/bin/node) that exists and can run the hooks; else the node running the install. The probe matters: a
 * fallback can exist and still not start (this machine's /opt/homebrew/bin/node is missing a library).
 */
export function resolveHookNodePath({ env = process.env, fallbacks = [], execPath = process.execPath, canRunHooks = nodeCanRunHooks } = {}) {
  if (env.CCMEM_INSTALL_NODE_PATH && existsSync(env.CCMEM_INSTALL_NODE_PATH)) {
    return env.CCMEM_INSTALL_NODE_PATH;
  }
  for (const candidate of uniq(fallbacks)) {
    if (candidate === execPath || (existsSync(candidate) && canRunHooks(candidate))) {
      return candidate;
    }
  }
  return execPath;
}

// The node path in an install record: the first word of Codex's hook commands, the `node: '...'` of a loader.
function recordedNode(agent, manifest) {
  if (agent === 'codex') {
    const command = manifest?.entries?.[0]?.group?.hooks?.[0]?.command;
    return typeof command === 'string' ? command.split(' ')[0] : null;
  }
  const match = /\bnode: '([^']+)'/.exec(typeof manifest?.content === 'string' ? manifest.content : '');
  return match ? match[1] : null;
}

/** Each recorded install with the node it runs and whether that node still exists. Unreadable records are skipped. */
export function installedNodePaths(dataRoot) {
  const out = [];
  for (const agent of AGENTS) {
    let manifest;
    try {
      manifest = readManifest(dataRoot, agent);
    } catch {
      continue;
    }
    const node = manifest ? recordedNode(agent, manifest) : null;
    if (node) {
      out.push({ agent, node, exists: existsSync(node) });
    }
  }
  return out;
}
