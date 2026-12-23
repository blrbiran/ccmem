import { MIGRATION_REMEDY } from './db.mjs';
import { recordMetric } from './metrics.mjs';

/**
 * Per-hook budgets, exported so hooks.json can be checked against them.
 *
 * A budget is the point at which ccmem gives up and returns an empty context.
 * The harness timeout in hooks.json must be strictly larger, or the process is
 * killed before the graceful path can write stdout and its metrics row.
 *
 * Read the limitation below before trusting these numbers: the budget only
 * bounds ASYNC work. It cannot interrupt a synchronous run, and ccmem's hooks
 * are mostly synchronous — node:sqlite is a synchronous API and the stop hook
 * reads the whole transcript before touching the database. Measured: the stop
 * hook exceeded its 200ms budget in 50.2% of 2547 runs and recorded a timeout
 * in exactly none of them. So the harness timeout is not merely a backstop
 * behind the budget — for synchronous work it is the ONLY limit, and it has to
 * be sized against the work's real p99, not against the budget.
 */
export const HOOK_BUDGET_MS = {
  session_start: 200,
  prompt_submit: 2000,
  stop: 200
};

/** Kept for callers that import the prompt-submit budget by name. */
export const PROMPT_SUBMIT_BUDGET_MS = HOOK_BUDGET_MS.prompt_submit;

/**
 * How much wall clock must still be available AFTER the embed call gives up.
 * A timed-out embed is not the end of the hook: prompt_submit then runs the
 * whole lexical fallback, and that work is
 * synchronous, so no budget can interrupt it — only the harness kill can.
 *
 * 1500 is the measured max of (ms_total - embedMs) across the B-fail rows of
 * the 2026-08-05..08-09 window (observed max 1476ms, p50 161, p90 263).
 * It is deliberately the MAX and not a quantile: this reserve exists to keep
 * the worst case inside the harness timeout, and the harness kill is not a
 * budget that degrades gracefully — it takes stdout and the metrics row with it.
 */
export const LEXICAL_FALLBACK_RESERVE_MS = 1500;

const HOOK_EVENT_NAMES = {
  session_start: 'SessionStart',
  prompt_submit: 'UserPromptSubmit'
};

function buildHookPayload(hookName, result) {
  if (hookName === 'stop' || hookName === 'session_end') {
    return {};
  }

  return {
    // #593: a message the person sees (Claude Code shows a top-level systemMessage; additionalContext goes to the model).
    ...(typeof result._systemMessage === 'string' ? { systemMessage: result._systemMessage } : {}),
    hookSpecificOutput: {
      hookEventName: HOOK_EVENT_NAMES[hookName],
      additionalContext: result.additionalContext ?? ''
    }
  };
}

/**
 * #593: with a migration pending, a session started with memory silently off (the reason was on stderr, which the
 * person does not see). SessionStart now says so in a top-level systemMessage for every agent: Claude Code and Codex
 * both show it (Codex's hook output wire has the same field), and the omp/pi extensions hand it to `ctx.ui.notify`.
 */
export function migrationNotice(hookName, error) {
  if (hookName !== 'session_start') return null;
  if (error?.constructor?.name !== 'MigrationRequiredError') return null;
  return `ccmem: memory is off for this session -- ${error.message}`;
}

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §3.3: memory still injected from the old schema while an additive
 * migration is pending, and nothing saved. The command is the one MigrationRequiredError prints.
 */
export function frozenNotice({ version, target }) {
  return `ccmem: memory is read-only for this session -- schema ${version}, code expects ${target}: memories are still injected, but nothing from this session is saved; ${MIGRATION_REMEDY}.`;
}

/** The metrics field that counts prompts served read-only (spec §3.4). */
export function frozenMetricFields(db) {
  return db.pendingMigration === undefined ? {} : { schema_pending: `${db.pendingMigration.version}->${db.pendingMigration.target}` };
}

/**
 * Spec §2.2: while frozen, a SQLite error (one carrying `errcode`) means the code read something the pending migration
 * adds (or tried a write a skip missed): memory is off, as it was before this design, and the person is told why. Any
 * other error is not the migration's fault and is returned unchanged (review R-N4). The handlers throw what this returns.
 */
export async function frozenError(db, error) {
  if (db.pendingMigration === undefined || error?.errcode === undefined) return error;
  process.stderr.write(`ccmem: read-only view failed (${error.message})\n`);
  const { MigrationRequiredError } = await import('./db.mjs');
  return new MigrationRequiredError(db.pendingMigration.version, db.pendingMigration.target);
}

/**
 * The handler under its budget: what the hook would answer, never a throw. Shared by the inline hook and the warm
 * service (spec 2026-12-09-warm-hook-service-design.md §9 item 6), so a budget expiry looks the same on both paths.
 */
export async function runWithBudget(hookName, timeoutMs, fn) {
  let timer;
  // An expired handler keeps running after its empty answer was given; it asks `live()` before recording a delivery.
  let expired = false;
  try {
    return await Promise.race([
      fn(() => !expired),
      new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('timeout')); }, timeoutMs); })
    ]);
  } catch (error) {
    process.stderr.write(`ccmem: ${hookName} failed (${error.message})\n`);
    const notice = migrationNotice(hookName, error);
    return { additionalContext: '', _error: error.message, ...(notice === null ? {} : { _systemMessage: notice }) };
  } finally {
    // A long-lived caller (the warm service) must not keep one timer per request; the inline hook exits right after.
    clearTimeout(timer);
  }
}

/** Writes the hook's stdout and its metrics line, then exits. `msBusiness` is the handler's own time. */
export async function emitHookResult(hookName, result, msBusiness, tEntry) {
  const payload = JSON.stringify(buildHookPayload(hookName, result));

  await new Promise((resolve) => process.stdout.write(payload, resolve));
  const tStdoutDone = process.hrtime.bigint();

  recordMetric({
    hook: hookName,
    ms_business: msBusiness,
    ms_total: Number(tStdoutDone - tEntry) / 1e6,
    error: result._error ?? null,
    ...(result._metricFields && typeof result._metricFields === 'object' ? result._metricFields : {})
  });

  process.exit(0);
}

export async function withHookSafety(hookName, timeoutMs, fn, tEntry = process.hrtime.bigint()) {
  const tBusinessStart = process.hrtime.bigint();
  const result = await runWithBudget(hookName, timeoutMs, fn);
  const tBusinessEnd = process.hrtime.bigint();
  await emitHookResult(hookName, result, Number(tBusinessEnd - tBusinessStart) / 1e6, tEntry);
}
