/**
 * Which agent called a hook (#577). Two answers leave `--agent`, because they are different facts:
 *
 * - behaviour drives the output shape, the compaction wording and the transcript format. It always has an answer:
 *   an unrecognised id gets Claude Code's, so a typo can never break the session the hook runs in.
 * - attribution is what the database and the metrics line record. It never guesses: an unrecognised id is NULL.
 *
 * Only `storableAgent(attribution)` may reach the three CHECKed columns (memories.origin_agent,
 * recent_injections.agent, memory_feedback.agent; migrations 017, 023, 024). Migration 024 widened those CHECKs to
 * admit 'pi' (spec 2026-12-01-pi-omp-coverage-design.md, phase 2). The set is a constant, not a schema probe: this
 * code ships with 024, and openDb refuses every write to a store older than the newest migration on disk, so no
 * process running this code writes to a v23 store.
 */
export const KNOWN_AGENTS = ['claude-code', 'codex', 'omp', 'pi'];
export const STORABLE_AGENTS = ['claude-code', 'codex', 'omp', 'pi'];

const UNRECOGNISED_MAX_CHARS = 64;

export function storableAgent(agent) {
  return STORABLE_AGENTS.includes(agent) ? agent : null;
}

export function parseAgentArg(argv) {
  const idx = argv.indexOf('--agent');
  if (idx === -1) {
    return { behaviour: 'claude-code', attribution: 'claude-code', unrecognised: null };
  }
  const value = argv[idx + 1];
  if (KNOWN_AGENTS.includes(value)) {
    return { behaviour: value, attribution: value, unrecognised: null };
  }
  return { behaviour: 'claude-code', attribution: null, unrecognised: String(value ?? '').slice(0, UNRECOGNISED_MAX_CHARS) };
}

/**
 * The attribution hook.mjs recorded, kept as given when it is NULL. A caller that set none (a handler called directly,
 * as tests do) falls back to the behaviour value, as before #577.
 */
export function attributionOf(hookData) {
  if (Object.hasOwn(hookData, 'ccmem_attribution')) {
    return hookData.ccmem_attribution;
  }
  return hookData.ccmem_agent ?? 'claude-code';
}
