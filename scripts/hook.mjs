const T_ENTRY = process.hrtime.bigint();
const mode = process.argv[2];
const argv = process.argv.slice(3);

const { ignoreClosedPipes } = await import('./lib/closed-pipe.mjs');
ignoreClosedPipes();
const { agentWarning, hookOutcome } = await import('./lib/hook-run.mjs');

// `--agent <id>` names the calling agent; absent means claude-code. An unrecognised id must never break the session the
// hook runs inside, so it gets Claude Code's output -- but it is attributed to no one (#577).
const warning = agentWarning(argv);
if (warning !== null) process.stderr.write(warning);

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

async function writePayload(payload) {
  await new Promise((resolve) => process.stdout.write(JSON.stringify(payload), resolve));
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

const HOOK_NAMES = { 'session-start': 'session_start', 'prompt-submit': 'prompt_submit', stop: 'stop' };

/**
 * Spec 2026-12-09-warm-hook-service-design.md: ask the daemon's warm service first. It answers only what this process
 * would have answered (same code, same environment); `ran: false` means nothing ran there and this process runs the
 * hook itself, exactly as before.
 */
async function viaService() {
  if (!HOOK_NAMES[mode] || process.env.CCMEM_INTERNAL === '1') return { ran: false, reason: null };
  const { HARNESS_TIMEOUT_MS, PROTOCOL_VERSION, callHookService, socketPathFor } = await import('./lib/hook-service.mjs');
  const { loadConfig } = await import('./lib/config.mjs');
  const { getDataRoot } = await import('./lib/paths.mjs');
  let enabled;
  try {
    enabled = loadConfig().hook_service?.enabled === true;
  } catch {
    // A broken config is the inline path's to report, as before.
    return { ran: false, reason: null };
  }
  if (!enabled) return { ran: false, reason: null };
  const root = getDataRoot();
  const socketPath = socketPathFor(root);
  if (socketPath === null) return { ran: false, reason: 'socket-path-too-long' };
  const elapsed = Number(process.hrtime.bigint() - T_ENTRY) / 1e6;
  const started = process.hrtime.bigint();
  const timing = {};
  const deadlineMs = HARNESS_TIMEOUT_MS[mode] - 500 - elapsed;
  const answer = await callHookService({
    socketPath,
    deadlineMs,
    request: { v: PROTOCOL_VERSION, mode, argv, hookData, env: { ...process.env }, root, deadlineMs },
    timing
  });
  const msService = Number(process.hrtime.bigint() - started) / 1e6;
  // Concurrency spec §4.5: how long the verdict took and how loaded the machine was, on every hook that tried.
  const { loadavg } = await import('node:os');
  const tried = { service_wait_ms: timing.waitMs ?? msService, load1: loadavg()[0] };
  if (answer.status === 'ok') {
    for (const chunk of answer.stderr) process.stderr.write(chunk);
    if (Number.isFinite(answer.queueMs)) tried.service_queue_ms = answer.queueMs;
    return { ran: true, outcome: answer.outcome, msService, indexRowsRead: answer.indexRowsRead, tried };
  }
  if (answer.status === 'lost' || answer.status === 'timeout') {
    // The handler may have run: running it again here would handle the prompt twice. The empty answer is what a
    // budget expiry gives today.
    return {
      ran: true,
      msService,
      tried,
      outcome: { kind: 'result', hookName: HOOK_NAMES[mode], msBusiness: msService, result: { additionalContext: '', _error: `service_${answer.status}` } }
    };
  }
  return { ran: false, reason: `${answer.status}:${answer.reason}`, tried };
}

const service = await viaService();
const outcome = service.ran ? service.outcome : await hookOutcome(mode, argv, hookData);
const pathFields = service.ran
  ? { hook_path: 'service', service_ms: service.msService, ...(Number.isInteger(service.indexRowsRead) ? { service_index_rows_read: service.indexRowsRead } : {}), ...service.tried }
  : { hook_path: 'inline', ...(service.reason ? { service_refused: service.reason } : {}), ...(service.tried ?? {}) };

if (outcome.kind === 'silent') {
  await writePayload(buildHookOutput(mode, ''));
  process.exit(0);
} else if (outcome.kind === 'result') {
  const { emitHookResult } = await import('./lib/hook-safety.mjs');
  const fields = outcome.result?._metricFields && typeof outcome.result._metricFields === 'object' ? outcome.result._metricFields : {};
  await emitHookResult(outcome.hookName, { ...outcome.result, _metricFields: { ...fields, ...pathFields } }, outcome.msBusiness, T_ENTRY);
} else if (outcome.kind === 'migration') {
  process.stderr.write(`ccmem: ${outcome.message}\n`);
  // #593: the person sees why memory is off (SessionStart, every agent; omp/pi surface it through ctx.ui.notify).
  await writePayload(outcome.notice !== null ? { systemMessage: outcome.notice, ...buildHookOutput(mode, '') } : buildHookOutput(mode, ''));
} else if (outcome.kind === 'error') {
  // The service caught what would have been this process's uncaught exception: fail the same way.
  process.stderr.write(`${outcome.message}\n`);
  process.exit(1);
}
