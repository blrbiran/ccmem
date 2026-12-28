import { cmdAdminAlias } from '../../admin/alias.mjs';
import { cmdForget } from '../../cmd/forget.mjs';
import { cmdPin } from '../../cmd/pin.mjs';
import { cmdPromote } from '../../cmd/promote.mjs';
import { cmdRevert, cmdRevertBatch } from '../../cmd/revert.mjs';
import { cmdUnarchive } from '../../cmd/unarchive.mjs';
import { CliError } from '../../cli-intent.mjs';
import { createStdinLineReader } from '../text.mjs';

const notFound = (id) => new CliError('memory not found', { exitCode: 2, status: 'not_found', id });

export async function forget({ id }, { openStore }) {
  const result = await cmdForget(openStore(), { id });
  if (!result) throw notFound(id);
  process.stdout.write(`ccmem: forgot memory #m${result.id} (${result.scope} ${result.type}; archived, see ccmem audit show ${result.audit_id}; undo: ccmem unarchive ${result.id})\n`);
}

export function unarchive({ id }, { openStore }) {
  const result = cmdUnarchive(openStore(), { id });
  if (!result) throw notFound(id);
  if (result.status === 'refused') throw new CliError(`cannot unarchive memory #m${id}: ${result.reason}`, { exitCode: 64, status: 'refused', id });
  const notes = [
    ...(result.undated ? ['its passed expiry date was removed'] : []),
    ...(result.restoredTo === 'quarantine' ? ['still hidden: ccmem resurrect --quarantined decides about it'] : []),
    ...(result.supersededBy === null ? [] : [`still replaced by m${result.supersededBy}${result.automaticReplacement ? '' : `: ccmem revert ${result.id}`}`])
  ];
  process.stdout.write(`ccmem: unarchived #m${result.id} -> ${result.restoredTo}${notes.map((note) => `; ${note}`).join('')}\n`);
}

export function revert({ id }, { openStore }) {
  const result = cmdRevert(openStore(), { id });
  if (result.status === 'not_found') throw notFound(id);
  if (result.status === 'unsupported') throw new CliError(`cannot revert memory #m${id}: ${result.reason}`, { exitCode: 64, status: 'refused', id });
  if (result.status === 'replacement_undone') {
    process.stdout.write(`ccmem: restored #m${result.id}; archived #m${result.replacementId} (automatic replacement undone)\n`);
  } else if (result.status === 'restored') {
    const live = ['active', 'probation'].includes(result.decayStatus);
    process.stdout.write(`ccmem: restored #m${result.id} (it had been replaced by m${result.replacementId}, which stays)${live ? '' : `, but it is not injectable (decay_status=${result.decayStatus})`}\n`);
  } else {
    process.stdout.write(`ccmem: reverted merge #m${result.id}; restored ${result.restoredIds.length} source memories\n`);
  }
}

export function revertBatch({ batch }, { openStore }) {
  const result = cmdRevertBatch(openStore(), { batchId: batch });
  if (result === null) throw new CliError(`audit row ${batch} not found`, { exitCode: 2, status: 'not_found', id: batch });
  if (result.refused) {
    throw new CliError(`cannot revert: ${result.refused}; \`ccmem audit list --action lifecycle_flagged\` lists them`, { exitCode: 64, status: 'refused', id: batch });
  }
  process.stdout.write(`ccmem: restored ${result.rows.length} of ${result.rows.length + result.skipped.length} memories of batch ${batch}\n`);
  for (const row of result.rows) process.stdout.write(`  #m${row.id} ${row.decay_status} -> ${row.restored_to}\n`);
  for (const { id, reason } of result.skipped) process.stdout.write(`  #m${id} skipped: ${reason}\n`);
}

export async function pin({ id, remove }, { openStore }) {
  const result = await cmdPin(openStore(), { id, remove });
  if (!result) throw notFound(id);
  process.stdout.write(`ccmem: ${result.pinned ? 'pinned' : 'unpinned'} memory #m${result.id}\n`);
}

export async function promote({ id, global = false }, { openStore }) {
  const readLine = createStdinLineReader();
  const result = await cmdPromote(openStore(), {
    id,
    global,
    confirm: (mem) => {
      if (global) {
        process.stdout.write(
          `Promote to GLOBAL (visible in every project):\n  "${mem.content}"\nType PROMOTE GLOBAL to confirm: `
        );
      } else {
        process.stdout.write(`Promote episode→rule (project):\n  "${mem.content}"\nType PROMOTE to confirm: `);
      }

      return readLine();
    }
  });
  if (result.status === 'not_found') throw notFound(id);
  if (result.status === 'blocked') throw new CliError('BLOCKED — cannot promote dangerous/secret memory to global', { exitCode: 78, status: 'refused', id });
  if (result.status === 'unsupported') throw new CliError(result.reason, { exitCode: 64, status: 'refused', id });
  process.stdout.write(result.status === 'cancelled' ? 'ccmem: cancelled\n' : `ccmem: promoted memory #m${result.id}\n`);
}

export async function alias({ 'old-project-key': oldKey, 'new-project-key': newKey }, { openStore }) {
  const readLine = createStdinLineReader();
  const result = await cmdAdminAlias(openStore(), {
    oldKey,
    newKey,
    confirm: ({ count }) => {
      process.stdout.write(
        `Alias: "${oldKey}" → "${newKey}" (${count} memories)\n` +
        'Type ALIAS to confirm: '
      );
      return readLine();
    }
  });
  if (result.status === 'usage' || result.status === 'not_found') {
    process.stderr.write(`${result.reason}\n`);
    return result.status === 'usage' ? 64 : 2;
  }
  process.stdout.write(result.status === 'cancelled' ? 'ccmem: cancelled\n'
    : `ccmem: aliased ${result.updated_count} memories from "${result.oldKey}" → "${result.newKey}"\n`);
}
