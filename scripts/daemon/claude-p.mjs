import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import { openDb } from '../lib/db.mjs';
import { loadConfig } from '../lib/config.mjs';
import { getDataRoot } from '../lib/paths.mjs';
import { recordDaemonCost } from '../lib/metrics.mjs';
import {
  clearBackendFailures,
  clearExhaustion,
  exhaustedError,
  exhaustedRetryDelay,
  exhaustedUntil,
  hasFailureStreak,
  recordBackendFailure,
  recordExhaustion,
  resolveActiveBackendWithProbe
} from './backend-state.mjs';
import { claudeBackend, parseRetryAfterMs, resolveCommand } from './backends/claude.mjs';
import { codexBackend } from './backends/codex.mjs';
import { failureExcerpt } from './failure-excerpt.mjs';
import { ompBackend } from './backends/omp.mjs';

const BLACKLIST_TTL_MS = 30 * 60 * 1000;

// Spec 2026-12-25-background-call-budget: a call's budget is counted in slices, so that a sleep or a stall takes one
// slice of it at most. A last slice this late may have an answer waiting behind it.
const BUDGET_SLICE_MS = 1000;
const LATE_SLICE_MS = 100;
const INTERRUPTED_RETRY_MS = 60_000;

const BACKENDS = {
  claude: claudeBackend,
  codex: codexBackend,
  omp: ompBackend
};

let tail = Promise.resolve();

export { resolveCommand };

// The active backend (backend-state.mjs: the preferred one, or one the human
// approved while it is exhausted). An active codex/omp that is itself
// exhausted is not run: the call fails at once with a retryAfter that keeps
// the task queued until the reset. Claude is still run: its 429 hands back its
// own retry-after, which its retries have always followed (and which the
// rate-limit tests pin), so failing it early would only replace a known wait
// with a guessed one.
function resolveBackend(cfg) {
  const db = openDb();
  try {
    const now = Date.now();
    const { id, probe } = resolveActiveBackendWithProbe(db, cfg, now);
    const backend = BACKENDS[id];
    if (!backend) {
      throw new Error(`llm.backend '${id}' is not one of ${Object.keys(BACKENDS).join(', ')}`);
    }
    const until = exhaustedUntil(db, id, now);
    if (until != null && id !== 'claude') {
      throw exhaustedError(id, until, now);
    }
    return { backend, recordedExhausted: until != null, recordedFailures: hasFailureStreak(db, id), probe };
  } finally {
    db.close();
  }
}

// Backend-state writes must not replace the call's own outcome (its error is
// what keeps the task queued): a failure is reported and yields null.
function withDb(work) {
  let db;
  try {
    db = openDb();
    return work(db);
  } catch (error) {
    process.stderr.write(`ccmem: could not update llm backend state (${error?.message ?? error})\n`);
    return null;
  } finally {
    db?.close();
  }
}

function configuredString(map, id) {
  const value = map?.[id];
  return typeof value === 'string' && value ? value : null;
}

// A fresh, private directory per call, used as an isolated backend's cwd: no
// repo, so no AGENTS.md / rules get loaded into a summarization, and a place
// for per-call files (Codex's last.txt and schema.json).
function makeWorkDir(backendId) {
  const root = path.join(getDataRoot(), 'tmp');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(path.join(root, `llm-${backendId}-`));
}

function removeWorkDir(workDir) {
  if (!workDir) {
    return;
  }
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(`ccmem: could not remove ${workDir} (${error?.code ?? error?.message})\n`);
  }
}

