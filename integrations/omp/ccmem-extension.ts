import {
  additionalContextOf,
  notifySystemMessage,
  promptMessage,
  runHook,
  sessionInput,
  skipped,
  type CcmemMessage,
  type HookRunnerOptions,
  type NotifyContext
} from '../shared/hook-runner.ts';

/**
 * ccmem for oh-my-pi (OMP). OMP does not run Claude-style command hooks, so
 * this extension forwards three OMP events to ccmem's existing hook entry,
 * `scripts/hook.mjs <mode> --agent omp`, with the Claude-shaped stdin JSON the
 * handlers already read:
 *
 *   session_start,     -> session-start: the short read instruction is sent once
 *   session_switch        per session as a hidden next-turn message (OMP emits
 *                         session_start only at startup; /new, /resume and fork
 *                         emit session_switch with the new session in ctx)
 *   before_agent_start -> prompt-submit: rewrites the context file, and returns
 *                         the hook's additionalContext (if any) as a hidden
 *                         ccmem message. That context is non-empty only with
 *                         injection.inline_bounded on or file_based off; OMP's
 *                         system prompt is never touched
 *   session_stop       -> stop: hands the session file to ccmem's learner
 *
 * Every handler resolves, never rejects: the shared runner
 * (integrations/shared/hook-runner.ts) kills a hook that hangs after
 * `timeoutMs` and treats a failed one as having said nothing, so ccmem can
 * neither crash an OMP session nor hold a turn longer than that.
 *
 * Kept to erasable TypeScript (types and interfaces only) so Node's native type
 * stripping can import it in tests; OMP loads it with Bun.
 */

// Structural slices of OMP's extension API, checked against the installed
// @oh-my-pi/pi-coding-agent 18.10.1 (src/extensibility/extensions/types.ts,
// shared-events.ts). Only what this file uses is declared.
interface OmpContext extends NotifyContext {
  cwd: string;
  mode?: string;
  agent?: { kind?: string };
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
  };
}

interface OmpBeforeAgentStartEvent {
  prompt: string;
}

interface OmpSessionStopEvent {
  session_id: string;
  session_file?: string;
  signal?: AbortSignal;
}

interface OmpExtensionApi {
  on(event: 'session_start' | 'session_switch', handler: (event: unknown, ctx: OmpContext) => Promise<undefined>): void;
  on(event: 'before_agent_start', handler: (event: OmpBeforeAgentStartEvent, ctx: OmpContext) => Promise<{ message: CcmemMessage } | undefined>): void;
  on(event: 'session_stop', handler: (event: OmpSessionStopEvent, ctx: OmpContext) => Promise<undefined>): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options: { deliverAs: 'nextTurn' }
  ): void;
}

export type CcmemExtensionOptions = HookRunnerOptions;

export function createCcmemExtension(opts: CcmemExtensionOptions): (pi: OmpExtensionApi) => void {
  const skip = (ctx: OmpContext) => skipped('omp', ctx);

  return (pi: OmpExtensionApi) => {
    const instructedSessions = new Set<string>();

    const instructOnce = async (_event: unknown, ctx: OmpContext): Promise<undefined> => {
      try {
        if (skip(ctx)) {
          return undefined;
        }
        const input = sessionInput(ctx);
        if (instructedSessions.has(input.session_id)) {
          return undefined;
        }
        const stdout = await runHook(opts, 'omp', 'session-start', input);
        // #593: a pending migration turns memory off; say so instead of starting silently empty.
        notifySystemMessage(stdout, ctx);
        const instruction = additionalContextOf(stdout);
        if (instruction === '' || instructedSessions.has(input.session_id)) {
          return undefined;
        }
        instructedSessions.add(input.session_id);
        pi.sendMessage({ customType: 'ccmem', content: instruction, display: false }, { deliverAs: 'nextTurn' });
      } catch {
        // Never let ccmem break the session.
      }
      return undefined;
    };
    pi.on('session_start', instructOnce);
    pi.on('session_switch', instructOnce);

    pi.on('before_agent_start', async (event, ctx) => {
      try {
        if (!skip(ctx)) {
          return promptMessage(await runHook(opts, 'omp', 'prompt-submit', { ...sessionInput(ctx), prompt: event.prompt }));
        }
      } catch {
        // Never let ccmem break the turn.
      }
      return undefined;
    });

    pi.on('session_stop', async (event, ctx) => {
      try {
        if (!skip(ctx)) {
          await runHook(opts, 'omp', 'stop', { session_id: event.session_id, cwd: ctx.cwd, transcript_path: event.session_file }, event.signal);
        }
      } catch {
        // Never let ccmem block the turn from settling.
      }
      return undefined;
    });
  };
}
