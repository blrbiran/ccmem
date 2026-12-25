import { cmdExport, cmdRunMemoryExport } from '../../cmd/export.mjs';
import { CliUsageError } from '../../cli-intent.mjs';
import { loadConfig } from '../../config.mjs';
import { resolveProjectKey } from '../../project-key.mjs';

export function exportMemories({ scope = null }, { openStore }) {
  const payload = cmdExport(openStore(), { scope, projectKey: scope === 'project' ? resolveProjectKey(process.cwd()) : null });
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

const GOAL_MAX_BYTES = 1024 * 1024;

/** The task's goal on stdin, or null when it is empty, too long or not text. */
async function readGoal(input) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > GOAL_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return text.trim() && !text.includes('\0') ? text : null;
  } catch { return null; }
}

/** Orca waits 30 s for the whole answer; an embedding server that hangs must leave time to rank by words. */
const EMBED_TIMEOUT_MS = 5000;
function withShortEmbedding(config) {
  const embedding = { ...config.embedding };
  for (const key of ['ollama_timeout_ms', 'openai_timeout_ms', 'api_timeout_ms']) {
    embedding[key] = Math.min(Number(embedding[key]) || EMBED_TIMEOUT_MS, EMBED_TIMEOUT_MS);
  }
  return { ...config, embedding };
}

/** The goal is private: no message here may repeat it, so a failure is one fixed line. */
export async function exportForRun(_intent, { openStore }) {
  const goal = await readGoal(process.stdin);
  if (goal === null) throw new CliUsageError('the goal on stdin is empty, too long or not text');
  const db = openStore();
  try {
    const answer = await cmdRunMemoryExport(db, { projectKey: resolveProjectKey(process.cwd()), goal, config: withShortEmbedding(loadConfig()) });
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  } catch {
    process.stderr.write('ccmem: run memory is unavailable\n');
    return 1;
  }
}
