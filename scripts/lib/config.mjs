import { existsSync, readFileSync } from 'node:fs';
import { getConfigPath } from './paths.mjs';

export function replacementRecallEnabled(config, mode) {
  const applicable = config.retrieval?.applicable;
  return mode === 'active' && applicable?.enabled === true && applicable.mode === 'replace';
}

/**
 * #701: the two inline channels, each on only with file-based injection. `inline_stable` (SessionStart inlines the
 * capped stable section once) and `inline_retrieved` (each prompt inlines its retrieved rows) are independent; a
 * switch left null follows the legacy `inline_bounded`, which turned both on, so existing configs are unchanged.
 */
export function inlineSwitches(config) {
  const injection = config.injection ?? {};
  const on = (value) => injection.file_based !== false && (typeof value === 'boolean' ? value : injection.inline_bounded === true);
  return { stable: on(injection.inline_stable), retrieved: on(injection.inline_retrieved) };
}

export const DEFAULT_CONFIG = {
  version: '0.14',
  inject: { max_per_prompt: 6 },
  save: { max_chars_per_memory: 500 },
  // #701: inline_stable / inline_retrieved switch the two inline channels independently; null follows inline_bounded.
  injection: { file_based: true, inline_bounded: false, inline_stable: null, inline_retrieved: null },
  eval: {
    disable_scope_isolation: false
  },
  embedding: {
    enabled: false,
    provider: 'transformers-local',
    model: 'Xenova/all-MiniLM-L6-v2',
    quantized: true,
    backfill_batch_size: 50,
    openai_api_key: null,
    jina_api_key: null,
    api_timeout_ms: 30000,
    openai_timeout_ms: 1200,
    backfill_timeout_ms: 30000,
    openai_base_url: null,
    openai_model: 'text-embedding-3-small',
    openai_dim: null,
    ollama_base_url: 'http://localhost:11434',
    ollama_model: null,
    ollama_dim: null,
    // Tester #436: read by ollama.mjs and transformers-local.mjs, but undeclared here, so
    // `admin diagnose --config` listed them as unknown keys and config.default.json drifted.
    ollama_timeout_ms: 30000,
    // Spec 2026-12-09-hook-service-concurrency-design.md §6: sent on every /api/embed. ollama's own default unloads the
    // model 5 minutes after the last request; the next prompt then waits ~1 s for the reload. Validated by
    // resolveOllamaKeepAlive -- an invalid value would make ollama answer 400 to every embed.
    ollama_keep_alive: '30m',
    remote_host: null,
    remote_path_template: null,
    latency_probe: {
      // Strictly `enabled === true` to run. Note this is the OPPOSITE of the
      // adjacent decision-data flag (metrics.mjs recordDecisionMetric treats
      // anything but an explicit `false` as on): recording must default to on,
      // sending real API requests must default to off. Read the design doc
      // before changing either.
      enabled: false,
      interval_ms: 300000,
      timeout_ms: 10000,
      file: 'embed-latency-probe.jsonl'
    }
  },
  dedup: {
    enabled: true,
    // #567: the candidates a new memory is compared against are the fts_candidate_limit most recently touched rows of its
    // scope, plus as many FTS hits on its own words, plus the cosine_candidate_limit nearest vectors of the scope.
    // `window_days` was deleted: it was read nowhere, and an age window is the opposite of what #567 needed -- a
    // duplicate of an old memory is still a duplicate.
    fts_candidate_limit: 20,
    cosine_candidate_limit: 20,
    jaccard_threshold: 0.3,
    trigram_size: 3,
    cosine_threshold: 0.85
  },
  // Write-time convergence (spec 2026-12-18-write-time-convergence-design.md §3.4). `off` is the pre-convergence
  // extraction, prompt included (only the Q4 instruction-file strip applies in every mode); `shadow` shows the model this session's own rows, records one converge_shadow audit
  // per item and turns a validated same_as into a memory_restated audit instead of a new row; every other write is
  // today's. S1 implements no `apply`: any other value runs shadow and the audit names the requested mode.
  converge: {
    mode: 'shadow',
    // §3.1: this session's still-injectable rows shown to the model, newest first, full text.
    session_candidates_max: 30,
    // C4a: a model-named target must be this close to the item by cosine (or trigram Jaccard >= 0.3).
    op_floor: 0.75
  },
  retrieval: {
    intent: { enabled: false },
    applicable: { enabled: false },
    like_fallback: {
      enabled: true,
      trigger_when_fts_below: 3,
      max_terms: 10
    },
    weights: {
      fts: 0.4,
      jaccard: 0.2,
      semantic: 0.4
    },
    // #453: calibrated 2026-11-24 on a 16.7k-vector bge-m3 store (24 off-topic vs 80 real prompts):
    // 0.60 kept 1/144 off-topic rows and emptied 1/80 real prompts.
    min_cosine_by_signature: {
      'ollama:bge-m3:1024': 0.6
    },
    // FTS OR switch (docs/superpowers/specs/2026-11-25-fts-or-relevance-gate-design.md). "and" is the pre-switch
    // query; "or" searches the prompt's discriminative words (stop words and words held by more than
    // max_df_ratio of the store dropped) and lets a row holding min_fts_terms of them (30% when there are more
    // than 6) pass the relevance gate below the cosine floor. Human ruling 2026-11-25: default stays "and".
    fts: {
      mode: 'and',
      max_df_ratio: 0.2,
      // #583: while mode is "and", prompt-submit also computes what "or" (with lexical_rescue off) would have selected
      // and writes ids, counts, cosines and timings -- never prompt text -- to metrics.jsonl. It never changes what is
      // injected; `admin diagnose --retrieval` summarizes it. Off by default since 2026-12-02 (Orca session b1bc857e,
      // human ruling): it cost every prompt p50 132 ms / p95 357 ms on the hook path, and "how much OR changes" cannot say
      // whether OR is better -- the offline labelled evaluation (scripts/analysis/retrieval-eval.mjs) decides that.
      shadow_or: false
    },
    gate: {
      min_fts_terms: 2,
      // #583: false keeps OR scoring with the cosine-only gate (no below-floor rescue).
      lexical_rescue: true
    }
  },
  feedback: {
    // `enabled` here gates EXISTENCE (false = no probe rows are produced at
    // all). Do not confuse it with metrics.decision_data.enabled, which gates
    // only DURABILITY — rows are still produced, they just fall back to the
    // rotated metrics.jsonl.
    l25_probe: {
      enabled: true,
      max_per_turn: 8,
      // Random never-injected-this-session memories scored against the same
      // reply, per turn-aligned turn — the noise floor v0.14 compares the main
      // distribution against. 0 disables the cohort without disabling the probe.
      control_sample_size: 3
    }
  },
  recent_injections: { retention_days: 14, max_per_session: 20 },
  summarize: {
    // Transcript cursor R4.3: characters of conversation text per extraction call (one chunk). 16,000 holds 97.8 % of
    // measured turns whole; the value can be lowered without a migration.
    transcript_excerpt_max: 16000,
    min_transcript_after_clean: 200,
    // Transcript cursor Rev6: the daemon queues the tail a lost last Stop left, once a session has had no hook and an
    // unwritten transcript for quiet_ms, looking back over sessions active within lookback_ms.
    stop_sweep: {
      quiet_ms: 3600000,
      lookback_ms: 259200000
    },
    transcript_cleaner: {
      enabled: true,
      extra_rules: []
    },
    content_refiner: {
      enabled: true
    },
    quality_gate: {
      enabled: true,
      min_chars: 15,
      rules_enabled: {
        too_short: true,
        commit_format: true,
        too_specific: true,
        version_snapshot: true,
        test_count: true,
        timestamp_dominant: true,
        path_list: true,
        env_failure: true,
        negative_assertion: true
      }
    }
  },
  adaptive_decay: {
    consolidated_fast_expire_days: 60,
    consolidated_max_depth_for_expire: 1,
    candidate_expire_archive_days: 30
  },
  // #568: a time-bound memory without an explicit date expires this many days after created_at; 0 switches the default
  // date off (and undates rows that carry it). The model's own day count is clamped to 1-365, a constant, not a key.
  expiry: {
    time_bound_default_days: 30
  },
  injection_observability: {
    never_injected_alert_ratio: 0.15,
    low_quality_threshold: 0.3
  },
  cross_project: {
    audit: {
      enabled: true,
      schedule_weekday: 0,
      schedule_hour: 4,
      schedule_minute: 47,
      cosine_threshold: 0.85,
      min_projects: 2,
      min_trust: 0.5,
      max_candidates_per_run: 5,
      dedup_window_days: 30,
      max_pairs: 500000
    },
    alert_retention_days: 60
  },
  llm: {
    // Which agent CLI runs the daemon's LLM tasks: 'claude', 'codex' or 'omp'.
    backend: 'claude',
    // Failover order once a backend reports its quota exhausted (switching
    // needs the human's approval).
    backend_order: ['claude', 'codex', 'omp'],
    // Spec 2026-12-02-unhealthy-backend-failover: a preferred backend failing 3+ calls in a row without a quota limit hands
    // work to the next usable one in backend_order (told in every session) until it answers again; false = report only.
    failover_on_unhealthy: true,
    // null = no --model flag: the CLI's own default (OMP: its default role).
    models: {
      claude: null,
      // Tester #459: was 'gpt-6-luna'; a provider that does not serve it answered 404 to every call.
      codex: null,
      omp: null
    },
    // Executable per backend. CCMEM_CLAUDE_P_COMMAND still overrides claude.
    commands: {
      claude: 'claude',
      codex: 'codex',
      omp: 'omp'
    },
    claude_p_timeout_per_task: {
      // R5.2: inputs grow up to 4x with the 16,000-character chunk.
      summarize_pending: 180000,
      weekly_synthesis: 180000,
      security_audit: 180000,
      contradiction_audit: 180000,
      monthly_meta_synthesis: 180000,
      contradiction_merge: 60000
    },
    // Appended to the built-in, already isolated argv (backends/claude.mjs ISOLATION_ARGS) per task type.
    claude_p_extra_args_per_task: {}
  },
  hook_budget_ms: {
    session_start: { p50: 50, p95: 300 },
    prompt_submit: { p50: 50, p95: 100 },
    stop: { p50: 50, p95: 200 }
  },
  cron: {
    daily_at: '02:17',
    weekly_at: 'Sun 03:17'
  },
  contradiction: {
    audit: {
      enabled: true,
      schedule_weekday: 0,
      schedule_hour: 4,
      schedule_minute: 17,
      cosine_threshold: 0.7,
      max_pairs_per_batch: 30,
      dedup_window_days: 30,
      // #698: a bounded backstop. Only memories written in the last `recent_days` are checked, each against its
      // `neighbours_per_memory` nearest (cosine >= threshold) in its scope; the closest pairs go first.
      recent_days: 7,
      neighbours_per_memory: 3,
      // LLM calls one week's lease may spend (retries and manual runs share it). The all-pairs pass this replaced spent
      // 700 a week (~$64, ~4 h of a serial daemon) and never finished; ~1.2k new memories x 3 neighbours / 30 per batch
      // is ~120 calls at prod's rate, so a week's closest ~3k pairs fit.
      max_llm_calls_per_week: 100
    },
    // Fact supersession (spec 2026-12-02, R1.7/R1.8): off | shadow | apply. shadow records what apply would retire and
    // changes nothing; apply is gated on the shadow verdict (scripts/analysis/supersession-verdict.mjs).
    auto_resolve: {
      mode: 'shadow',
      max_per_run: 100
    },
    alert_retention_days: 60
  },
  security: {
    scan_patterns_version: '2026.07',
    // Flat under `security`, not `security.tier3`, so it isn't miscategorized
    // as a dead key by proximity — but that placement hides a real dependency:
    // save.mjs only calls evaluateTier3 at all when tier3.enabled is true, so
    // this switch is itself gated by tier3.enabled. If tier3.enabled is false,
    // setting this to true is inert. See design doc §3.1.
    quarantine_all_sources_at_write: false,
    tier3: {
      enabled: true
    },
    audit: {
      enabled: true,
      schedule_weekday: 0,
      schedule_hour: 3,
      schedule_minute: 47,
      catch_up_days: 7,
      maxPerBatch: 30,
      globalReferenceMaxRows: 50,
      pool_b: {
        windowDays: 7,
        clusterMinSize: 3,
        maxRows: 50
      }
    },
    cross_scope: {
      dedup_window_days: 30,
      alert_retention_days: 60
    },
    quarantine: {
      sunset_days: 30
    },
    revalidation: {
      lazy_enabled: true,
      daily_enabled: true,
      batch_size: 5000,
      flag_trust_threshold: 0.6
    }
  },
  metrics_rollup: {
    enabled: true,
    retention_days: 90,
    min_days_for_tuning: 7
  },
  metrics: {
    decision_data: {
      enabled: true,
      file: 'l25-probe.jsonl',
      retention_days: 0
    }
  },
  consolidation: {
    maxClusterSize: 15,
    cluster_tight_threshold: 0.75,
    cluster_loose_threshold: 0.5,
    stale_check_enabled: true,
    quality: {
      cosine_dup_threshold: 0.9
    },
    monthly: {
      enabled: true,
      min_consolidated: 30
    }
  },
  tuning_suggest: {
    pool_b_zero_quarantine_ratio: 0.7,
    dedup_window_p90_ratio: 0.5,
    sunset_resurrect_high_rate: 0.5
  },
  daemon: {
    platform_install_fallback_node_paths: [
      '/usr/local/bin/node',
      '/opt/homebrew/bin/node',
      '/usr/bin/node'
    ],
    self_restart_on_schema_mismatch: true,
    // #581: restart onto changed code once it has settled for 2 min and needs no pending migration; false = report only.
    self_restart_on_code_change: true,
    self_restart_check_interval_ms: 20000
  },
  // Spec 2026-12-09-warm-hook-service-design.md §6 step 3: the daemon runs the hooks in a warm worker (on since the
  // real-store equivalence gate, 110/110 prompts byte-identical); `false` = every hook inline, the daemon starts no worker.
  // Concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.2: a request that would wait longer than this in
  // the service's queue is refused `busy` at once and runs inline (250 = the measured gain of service over inline).
  hook_service: { enabled: true, max_queue_wait_ms: 250 },
  migration_backup: {
    max_keep: 5
  },
  context_history: {
    retention_days: 30
  },
  // #507: daily_maintenance deletes old task rows and old operational audit rows, in batches of batch_size (one short
  // write transaction each) and at most max_rows_per_run rows per table per run, so a backlog drains over several days
  // instead of holding the write lock. audit.actions lists operational noise only; every other action (summaries
  // applied, merges, contradictions, quarantines, forgets, ...) is memory history and is never deleted. The newest row
  // of each listed action is always kept, so "last run" readers still answer.
  retention: {
    batch_size: 5000,
    max_rows_per_run: 500000,
    tasks: {
      enabled: true,
      failed_days: 30,
      success_days: 90
    },
    audit: {
      enabled: true,
      days: 30,
      actions: [
        'vec_backfill_error',
        'vec_backfill_run',
        'embedding_api_error',
        'metrics_rollup_written',
        'metrics_rollup_error',
        'fts_optimize_error',
        'revalidation_daily_error',
        'revalidation_lazy_error',
        'revalidation_manual_error',
        'llm_backend_exhausted',
        'summarize_pending_skipped',
        'summarize_skipped_empty_after_clean',
        'summarize_pending_bad_payload',
        'summarize_pending_deferred',
        'summarize_stop_swept',
        'cross_project_skipped',
        'retention_error',
        'converge_shadow'
      ]
    }
  }
};