function readOutputFile(file) {
  if (!file) {
    return null;
  }
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// An exhausted backend's task waits until its recorded reset, and at least a
// minute, the same way a Claude 429 waits out its retry-after.
function retryAfterFromReset(resetAt) {
  const wait = resetAt == null ? 0 : resetAt - Date.now();
  return wait > 60000 ? wait : 60000;
}

function resolveTimeoutMs(opts) {
  const cfg = loadConfig();
  const raw = opts.timeoutMs
    ?? cfg.llm?.claude_p_timeout_per_task?.[opts.taskType]
    ?? process.env.CCMEM_CLAUDE_P_TIMEOUT_MS
    ?? 60000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 60000;
}


function registerBlacklistedSession(sessionId) {
  if (!sessionId) {
    return;
  }

  const now = Date.now();
  const db = openDb();

  try {
    db.prepare(
      `INSERT INTO ccmem_blacklisted_sessions (session_id, reason, created_at, expires_at)
       VALUES (?, 'cron_llm_child', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         reason = excluded.reason,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`
    ).run(sessionId, now, now + BLACKLIST_TTL_MS);
  } finally {
    db.close();
  }
}

function runClaudeP(prompt, opts, queuedAt) {
  const cfg = loadConfig();
  const { backend, recordedExhausted, recordedFailures, probe } = resolveBackend(cfg);
  const workDir = backend.isolatedCwd ? makeWorkDir(backend.id) : null;
  let invocation;
  try {
    invocation = backend.buildInvocation(prompt, {
      jsonSchema: opts.jsonSchema,
      taskType: opts.taskType,
      model: configuredString(cfg.llm?.models, backend.id),
      // Claude resolves its own command (caller, then CCMEM_CLAUDE_P_COMMAND,
      // then llm.commands.claude); the others have no env override.
      command: backend.id === 'claude' ? opts.command : (opts.command ?? configuredString(cfg.llm?.commands, backend.id)),
      args: opts.args,
      workDir
    });
  } catch (error) {
    removeWorkDir(workDir);
    throw error;
  }
  const { command, args, outputFormat } = invocation;
  const timeoutMs = resolveTimeoutMs(opts);
  const tStart = Date.now();
  // The clock libuv schedules timers on, on both macOS and Linux. On macOS it
  // goes on while the machine sleeps, on Linux it stops.
  const tStartMono = performance.now();
  const childEnv = {
    ...process.env,
    ...opts.env,
    ...invocation.env,
    CCMEM_INTERNAL: '1'
  };

  // Only a claude child is a Claude Code session whose own hooks could report
  // back to ccmem; blacklisting its id is that backend's second guard.
  if (backend.id === 'claude') {
    const childSessionId = opts.env?.CLAUDE_CODE_SESSION_ID ?? randomUUID();
    childEnv.CLAUDE_CODE_SESSION_ID = childSessionId;
    registerBlacklistedSession(childSessionId);
  } else {
    // An id inherited from whatever Claude session launched this process
    // (a CLI run, a test) is not this child's and must not travel with it.
    delete childEnv.CLAUDE_CODE_SESSION_ID;
  }

  return new Promise((resolve, reject) => {
    const [spawnCommand, spawnArgs] = demotedSpawn(command, args, { env: childEnv });
    const child = spawn(spawnCommand, spawnArgs, {
      ...(workDir ? { cwd: workDir } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let budgetTimer;
    let interrupted = false;

    const finish = (fn, value, outcome) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(budgetTimer);
      removeWorkDir(workDir);

      // Telemetry must never change control flow: recordDaemonCost swallows its
      // own failures, and this call sits before fn() only so a throw here could
      // not skip settling.
      recordDaemonCost({
        backend: backend.id,
        task_type: opts.taskType ?? null,
        output_format: outputFormat,
        queue_wait_ms: tStart - queuedAt,
        wall_clock_ms: Date.now() - tStart,
        // Time that passed on the timers' clock. More than a second or two above
        // timeout_ms means that the daemon could not run for the difference: the
        // machine slept (macOS), or something held the event loop. Such a call
        // may have answered all the same; timed_out says whether it did.
        monotonic_ms: Math.round(performance.now() - tStartMono),
        // The budget the call was given, without which neither number above can
        // be read.
        timeout_ms: timeoutMs,
        // A killed call keeps no usage -- that lives in a result envelope it
        // never finished printing -- but it was still billed for what it
        // generated. This is the only surviving measure of that.
        stdout_chars: stdout.length,
        exit_code: outcome.exitCode,
        timed_out: outcome.timedOut,
        ...backend.extractUsage({ stdout, outputFormat })
      });

      fn(value);
    };

    const timeOut = () => {
      child.kill('SIGTERM');
      const error = new Error(`${backend.label} timeout after ${timeoutMs}ms`);
      // loop.mjs retries on this flag, whichever backend timed out.
      error.timedOut = true;
      error.callFailed = true;
      finish(reject, error, { exitCode: null, timedOut: true });
    };
    // Each slice takes its own length off the budget, however late it runs: the child could not work either while the
    // machine slept. Timers run before what has arrived is read, so after a late last slice the pipes and the child's
    // exit get one more to be heard in.
    const spendBudget = (left, extra = false) => {
      const slice = extra ? BUDGET_SLICE_MS : Math.min(BUDGET_SLICE_MS, left);
      const due = performance.now() + slice;
      budgetTimer = setTimeout(() => {
        const late = performance.now() - due;
        if (late > BUDGET_SLICE_MS) interrupted = true;
        if (left > slice) spendBudget(left - slice);
        else if (!extra && late > LATE_SLICE_MS) spendBudget(0, true);
        else timeOut();
      }, slice);
    };
    spendBudget(timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.on('error', (error) => {
      // Tester #445: a command that cannot be spawned is a backend that cannot start.
      if (!settled) withDb((db) => recordBackendFailure(db, backend.id, { error: error?.message ?? error, config: cfg }));
      // Spec 2026-12-02-unhealthy-backend-failover §2.1: the backend never ran, so the task is not at fault -- loop.mjs
      // keeps it queued (exponential delay, no attempt cap) instead of failing it. A reinstall of the claude CLI cost
      // five sessions their extraction this way (EACCES/ENOENT, 2026-12-02).
      if (error && typeof error === 'object') error.backendUnavailable = { backend: backend.id };
      finish(reject, error, { exitCode: null, timedOut: false });
    });
    child.on('close', (code) => {
      if (code === 0) {
        // Read before finish(): finish removes the work dir the file lives in.
        let result;
        try {
          result = backend.readResult({ stdout, outputFileText: readOutputFile(invocation.outputFile) });
        } catch (error) {
          finish(reject, error, { exitCode: 0, timedOut: false });
          return;
        }
        if (recordedExhausted) {
          // It answered, so it is not exhausted after all: drop the record,
          // and with it the question put to the human.
          withDb((db) => clearExhaustion(db, backend.id));
        }
        if (recordedFailures) withDb((db) => clearBackendFailures(db, backend.id, { config: cfg }));
        finish(resolve, result, { exitCode: 0, timedOut: false });
        return;
      }

      // Tester #448: codex --json reports failures on stdout (stderr is 0 bytes), so the
      // excerpt reads stdout when stderr is empty -- and the structured message, not the
      // raw JSON line. Shared with the exhaustion record below so both name one cause.
      const excerpt = failureExcerpt({ stderr, stdout });
      const error = new Error(`${backend.label} exit ${code}: ${excerpt}`);
      // The call gave no answer at all: by itself that says nothing about the prompt (summarize-pending.mjs reads this).
      error.callFailed = true;
      const exhaustion = backend.classifyExhaustion({ stderr, stdout, exitCode: code });
      if (exhaustion.exhausted) {
        error.exhaustion = { backend: backend.id, resetAt: exhaustion.resetAt };
      }
      // Claude keeps its retry-after parsing for an ordinary (short) 429. An
      // exhaustion (any backend) is recorded -- with the reset the tool reported, or
      // backend-state's default -- and its task waits per exhaustedRetryDelay:
      // at least a minute unless an approved switch can take the retry.
      let retryAfter = backend.id === 'claude' ? parseRetryAfterMs(stderr) : null;
      if (exhaustion.exhausted) {
        const delay = withDb((db) => {
          const { exhaustedUntil: until } = recordExhaustion(db, backend.id, { resetAt: exhaustion.resetAt, error: excerpt, config: cfg });
          return exhaustedRetryDelay(db, until, retryAfter, undefined, cfg);
        });
        // delay is null when the state DB could not be written: the task must
        // still wait and stay queued, so it gets the reset-based wait instead.
        retryAfter = delay ?? Math.max(60000, retryAfter ?? retryAfterFromReset(exhaustion.resetAt));
      } else {
        // A connection that died while the machine slept says nothing about the backend: the call is made again.
        if (interrupted && retryAfter == null) retryAfter = INTERRUPTED_RETRY_MS;
        // Tester #445: not a quota limit -- a backend that exits non-zero is counted toward unhealthy, unless the
        // call was already settled ('error' after a failed spawn recorded it; a timeout is load, not the backend).
        // Spec 2026-12-02-unhealthy-backend-failover Revision 2: a rate limit that names its own retry-after is quota-like
        // and transient -- the task already waits it out -- so it is not a "non-quota" failure and moves nothing.
        if (!settled && retryAfter == null) withDb((db) => recordBackendFailure(db, backend.id, { error: excerpt, config: cfg }));
        // Revision 1 item 5: the probe of a down backend failing is the backend's fault, not the task's -- it waits and
        // runs on the fallback next instead of spending one of its attempts.
        if (probe) error.backendUnavailable = { backend: backend.id, probe: true };
        // Exit 126/127 is "cannot execute" / "not found": the backend is not runnable, as with a failed spawn. Observed
        // 2026-12-18 while the claude CLI updated itself ("claude native binary not installed", exit 126): the task
        // waits for the install to finish instead of spending one of its attempts.
        else if (code === 126 || code === 127) error.backendUnavailable = { backend: backend.id };
      }
      if (retryAfter != null) {
        error.retryAfter = retryAfter;
      }
      finish(reject, error, { exitCode: code, timedOut: false });
    });

    // A child that exits before the prompt is fully written takes the read end
    // of this pipe with it, and the in-flight write fails EPIPE. A stream that
    // emits 'error' with no listener throws, and nothing under scripts/ installs
    // a process.on('uncaughtException') -- so that throw would kill the daemon
    // in the middle of whatever task it was running. The production tasks table
    // carries six rows reading "daemon exited while this task was running".
    //
    // EPIPE is dropped rather than reported because it is the symptom, not the
    // cause: the child's own 'error'/'close' handler above settles this call
    // with the real exit reason. Any other stdin failure is genuinely unknown
    // and still has to settle the call rather than escape as a crash.
    child.stdin.on('error', (error) => {
      if (error?.code === 'EPIPE') {
        return;
      }
      finish(reject, error, { exitCode: null, timedOut: false });
    });

    child.stdin.end(invocation.stdin);
  });
}

const TASKPOLICY = '/usr/sbin/taskpolicy';

/**
 * Concurrency spec §4.7, slice (p): the daemon runs at launchd ProcessType Interactive so the hook socket answers
 * inside its window, but an LLM child (summaries and the other background callers) is background work and must not
 * compete with the person's foreground at that class. On macOS it runs under `taskpolicy -c utility`, the clamp the
 * whole daemon had before (PRI 20). Elsewhere, or without taskpolicy, the child is spawned as is.
 */
export function demotedSpawn(command, args, { env = process.env, platform = process.platform, taskpolicy = existsSync(TASKPOLICY) ? TASKPOLICY : null } = {}) {
  if (platform !== 'darwin' || !taskpolicy) return [command, args];
  // A command that cannot be run must still fail the spawn itself (ENOENT/EACCES): that is how a backend is recognised
  // as unavailable (#445, failover spec §2.1). Behind taskpolicy it would be a child exiting 1 instead, so such a
  // command is spawned unwrapped and fails exactly as before.
  const executable = resolveExecutable(command, env.PATH ?? '');
  return executable ? [taskpolicy, ['-c', 'utility', executable, ...args]] : [command, args];
}

function resolveExecutable(command, searchPath) {
  const candidates = command.includes('/') ? [command] : searchPath.split(':').filter(Boolean).map((dir) => path.join(dir, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

export function callClaudeP(prompt, opts = {}) {
  if (typeof opts.mockOutput === 'string') {
    return Promise.resolve(opts.mockOutput);
  }

  const queuedAt = Date.now();
  const run = () => runClaudeP(prompt, opts, queuedAt);
  const pending = tail.then(run, run);
  tail = pending.catch(() => {});
  return pending;
}
