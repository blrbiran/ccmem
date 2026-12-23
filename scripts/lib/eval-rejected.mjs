import { appendFileSync } from 'node:fs';
import path from 'node:path';

import { getDataRoot } from './paths.mjs';

/**
 * `eval.record_rejected` (default false): the full text of a memory the extraction refused, one JSON line in
 * `<dataRoot>/eval-rejected.jsonl` (0600). The audits keep an 80-character excerpt, too little to judge later whether
 * the refusal was right. Never throws: a measurement aid must not cost the person a memory.
 */
export function recordRejected(config, entry) {
  if (config?.eval?.record_rejected !== true) return;
  try {
    appendFileSync(path.join(getDataRoot(), 'eval-rejected.jsonl'), `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`ccmem: eval.record_rejected could not write (${error.code ?? error.message})\n`);
  }
}
