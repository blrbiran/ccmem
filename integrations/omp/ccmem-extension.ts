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
 * this extension forwards the OMP events below to ccmem's existing hook entry,
 * `scripts/hook.mjs <mode> --agent omp`, with the Claude-shaped stdin JSON the
 * handlers already read:
 *
 *   session_start,     -> session-start: the stable rules, as a hidden next-turn
 *   session_switch        message (OMP emits session_start only at startup; /new,
 *                         /resume and fork emit session_switch with the new
 *                         session in ctx). ccmem knows which conversations hold
 *                         them already and then says nothing
 *   session_compact,   -> session-start with source compact / clear: the history
 *   session_clear         that held them is gone, so they are sent again, at once:
 *                         a run can be compacted midway
 *   before_agent_start -> prompt-submit: returns the memories for this prompt (if
 *                         any) as a hidden ccmem message; OMP's system prompt is
 *                         never touched
 *   agent_start,       -> prompt-submit for a run another extension's message
 *   context               started (#579: a cafe order, sent with triggerTurn).
 *                         omp fires no before_agent_start for such a run; it
 *                         fires agent_start, then the awaited `context` event
 *                         before the model call, with the order last. The hook's
 *                         context goes in right after the order on every later
 *                         model call too, since a `context` result is not kept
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
// shared-events.ts); agent_start and context against the installed omp 19.4.1
// binary's embedded source and a real run. Only what this file uses is declared.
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

// omp 19.4.1: a custom message's content is a string or an array of text/image blocks.
interface OmpAgentMessage {
  role: string;
  customType?: string;
  content?: string | Array<{ type: string; text?: string }>;
  timestamp?: number;
}

interface OmpContextEvent {
  messages: OmpAgentMessage[];
}

interface CcmemAgentMessage extends CcmemMessage {
  role: 'custom';
  attribution: 'agent';
  timestamp: number;
}

interface OmpSessionStopEvent {
  session_id: string;
  session_file?: string;
  signal?: AbortSignal;
}

interface OmpExtensionApi {
  on(event: 'session_start' | 'session_switch' | 'session_compact' | 'session_clear', handler: (event: unknown, ctx: OmpContext) => Promise<undefined>): void;
  on(event: 'before_agent_start', handler: (event: OmpBeforeAgentStartEvent, ctx: OmpContext) => Promise<{ message: CcmemMessage } | undefined>): void;
  on(event: 'agent_start', handler: (event: unknown, ctx: OmpContext) => Promise<undefined>): void;
  on(event: 'context', handler: (event: OmpContextEvent, ctx: OmpContext) => Promise<{ messages: OmpAgentMessage[] } | undefined>): void;
  on(event: 'session_stop', handler: (event: OmpSessionStopEvent, ctx: OmpContext) => Promise<undefined>): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options?: { deliverAs: 'nextTurn' }
  ): void;
}

export type CcmemExtensionOptions = HookRunnerOptions;

// The text a run started by another extension's message starts from, or '' when there is none to retrieve for: a
// typed prompt (before_agent_start covered it) and ccmem's own message included.
function extensionPrompt(message: OmpAgentMessage | undefined): string {
  if (message?.role !== 'custom' || message.customType === 'ccmem') {
    return '';
  }
  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// `context` hands over copies, so a message is known again by its type and timestamp.
const messageKey = (message: OmpAgentMessage) => message.role === 'custom' ? `${message.customType}\u0000${message.timestamp}` : undefined;

export function createCcmemExtension(opts: CcmemExtensionOptions): (pi: OmpExtensionApi) => void {
  const skip = (ctx: OmpContext) => skipped('omp', ctx);

  return (pi: OmpExtensionApi) => {
    const sendStart = (source?: 'compact' | 'clear') => async (_event: unknown, ctx: OmpContext): Promise<undefined> => {
      try {
        if (!skip(ctx)) {
          const stdout = await runHook(opts, 'omp', 'session-start', { ...sessionInput(ctx), ...(source ? { source } : {}) });
          // #593: a pending migration turns memory off; say so instead of starting silently empty.
          notifySystemMessage(stdout, ctx);
          const content = additionalContextOf(stdout);
          if (content !== '') {
            pi.sendMessage({ customType: 'ccmem', content, display: false }, source ? undefined : { deliverAs: 'nextTurn' });
          }
        }
      } catch {
        // Never let ccmem break the session.
      }
      return undefined;
    };
    pi.on('session_start', sendStart());
    pi.on('session_switch', sendStart());
    pi.on('session_compact', sendStart('compact'));
    pi.on('session_clear', sendStart('clear'));

    // A run's starting message gets prompt-submit once: from before_agent_start for a typed prompt, otherwise from
    // the first `context` call after agent_start. omp fires before_agent_start before that run's agent_start.
    let promptRun = false;
    let runStart = false;
    const contexts = new Map<string, CcmemAgentMessage>();

    pi.on('before_agent_start', async (event, ctx) => {
      promptRun = true;
      try {
        if (!skip(ctx)) {
          return promptMessage(await runHook(opts, 'omp', 'prompt-submit', { ...sessionInput(ctx), prompt: event.prompt }));
        }
      } catch {
        // Never let ccmem break the turn.
      }
      return undefined;
    });

    pi.on('agent_start', async () => {
      runStart = !promptRun;
      promptRun = false;
      return undefined;
    });

    pi.on('context', async (event, ctx) => {
      try {
        const start = runStart ? event.messages[event.messages.length - 1] : undefined;
        runStart = false;
        const prompt = extensionPrompt(start);
        if (start && prompt.trim() !== '' && !skip(ctx)) {
          const content = additionalContextOf(await runHook(opts, 'omp', 'prompt-submit', { ...sessionInput(ctx), prompt }));
          if (content !== '') {
            contexts.set(messageKey(start)!, { role: 'custom', customType: 'ccmem', content, display: false, attribution: 'agent', timestamp: Date.now() });
          }
        }
        if (contexts.size > 0) {
          return {
            messages: event.messages.flatMap((message) => {
              const context = contexts.get(messageKey(message) ?? '');
              return context ? [message, context] : [message];
            })
          };
        }
      } catch {
        // Never let ccmem break the model call.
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