// Freeze DEFAULT_CONFIG to prevent accidental runtime mutations process-wide.
// All callers should use structuredClone before modifying the config.
//
// Deep, not shallow: Object.freeze alone left every nested section writable, so
// one caller mutating e.g. DEFAULT_CONFIG.metrics.decision_data in place would
// silently change what every later loadConfig() in the process returns — and
// almost all of this config lives at depth 2 or 3. structuredClone (used by
// mergeConfig and applyV08Compatibility) returns unfrozen copies, so callers
// are unaffected.
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

deepFreeze(DEFAULT_CONFIG);

function mergeConfig(base, override) {
  if (Array.isArray(base) || Array.isArray(override)) {
    return structuredClone(override ?? base);
  }

  if (base && typeof base === 'object' && override && typeof override === 'object') {
    const merged = { ...structuredClone(base) };
    for (const [key, value] of Object.entries(override)) {
      merged[key] = key in merged ? mergeConfig(merged[key], value) : structuredClone(value);
    }
    return merged;
  }

  return structuredClone(override ?? base);
}

function applyV08Compatibility(config) {
  const next = structuredClone(config);
  if (next.consolidation?.cluster_loose_threshold == null && next.consolidation?.cluster_threshold != null) {
    next.consolidation.cluster_loose_threshold = next.consolidation.cluster_threshold;
  }
  return next;
}

