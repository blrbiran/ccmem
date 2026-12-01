import { spawn } from 'node:child_process';

/**
 * The one place an agent extension runs ccmem's hook entry, `scripts/hook.mjs <mode> --agent <id>`, with the
 * Claude-shaped stdin JSON the handlers read. Shared by the omp and pi adapters (#577), which only map their agent's
 * events onto it.
 *
 * Every call resolves, never rejects: a hook that fails or hangs is killed (SIGKILL) after `timeoutMs` and treated as
 * having said nothing. pi puts no timeout on extension handlers, so this kill is the only bound there.
 *
 * Kept to erasable TypeScript (types and interfaces only) so Node's native type stripping can import it in tests; omp
 * loads it with Bun, pi with jiti.
 */

export type HookAgent = 'omp' | 'pi';
export type HookMode = 'session-start' | 'prompt-submit' | 'stop';

export interface HookInput {
  session_id: string;
  cwd: string;
  transcript_path?: string;
  prompt?: string;
}

export interface HookRunnerOptions {
  node: string;
  hookScript: string;
  timeoutMs?: number;
  spawnImpl?: typeof spawn;
}

export interface CcmemMessage {
  customType: 'ccmem';
  content: string;
  display: false;
}

// The slices of an agent's extension context the runner reads; omp and pi both provide them.
export interface SessionContext {
  cwd: string;
  mode?: string;
  agent?: { kind?: string };
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
  };
}

// The UI slice omp and pi both give an extension (`ctx.hasUI`, `ctx.ui.notify`); absent in print/RPC runs.
export interface NotifyContext {
  hasUI?: boolean;
  ui?: { notify?(message: string, type?: 'info' | 'warning' | 'error'): void };
}

const DEFAULT_TIMEOUT_MS = 5000;

// Modes in which a run is not a person's interactive session: omp's print runs (including ccmem's own `omp -p`
// summarizer); pi's print and json runs.
const SKIPPED_MODES: Record<HookAgent, string[]> = {
  omp: ['print'],
  pi: ['print', 'json']
};

// Resolves with the hook's stdout, or '' on any spawn error, non-zero exit, timeout or abort of `signal` (the hook is
// killed on the last two).
export function runHook(opts: HookRunnerOptions, agent: HookAgent, mode: HookMode, input: HookInput, signal?: AbortSignal): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const spawnImpl = opts.spawnImpl ?? spawn;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandon: (() => void) | undefined;
    const finish = (stdout: string) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (abandon) {
          signal?.removeEventListener('abort', abandon);
        }
        resolve(stdout);
      }
    };

    try {
      const child = spawnImpl(
        opts.node,
        ['--no-warnings', '--experimental-sqlite', opts.hookScript, mode, '--agent', agent],
        { stdio: ['pipe', 'pipe', 'ignore'] }
      );
      abandon = () => {
        child.kill('SIGKILL');
        finish('');
      };

      let stdout = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.on('error', () => finish(''));
      child.on('close', (code: number | null) => finish(code === 0 ? stdout : ''));
      // A hook that exits before reading stdin makes the write fail with EPIPE.
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(input));

      // Tester #458: not unref'd. An unref'd timer let the event loop empty with the hook still pending, and the handler
      // never returned; finish() clears it, so it holds the process for at most timeoutMs after a hook hangs.
      timer = setTimeout(abandon, timeoutMs);
      if (signal?.aborted) {
        abandon();
      } else {
        signal?.addEventListener('abort', abandon, { once: true });
      }
    } catch {
      finish('');
    }
  });
}

export function additionalContextOf(stdout: string): string {
  try {
    const context = JSON.parse(stdout)?.hookSpecificOutput?.additionalContext;
    return typeof context === 'string' ? context : '';
  } catch {
    return '';
  }
}

// #593: the line a hook wants the person to see (today only "memory is off, a migration is pending" at session start).
// Claude Code and Codex render the hook's top-level systemMessage themselves; omp and pi pass it to ctx.ui.notify.
export function systemMessageOf(stdout: string): string {
  try {
    const message = JSON.parse(stdout)?.systemMessage;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

// Shows `stdout`'s systemMessage, if any, as a warning; a run without a UI (or a UI that throws) shows nothing.
export function notifySystemMessage(stdout: string, ctx: NotifyContext): void {
  const message = systemMessageOf(stdout);
  if (message !== '' && ctx.hasUI !== false && typeof ctx.ui?.notify === 'function') {
    ctx.ui.notify(message, 'warning');
  }
}

// #579: what a before_agent_start handler returns. prompt-submit's additionalContext is empty with the file-based
// default; it carries the injection only with injection.inline_bounded on, or file_based off.
export function promptMessage(stdout: string): { message: CcmemMessage } | undefined {
  const content = additionalContextOf(stdout);
  return content === '' ? undefined : { message: { customType: 'ccmem', content, display: false } };
}

// Subagents share the parent's memory session; non-interactive runs and ccmem's internal children must not feed it.
export function skipped(agent: HookAgent, ctx: SessionContext): boolean {
  return ctx.agent?.kind === 'sub'
    || (ctx.mode !== undefined && SKIPPED_MODES[agent].includes(ctx.mode))
    || process.env.CCMEM_INTERNAL === '1';
}

export function sessionInput(ctx: SessionContext): HookInput {
  return {
    session_id: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    transcript_path: ctx.sessionManager.getSessionFile()
  };
}
