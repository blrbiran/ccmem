import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAMP_DIRS = ['scripts', 'hooks'];

/**
 * The code the hook service runs from (warm-hook spec review finding 2): every file under scripts/ and hooks/, not only
 * the daemon's own. Its own module so the acceptor thread can take it without loading the compute thread's imports
 * (concurrency spec §4.1: the acceptor imports no node:sqlite).
 */
export function codeTreeStamp(root = REPO_ROOT) {
  let mtimeMs = 0;
  let size = 0;
  let files = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          const stat = statSync(full);
          mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
          size += stat.size;
          files += 1;
        } catch {}
      }
    }
  };
  for (const dir of STAMP_DIRS) walk(path.join(root, dir));
  return `${mtimeMs}:${size}:${files}`;
}
