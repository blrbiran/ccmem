import { parseAgentArg } from './agents.mjs';

/**
 * What one hook invocation answers, computed the same way inline (hook.mjs) and in the warm service
 * (daemon/hook-worker.mjs) -- spec 2026-12-09-warm-hook-service-design.md §3.3/§3.4. Never writes stdout and never
 * exits: the caller renders the outcome (hook.mjs renderOutcome).
 *
 * Outcomes:
 *   { kind: 'silent' }                      internal or blacklisted session: empty output, no metrics line
 *   { kind: 'none' }                        an unknown mode: nothing at all (as before)
 *   { kind: 'result', hookName, result, msBusiness }
 *   { kind: 'migration', message, notice }  MigrationRequiredError outside a handler's own budget
 */
export async function hookOutcome(mode, argv, hookData, deps = {}) {
  const parsedAgent = parseAgentArg(argv);
  const input = { ...hookData, ccmem_agent: parsedAgent.behaviour, ccmem_attribution: parsedAgent.attribution };

  try {
    if (process.env.CCMEM_INTERNAL === '1' || await isBlacklistedSession(input.session_id)) {
      return { kind: 'silent' };
    }

    const { runWithBudget, HOOK_BUDGET_MS, PROMPT_SUBMIT_BUDGET_MS } = await import('./hook-safety.mjs');
    const metric = (result) => withAgentMetric(result, parsedAgent, input);
    const timed = async (hookName, budget, fn) => {
      const started = process.hrtime.bigint();
      const result = await runWithBudget(hookName, budget, fn);
      return { kind: 'result', hookName, result, msBusiness: Number(process.hrtime.bigint() - started) / 1e6 };
    };

    if (mode === 'session-start') {
      const { handleSessionStart } = await import('../handlers/session-start.mjs');
      return timed('session_start', HOOK_BUDGET_MS.session_start, async (live) => metric(await handleSessionStart(input, { live })));
    }

    if (mode === 'prompt-submit') {
      const { handlePromptSubmit } = await import('../handlers/prompt-submit.mjs');
      return timed('prompt_submit', PROMPT_SUBMIT_BUDGET_MS, async (live) => metric(await handlePromptSubmit(input, { ...deps, live })));
    }

    if (mode === 'stop') {
      const { openDb } = await import('./db.mjs');
      const { handleStop } = await import('../handlers/stop.mjs');
      const db = openDb();
      return timed('stop', HOOK_BUDGET_MS.stop, async () => {
        try {
          return metric(await handleStop(db, input));
        } finally {
          db.close();
        }
      });
    }

    return { kind: 'none' };
  } catch (error) {
    // Imported here, not above: an internal or early-exiting hook must not load node:sqlite at all (its warning is stderr).
    const { MigrationRequiredError } = await import('./db.mjs');
    if (!(error instanceof MigrationRequiredError)) throw error;
    const { migrationNotice } = await import('./hook-safety.mjs');
    // #593: the person sees why memory is off (SessionStart, every agent; omp/pi surface it through ctx.ui.notify).
    return { kind: 'migration', message: error.message, notice: migrationNotice(mode === 'session-start' ? 'session_start' : mode, error) };
  }
}

/** `--agent <id>` names the calling agent; an unrecognised id is reported once on stderr (#577). */
export function agentWarning(argv) {
  const parsedAgent = parseAgentArg(argv);
  return parsedAgent.unrecognised === null
    ? null
    : `ccmem: unrecognised --agent '${parsedAgent.unrecognised}'; using Claude Code's output, not attributed\n`;
}

async function isBlacklistedSession(sessionId) {
  if (!sessionId) {
    return false;
  }

  const { openDb } = await import('./db.mjs');
  // Spec 2026-12-03 §3.2: a read; with only additive migrations pending it reads the old schema read-only.
  const db = openDb({ readStale: true });

  try {
    const row = db.prepare(
      `SELECT 1
       FROM ccmem_blacklisted_sessions
       WHERE session_id = ?
         AND expires_at > ?`
    ).get(sessionId, Date.now());

    return Boolean(row);
  } finally {
    db.close();
  }
}

/**
 * #576: every hook's metrics line carries the agent, without each handler's own return value growing a field (the handlers'
 * results are asserted deep-equal by their tests; `_metricFields` is the channel withHookSafety already merges into the line).
 */
function withAgentMetric(result, parsedAgent, hookData) {
  const answered = result && typeof result === 'object' ? result : {};
  const fields = answered._metricFields && typeof answered._metricFields === 'object' ? answered._metricFields : {};
  // #577: the attribution, NULL for an unrecognised id (which the line names instead, for diagnose to count).
  const unrecognised = parsedAgent.unrecognised === null ? {} : { agent_unrecognised: parsedAgent.unrecognised };
  // #576 remainder: the session too, so a metrics line joins to recent_injections / session_context by session.
  const session = typeof hookData?.session_id === 'string' && hookData.session_id ? { session_id: hookData.session_id } : {};
  return { ...answered, _metricFields: { ...fields, agent: parsedAgent.attribution, ...session, ...unrecognised } };
}
