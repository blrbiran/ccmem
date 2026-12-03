const T_ENTRY = process.hrtime.bigint();
const mode = process.argv[2];

const { parseAgentArg } = await import('./lib/agents.mjs');

// `--agent <id>` names the calling agent; absent means claude-code. An unrecognised id must never break the session the
// hook runs inside, so it gets Claude Code's output -- but it is attributed to no one (#577).
const parsedAgent = parseAgentArg(process.argv.slice(3));
const agent = parsedAgent.behaviour;
if (parsedAgent.unrecognised !== null) {
  process.stderr.write(`ccmem: unrecognised --agent '${parsedAgent.unrecognised}'; using Claude Code's output, not attributed\n`);
}

function buildHookOutput(hookMode, additionalContext = '') {
  if (hookMode === 'stop' || hookMode === 'session-end') {
    return {};
  }

  return {
    hookSpecificOutput: {
      hookEventName: hookMode === 'session-start' ? 'SessionStart' : 'UserPromptSubmit',
      additionalContext
    }
  };
}

async function writeHookOutput(hookMode, additionalContext = '') {
  const payload = JSON.stringify(buildHookOutput(hookMode, additionalContext));
  await new Promise((resolve) => process.stdout.write(payload, resolve));
}

const hookData = JSON.parse(
  await new Promise((resolve) => {
    let raw = '';
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw || '{}'));
  })
);
hookData.ccmem_agent = agent;
hookData.ccmem_attribution = parsedAgent.attribution;

async function isBlacklistedSession(sessionId) {
  if (!sessionId) {
    return false;
  }

  const { openDb } = await import('./lib/db.mjs');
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
function withAgentMetric(result) {
  const answered = result && typeof result === 'object' ? result : {};
  const fields = answered._metricFields && typeof answered._metricFields === 'object' ? answered._metricFields : {};
  // #577: the attribution, NULL for an unrecognised id (which the line names instead, for diagnose to count).
  const unrecognised = parsedAgent.unrecognised === null ? {} : { agent_unrecognised: parsedAgent.unrecognised };
  // #576 remainder: the session too, so a metrics line joins to recent_injections / session_context by session.
  const session = typeof hookData?.session_id === 'string' && hookData.session_id ? { session_id: hookData.session_id } : {};
  return { ...answered, _metricFields: { ...fields, agent: parsedAgent.attribution, ...session, ...unrecognised } };
}

async function runHook() {
  if (process.env.CCMEM_INTERNAL === '1' || await isBlacklistedSession(hookData.session_id)) {
    await writeHookOutput(mode, '');
    process.exit(0);
  }

  if (mode === 'session-start') {
    const { withHookSafety, HOOK_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { handleSessionStart } = await import('./handlers/session-start.mjs');
    await withHookSafety('session_start', HOOK_BUDGET_MS.session_start, async () => withAgentMetric(await handleSessionStart(hookData)), T_ENTRY);
  }

  if (mode === 'prompt-submit') {
    const { withHookSafety, PROMPT_SUBMIT_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { handlePromptSubmit } = await import('./handlers/prompt-submit.mjs');
    await withHookSafety('prompt_submit', PROMPT_SUBMIT_BUDGET_MS, async () => withAgentMetric(await handlePromptSubmit(hookData)), T_ENTRY);
  }

  if (mode === 'stop') {
    const { withHookSafety, HOOK_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { openDb } = await import('./lib/db.mjs');
    const { handleStop } = await import('./handlers/stop.mjs');
    const db = openDb();
    await withHookSafety('stop', HOOK_BUDGET_MS.stop, async () => {
      try {
        return withAgentMetric(await handleStop(db, hookData));
      } finally {
        db.close();
      }
    }, T_ENTRY);
  }
}

try {
  await runHook();
} catch (error) {
  const { MigrationRequiredError } = await import('./lib/db.mjs');
  if (!(error instanceof MigrationRequiredError)) throw error;
  process.stderr.write(`ccmem: ${error.message}\n`);
  // #593: the person sees why memory is off (SessionStart, every agent; omp/pi surface it through ctx.ui.notify).
  const { migrationNotice } = await import('./lib/hook-safety.mjs');
  const notice = migrationNotice(mode === 'session-start' ? 'session_start' : mode, error);
  if (notice !== null) {
    const payload = JSON.stringify({ systemMessage: notice, ...buildHookOutput(mode, '') });
    await new Promise((resolve) => process.stdout.write(payload, resolve));
  } else {
    await writeHookOutput(mode, '');
  }
}
