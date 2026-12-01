const T_ENTRY = process.hrtime.bigint();
const mode = process.argv[2];

const KNOWN_AGENTS = ['claude-code', 'codex', 'omp'];

// `--agent <id>` names the calling agent; absent means claude-code. An unknown
// id must never break the session the hook runs inside, so it degrades to
// claude-code with a stderr warning.
function parseAgentArg(argv) {
  const idx = argv.indexOf('--agent');
  if (idx === -1) {
    return 'claude-code';
  }
  const value = argv[idx + 1];
  if (KNOWN_AGENTS.includes(value)) {
    return value;
  }
  process.stderr.write(`ccmem: unknown --agent '${value ?? ''}', treating as claude-code\n`);
  return 'claude-code';
}

const agent = parseAgentArg(process.argv.slice(3));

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

async function isBlacklistedSession(sessionId) {
  if (!sessionId) {
    return false;
  }

  const { openDb } = await import('./lib/db.mjs');
  const db = openDb();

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
function withAgentMetric(result, agent) {
  const answered = result && typeof result === 'object' ? result : {};
  const fields = answered._metricFields && typeof answered._metricFields === 'object' ? answered._metricFields : {};
  return { ...answered, _metricFields: { ...fields, agent: agent ?? 'claude-code' } };
}

async function runHook() {
  if (process.env.CCMEM_INTERNAL === '1' || await isBlacklistedSession(hookData.session_id)) {
    await writeHookOutput(mode, '');
    process.exit(0);
  }

  if (mode === 'session-start') {
    const { withHookSafety, HOOK_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { handleSessionStart } = await import('./handlers/session-start.mjs');
    await withHookSafety('session_start', HOOK_BUDGET_MS.session_start, async () => withAgentMetric(await handleSessionStart(hookData), hookData.ccmem_agent), T_ENTRY, { agent });
  }

  if (mode === 'prompt-submit') {
    const { withHookSafety, PROMPT_SUBMIT_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { handlePromptSubmit } = await import('./handlers/prompt-submit.mjs');
    await withHookSafety('prompt_submit', PROMPT_SUBMIT_BUDGET_MS, async () => withAgentMetric(await handlePromptSubmit(hookData), hookData.ccmem_agent), T_ENTRY);
  }

  if (mode === 'stop') {
    const { withHookSafety, HOOK_BUDGET_MS } = await import('./lib/hook-safety.mjs');
    const { openDb } = await import('./lib/db.mjs');
    const { handleStop } = await import('./handlers/stop.mjs');
    const db = openDb();
    await withHookSafety('stop', HOOK_BUDGET_MS.stop, async () => {
      try {
        return withAgentMetric(await handleStop(db, hookData), hookData.ccmem_agent);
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
  // #593: the person sees why memory is off (Claude Code SessionStart only; other agents keep their shape).
  const { migrationNotice } = await import('./lib/hook-safety.mjs');
  const notice = migrationNotice(mode === 'session-start' ? 'session_start' : mode, agent, error);
  if (notice !== null) {
    const payload = JSON.stringify({ systemMessage: notice, ...buildHookOutput(mode, '') });
    await new Promise((resolve) => process.stdout.write(payload, resolve));
  } else {
    await writeHookOutput(mode, '');
  }
}
