import { createHash } from 'node:crypto';
import { readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

/*
 * Until 2026-12-24 ccmem wrote a session's memories to `<cwd>/.ccmem/context-<hash>.md` and asked the model to read it.
 * Memories are now put in the conversation. These two remove what that left behind, and nothing else in the directory.
 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const dirOf = (cwd) => path.join(cwd, '.ccmem');

const quietly = (fn) => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

/** This session's own file: a session that began before the change is still told to read it, and must not find old rows. */
export function removeSessionContextFile(cwd, sessionId) {
  const name = `context-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)}.md`;
  quietly(() => unlinkSync(path.join(dirOf(cwd), name)));
}

/** Context files older than a day, whoever's they were, then the directory once it is empty. */
export function removeStaleContextFiles(cwd, now = Date.now()) {
  const dir = dirOf(cwd);
  for (const name of quietly(() => readdirSync(dir)) ?? []) {
    if (!/^context(-.+)?\.md$/.test(name)) continue;
    const file = path.join(dir, name);
    quietly(() => { if (now - statSync(file).mtimeMs > MAX_AGE_MS) unlinkSync(file); });
  }
  quietly(() => rmdirSync(dir));
}
