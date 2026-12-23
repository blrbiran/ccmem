import { readFileSync } from 'node:fs';
import { cmdOrcaCorrectionUpsert, cmdOrcaCorrectionWithdraw, OrcaCorrectionInputError, parseOrcaCorrectionInput } from '../../cmd/orca-correction.mjs';
import { cmdOrcaOutcomeList, cmdOrcaOutcomeUpsert, OrcaOutcomeInputError, parseOrcaOutcomeInput, parseSinceDate } from '../../cmd/orca-outcome.mjs';
import { CliError } from '../../cli-intent.mjs';

/**
 * Exit 64: this input is refused and re-sending it will not help (a malformed payload, or a different body for an already
 * recorded run); exit 1: anything else (e.g. a busy database), retry later. Specs
 * docs/superpowers/specs/2026-10-21-orca-correction-import-design.md §2 and 2026-11-21-run-outcome-writeback-design.md §2.
 */
async function answering(command, run) {
  try {
    return await run();
  } catch (error) {
    const refused = error instanceof OrcaCorrectionInputError || error instanceof OrcaOutcomeInputError || error.exitCode === 64;
    throw new CliError(`${command}: ${error.message}`, refused ? { exitCode: 64, status: 'refused' } : {});
  }
}

export const correction = (_intent, { openStore, verb }) => answering('orca-correction', async () => {
  const input = parseOrcaCorrectionInput(readFileSync(0, 'utf8'), verb);
  const run = verb === 'upsert' ? cmdOrcaCorrectionUpsert : cmdOrcaCorrectionWithdraw;
  process.stdout.write(`${JSON.stringify(await run(openStore(), { cwd: process.cwd(), input }))}\n`);
});

export const outcomeUpsert = (_intent, { openStore }) => answering('orca-outcome', () => {
  const input = parseOrcaOutcomeInput(readFileSync(0, 'utf8'));
  const result = cmdOrcaOutcomeUpsert(openStore(), { cwd: process.cwd(), input });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.state === 'refused' ? 64 : 0;
});

export const outcomeList = ({ project = null, since = null, json }, { openStore }) => answering('orca-outcome', () => {
  const sinceMs = parseSinceDate(since);
  const result = cmdOrcaOutcomeList(openStore(), { project, since: sinceMs });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  for (const row of result.rows) {
    process.stdout.write(
      `run ${row.runId} project=${row.projectKey} task=${row.taskId ?? '-'} attempt=${row.attempt ?? '-'} ` +
      `outcome=${row.outcome} abandoned=${row.abandoned} observedAt=${row.observedAt} memoryIds=[${row.memoryIds.join(',')}]\n`
    );
  }
  for (const tally of result.memories) {
    process.stdout.write(
      `memory ${tally.memoryId}: carried=${tally.carried} succeeded=${tally.succeeded} failed=${tally.failed} ` +
      `exhausted=${tally.exhausted} cancelled=${tally.cancelled} blocked_waiting_human=${tally.blocked_waiting_human}\n`
    );
  }
});
