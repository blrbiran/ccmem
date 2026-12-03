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
 * ccmem for pi (#577). pi runs no command hooks, so this extension forwards three pi events to ccmem's hook entry,
 * `scripts/hook.mjs <mode> --agent pi`, through the runner it shares with the omp adapter:
 *
 *   session_start      -> session-start: the short read instruction, sent once per session as a hidden next-turn
 *                         message. pi re-fires session_start on /reload for the same session and rebuilds this
 *                         extension, and a nextTurn message is only queued, so neither memory nor the session's
 *                         messages can say "already sent". A non-context marker entry (appendEntry, customType
 *                         'ccmem-instruction') on the active branch does.
 *   before_agent_start -> prompt-submit, for every run that starts from text: a typed prompt (messageType 'user')
 *                         or another extension's custom message with triggerTurn (messageType 'custom', e.g. a
 *                         cafe order). Returns the hook's additionalContext, if any, as a hidden ccmem message.
 *                         #579: custom-started runs used to run nothing, and on this machine every pi session was
 *                         a cafe barista whose turns all start that way -- so pi never ran prompt-submit at all.
 *   agent_settled      -> stop: hands the session file to ccmem's learner once the run has fully settled
 *
 * print and json runs, and ccmem's own children (CCMEM_INTERNAL=1), run nothing. Every handler resolves, never
 * rejects; pi applies no handler timeout, so the shared runner's kill at `timeoutMs` is the only bound.
 *
 * Kept to erasable TypeScript so Node's native type stripping can import it in tests; pi loads it with jiti.
 */

// Structural slices of pi's extension API, checked against pi 1.6.0 and 1.7.0 (dist/core/extensions/types.d.ts,
// dist/core/session-manager.d.ts). Only what this file uses is declared.
interface PiBranchEntry {
  type: string;
  customType?: string;
}

interface PiContext extends NotifyContext {
  cwd: string;
  mode?: string;
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
    getBranch(): PiBranchEntry[];
  };
}

// pi 1.7.0: a custom message's content is a string or an array of text/image blocks.
type PiCustomContent = string | Array<{ type: string; text?: string }>;

type PiBeforeAgentStartEvent =
  | { messageType: 'user'; prompt: string }
  | { messageType: 'custom'; message?: { customType?: string; content?: PiCustomContent } };

interface PiExtensionApi {
  on(event: 'session_start', handler: (event: unknown, ctx: PiContext) => Promise<undefined>): void;
  on(event: 'before_agent_start', handler: (event: PiBeforeAgentStartEvent, ctx: PiContext) => Promise<{ message: CcmemMessage } | undefined>): void;
  on(event: 'agent_settled', handler: (event: unknown, ctx: PiContext) => Promise<undefined>): void;
  sendMessage(message: CcmemMessage, options: { deliverAs: 'nextTurn' }): void;
  appendEntry(customType: string, data?: unknown): void;
}

export type CcmemPiExtensionOptions = HookRunnerOptions;

const INSTRUCTION_MARKER = 'ccmem-instruction';

// The text a run starts from, or '' when there is none to retrieve for. ccmem's own messages never start a run
// (they are nextTurn), but are excluded anyway so a future triggerTurn of ours cannot feed itself.
export function runPrompt(event: PiBeforeAgentStartEvent): string {
  if (event.messageType === 'user') {
    return typeof event.prompt === 'string' ? event.prompt : '';
  }
  const message = event.messageType === 'custom' ? event.message : undefined;
  if (!message || message.customType === 'ccmem') {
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

export function createCcmemPiExtension(opts: CcmemPiExtensionOptions): (pi: PiExtensionApi) => void {
  const skip = (ctx: PiContext) => skipped('pi', ctx);
  const instructed = (ctx: PiContext) => ctx.sessionManager.getBranch()
    .some((entry) => entry.type === 'custom' && entry.customType === INSTRUCTION_MARKER);

  return (pi: PiExtensionApi) => {
    // Two session_start events racing within one runtime: the second must not start a second hook.
    const pending = new Set<string>();

    pi.on('session_start', async (_event, ctx) => {
      try {
        if (skip(ctx) || instructed(ctx)) {
          return undefined;
        }
        const input = sessionInput(ctx);
        if (pending.has(input.session_id)) {
          return undefined;
        }
        pending.add(input.session_id);
        try {
          const stdout = await runHook(opts, 'pi', 'session-start', input);
          // #593: a pending migration turns memory off; say so instead of starting silently empty.
          notifySystemMessage(stdout, ctx);
          const instruction = additionalContextOf(stdout);
          if (instruction !== '' && !instructed(ctx)) {
            pi.sendMessage({ customType: 'ccmem', content: instruction, display: false }, { deliverAs: 'nextTurn' });
            pi.appendEntry(INSTRUCTION_MARKER, { session_id: input.session_id });
          }
        } finally {
          pending.delete(input.session_id);
        }
      } catch {
        // Never let ccmem break the session.
      }
      return undefined;
    });

    pi.on('before_agent_start', async (event, ctx) => {
      try {
        const prompt = runPrompt(event);
        if (prompt.trim() !== '' && !skip(ctx)) {
          return promptMessage(await runHook(opts, 'pi', 'prompt-submit', { ...sessionInput(ctx), prompt }));
        }
      } catch {
        // Never let ccmem break the turn.
      }
      return undefined;
    });

    pi.on('agent_settled', async (_event, ctx) => {
      try {
        if (!skip(ctx)) {
          await runHook(opts, 'pi', 'stop', sessionInput(ctx));
        }
      } catch {
        // Never let ccmem hold the session.
      }
      return undefined;
    });
  };
}