const OLLAMA_KEEP_ALIVE_DEFAULT = '30m';
// Go's time.ParseDuration, which ollama applies to a string keep_alive ("0" needs no unit).
const GO_DURATION = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|\u00b5s|\u03bcs|ms|s|m|h))+$/;

/**
 * The keep_alive ollama will accept: a finite number of seconds (negative keeps the model loaded, 0 unloads it) or a
 * Go duration string. Anything else would be a 400 on every embed -- the circuit opening with no visible cause -- so it
 * is replaced by the default, with a warning naming the key.
 */
export function resolveOllamaKeepAlive(value) {
  if (value === undefined || value === null) return { value: OLLAMA_KEEP_ALIVE_DEFAULT, warning: null };
  if ((typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && (value === '0' || GO_DURATION.test(value)))) {
    return { value, warning: null };
  }
  return {
    value: OLLAMA_KEEP_ALIVE_DEFAULT,
    warning: `ccmem: embedding.ollama_keep_alive ${JSON.stringify(value) ?? String(value)} is not a number of seconds or a duration like "30m"; using "${OLLAMA_KEEP_ALIVE_DEFAULT}"\n`
  };
}

/** Thrown only for a config file the operator has to go fix by hand. */
export class ConfigError extends Error {}

export function loadConfig({ configPath = process.env.CCMEM_CONFIG_PATH, defaultPath = getConfigPath() } = {}) {
  // Whether a process has CCMEM_CONFIG_PATH depends on how it was launched
  // and on what this machine exports (a shell rc, the launchd environment, a
  // Claude setting, a daemon plist), so processes on the same store can
  // disagree. Returning DEFAULT_CONFIG when it is missing meant
  // those processes silently ran a different embedding provider against the
  // same store than the ones that had it (Finding 12): hooks embedded queries
  // with MiniLM, produced a signature no stored vector carried, and retrieval
  // degraded to lexical without a single error. The store's own config.json is
  // the answer they should have had all along; the variable now only overrides
  // it.
  const path = configPath && existsSync(configPath) ? configPath : defaultPath;
  if (!existsSync(path)) {
    return applyV08Compatibility(DEFAULT_CONFIG);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // Naming the file is the whole point. The bare SyntaxError says
    // "<anonymous_script>:1" and a byte offset, which tells an operator
    // nothing about which of their files is broken.
    throw new ConfigError(`${path} is not valid JSON: ${error.message}`);
  }

  // Valid JSON of the wrong shape used to merge to nothing and leave the
  // process on DEFAULT_CONFIG — indistinguishable from having no config at
  // all, silently, which is how a store of openai vectors ends up being
  // queried by a transformers-local process (Finding 12).
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(
      `${path} must contain a JSON object, found ${Array.isArray(parsed) ? 'an array' : `a ${parsed === null ? 'null' : typeof parsed}`}`
    );
  }

  return applyV08Compatibility(mergeConfig(DEFAULT_CONFIG, parsed));
}
