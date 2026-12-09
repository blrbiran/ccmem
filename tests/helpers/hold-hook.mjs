import { appendFileSync } from 'node:fs';

/**
 * A stand-in for hook-run.mjs's hookOutcome, loaded by the hook service's compute thread only when
 * CCMEM_TEST_MODE=1 and CCMEM_TEST_HOOK_MODULE names this file (concurrency spec criterion A1). It records each run
 * (hookData.runsFile, one JSON line: the client's id and the wall-clock start) and then holds the thread synchronously
 * for hookData.holdMs, as a slow handler would.
 */
export async function hookOutcome(mode, _argv, hookData) {
  const at = Date.now();
  if (hookData.runsFile) appendFileSync(hookData.runsFile, `${JSON.stringify({ id: hookData.id ?? null, mode, at })}\n`);
  const until = at + Number(hookData.holdMs ?? 0);
  while (Date.now() < until);
  return { kind: 'silent' };
}
