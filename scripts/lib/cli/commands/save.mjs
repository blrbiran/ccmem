import { cmdSave, assertMemoryContent, assertReplacementInjectable, checkReplacementTarget, prepareMemory } from '../../cmd/save.mjs';
import { importRows, readImportDocument } from '../../cmd/import.mjs';
import { CliError, CliUsageError } from '../../cli-intent.mjs';
import { parseMemoryId } from '../../memory-id.mjs';
import { openExistingReader } from '../store.mjs';

/**
 * #568: read a `--expires` value as epoch ms, or null when it is neither an ISO 8601 date nor `+<n>[d|h|m]` (relative to
 * `now`). Relative units are days, hours, minutes; the result must be a positive integer.
 */
function parseExpiry(raw, now) {
  const text = String(raw).trim();
  const relative = /^\+(\d+)([dhm])$/i.exec(text);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const step = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000;
    const at = now + amount * step;
    return amount > 0 && Number.isSafeInteger(at) ? at : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function save(intent, { openStore }) {
  const { content } = intent;
  const expiresAt = intent.expires === undefined ? null : parseExpiry(intent.expires, Date.now());
  const replaces = intent.replaces === undefined ? null : parseMemoryId(intent.replaces);
  if (intent.expires !== undefined && expiresAt === null) {
    throw new CliUsageError(`--expires could not read ${JSON.stringify(intent.expires)}; give an ISO 8601 date or +<n>[dhm]`);
  }
  if (intent.replaces !== undefined && !(replaces > 0)) {
    throw new CliUsageError(`--replaces wants a positive memory id (123 or m123), got ${JSON.stringify(intent.replaces)}`);
  }
  const options = { cwd: process.cwd(), content, scope: intent.global ? 'global' : 'project', expiresAt, replaces };
  let result;
  try {
    assertMemoryContent(content);
    if (replaces !== null) {
      // The effective scope is known after Tier 3. Probe the target without opening a writer or starting maintenance.
      const { row } = prepareMemory({ ...options, embedSync: false });
      const reader = openExistingReader();
      try {
        checkReplacementTarget(reader, replaces, row);
        assertReplacementInjectable(replaces, row);
      } finally {
        reader?.close();
      }
    }
    result = await cmdSave(openStore(), options);
  } catch (error) {
    if (error?.exitCode !== 64) throw error;
    const reason = error.message.replace(/^ccmem: /, '');
    throw new CliError(error.code === 'CCMEM_REPLACES_REFUSED' ? reason : `save: ${reason}`, { exitCode: 64, status: 'refused' });
  }
  process.stdout.write(`ccmem: saved memory #${result.id} (${result.scope} ${result.type})\n`);
  if (result.replaced_id !== null) {
    process.stdout.write(`ccmem: m${result.replaced_id} is superseded by m${result.id}\n`);
  }
  // #567: stored anyway (the person asked for it); the stderr line says which memory it nearly repeats.
  if (result.near_duplicate) {
    const { id, metric, score } = result.near_duplicate;
    process.stderr.write(`ccmem: near-duplicate of m${id} (${metric} ${score.toFixed(2)})\n`);
  } else if (result.near_duplicate_warning) {
    process.stderr.write(`ccmem: near-duplicate check failed (${result.near_duplicate_warning})\n`);
  }
}

export async function importFile({ file }, { openStore }) {
  const memories = readImportDocument(file);
  const result = await importRows(memories.length ? openStore() : null, process.cwd(), memories);
  process.stdout.write(
    `ccmem: imported ${result.imported}, skipped ${result.skipped} (${result.duplicates} already present, ${result.failed} failed); ${result.near_duplicates} imported as near-duplicates\n`
  );
  if (result.pending_embeddings > 0) {
    process.stderr.write(
      `ccmem: ${result.pending_embeddings} memories imported without embeddings (vec_backfill will process them)\n`
    );
  }
}
