import { cmdAdminDiagnose, cmdDiagnoseCost, cmdDiagnoseFeedback } from '../../admin/diagnose.mjs';
import { candidateLine, lexicalLine, shadowOrLine } from '../../admin/retrievalReadouts.mjs';
import { CliError } from '../../cli-intent.mjs';
import { getDbPath } from '../../db.mjs';
import { formatAgeDays, formatLocalTimestamp } from '../text.mjs';

/** The views in the order they win when several flags are given. */
const VIEWS = [
  ['key', printKey], ['sessions', printSessions], ['security', printSecurity], ['tuning', printTuning], ['metrics', printMetrics],
  ['retrieval', printRetrieval], ['embedding-circuit', printCircuitStatus], ['context-history', printContextHistory],
  ['injections', printInjections], ['synthesis', printSynthesis], ['restart-history', printRestartHistory], ['config', printConfig]
];

export async function diagnose(intent, { openStore }) {
  // --feedback and --cost read their own files and never the store.
  if (intent.feedback || intent.cost) {
    (intent.feedback ? cmdDiagnoseFeedback : cmdDiagnoseCost)(null, { days: intent.days, json: intent.json });
    return 0;
  }
  const db = openStore();
  if (db === null) throw new CliError(`no ccmem database at ${getDbPath()}`);
  const result = await cmdAdminDiagnose(db, {
    cwd: process.cwd(),
    migrations: intent.migrations,
    key: intent.key,
    sessions: intent.sessions,
    security: intent.security,
    tuning: intent.tuning,
    metrics: intent.metrics,
    retrieval: intent.retrieval,
    embeddingCircuit: intent['embedding-circuit'] !== undefined,
    embeddingCircuitVerb: intent['embedding-circuit'],
    restartHistory: intent['restart-history'],
    synthesis: intent.synthesis,
    injections: intent.injections,
    contextHistory: intent['context-history'],
    sessionId: intent.session,
    contentHash: intent.hash,
    days: intent.days ?? (intent['context-history'] ? 7 : 14)
  });

  const schemas = [['memory_feedback', result.memory_feedback_schema], ['tasks', result.tasks_schema]];
  const schemaFailed = schemas.some(([, schema]) => schema?.status === 'mismatch' || schema?.status === 'known_legacy');
  // #525 criterion 4 / #577 criterion 2: `--json` prints the whole result object instead of the text report.
  if (intent.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return schemaFailed ? 1 : 0;
  }
  for (const [table, schema] of schemas) printSchema(table, schema);
  const view = VIEWS.find(([name]) => intent[name]);
  const healthy = view ? view[1](result) : printOverview(result);
  return schemaFailed || healthy === false ? 1 : 0;
}

function printSchema(table, schema) {
  // Spec 2026-12-19-daemon-schema-repair-design.md rev4 R4.3: index differences by name only.
  const indexes = schema?.indexes;
  if (indexes && indexes.missing.length + indexes.extra.length + indexes.changed.length > 0) {
    const parts = Object.entries(indexes).filter(([, names]) => names.length).map(([kind, names]) => `${kind}: ${names.join(', ')}`);
    process.stdout.write(`ccmem: ${table} indexes differ from the shipped ones (${parts.join('; ')})\n`);
  }
  if (schema?.message) {
    process.stdout.write(`ccmem: ${schema.message}\n`);
    if (schema.difference) {
      const { tableMissing, missingColumns, extraColumnCount, changedColumns, checkConstraintsDiffer } = schema.difference;
      const changed = changedColumns.map(({ name, fields }) => `${name} (${fields.join(', ')})`);
      const details = [tableMissing ? 'table missing' : 'DDL differs'];
      if (missingColumns.length) details.push(`missing: ${missingColumns.join(', ')}`);
      if (extraColumnCount) details.push(`${extraColumnCount} extra column(s)`);
      if (changed.length) details.push(`changed: ${changed.join('; ')}`);
      if (checkConstraintsDiffer) details.push('CHECK constraints differ');
      process.stdout.write(`ccmem: schema difference: ${details.join('; ')}\n`);
    }
  }
}

function printKey(result) {
  process.stdout.write(`ccmem: project_key ${result.project_key.value} source=${result.project_key.source}\n`);
  process.stdout.write(`ccmem: cwd ${result.project_key.cwd}\n`);
  process.stdout.write(`ccmem: fallback ${result.project_key.fallback_value}\n`);
}

function printSessions(result) {
  process.stdout.write(`ccmem: sessions ${result.sessions.length}\n`);

  for (const session of result.sessions) {
    process.stdout.write(
      `session ${session.session_id} msgs=${session.message_count} tools=${session.tool_calls} duration_ms=${session.duration_ms} last_seq=${session.last_seq}\n`
    );

    for (const injection of session.recent_injections) {
      process.stdout.write(
        `  inject prompt=${injection.prompt_idx} source=${injection.inject_source} mems=${injection.mem_ids.join(',')} at=${injection.created_at}\n`
      );
    }
  }
}

function printSecurity(result) {
  const security = result.security;
  process.stdout.write('Security audit:\n');
  process.stdout.write(`  last run         : ${security.last_run_at ?? 'never'}\n`);
  process.stdout.write(`  pattern version  : ${security.pattern_version ?? 'unknown'}\n`);
  if (security.last_run) {
    process.stdout.write(
      `  last scan stats  : ${security.last_run.candidates_scanned} candidates / ${security.last_run.quarantined} quarantined / ${security.last_run.alerts_emitted} alerts / ${security.last_run.llm_calls} LLM calls / ${security.last_run.duration_ms}ms\n`
    );
    process.stdout.write(
      `  pool yields      : B=${security.last_run.pool_b}\n`
    );
  }
  process.stdout.write(`Quarantine pool   : ${security.quarantine_pool.total} memories\n`);
  for (const row of security.quarantine_pool.by_reason) {
    process.stdout.write(`  ${row.reason} : ${row.count}\n`);
  }
  if (security.quarantine_pool.oldest) {
    process.stdout.write(
      `  oldest quarantined: m${security.quarantine_pool.oldest.id} (${security.quarantine_pool.oldest.age_days} days)\n`
    );
  }
  process.stdout.write(
    `Cross-scope alerts: ${security.alerts.pending} pending / ${security.alerts.acknowledged} acknowledged\n`
  );
}

function printContextHistory(result) {
  const history = result.context_history;
  if (history.mode === 'hash') {
    if (!history.snapshot) {
      process.stdout.write(`ccmem: no snapshot found for hash ${history.hash}\n`);
    } else {
      process.stdout.write(`Hash: ${history.snapshot.content_hash}\n`);
      process.stdout.write(`First seen: ${formatLocalTimestamp(history.snapshot.first_seen_at)}\n`);
      process.stdout.write(`Hit count: ${history.snapshot.hit_count}\n\n`);
      process.stdout.write('Content:\n');
      process.stdout.write(`${history.snapshot.content}\n`);
    }
  } else if (history.mode === 'session') {
    if (history.total === 0) {
      process.stdout.write(`ccmem: no write history for session ${history.session_id}\n`);
    } else {
      process.stdout.write(`Session: ${history.session_id} (${history.total} writes)\n\n`);
      for (const row of history.writes) {
        process.stdout.write(
          `  prompt ${row.prompt_idx}: ${row.content_hash} ${row.bytes}B ${row.written ? 'written' : 'skipped (hash gate)'} ${formatLocalTimestamp(row.written_at)}\n`
        );
      }
    }
  } else {
    process.stdout.write(`Context write history (last ${history.days} days)\n\n`);
    process.stdout.write(`  Total writes: ${history.total}\n`);
    process.stdout.write(`  Actual writes: ${history.actual_writes}\n`);
    process.stdout.write(`  Hash gate skips: ${history.hash_gate_skips}\n`);
    process.stdout.write(`  Gate efficiency: ${(history.gate_efficiency * 100).toFixed(1)}%\n`);
    if (history.top_hashes.length > 0) {
      process.stdout.write('\n  Top hashes\n');
      for (const row of history.top_hashes) {
        process.stdout.write(
          `    ${row.content_hash}  count=${row.count}  writes=${row.writes}  skips=${row.skips}  bytes=${row.bytes}\n`
        );
      }
    }
  }
}

function printInjections(result) {
  const inj = result.injections;
  process.stdout.write(`Injection overview (last ${inj.days} days)\n\n`);
  process.stdout.write('  Volume\n');
  process.stdout.write(`    injections:    ${inj.total} (avg ${(inj.total / inj.days).toFixed(1)}/day)\n`);
  process.stdout.write(`    empty:         ${inj.empty} (${inj.total > 0 ? ((inj.empty / inj.total) * 100).toFixed(1) : '0.0'}%)\n`);
  process.stdout.write(`    distinct mems: ${inj.distinct_mems} / ${inj.active_count} active (${inj.active_count > 0 ? ((inj.distinct_mems / inj.active_count) * 100).toFixed(1) : '0.0'}%)\n`);
  if (inj.total > 0) {
    process.stdout.write('\n  Score distribution (fused, p50 / p95)\n');
    process.stdout.write(`    ${inj.fused_p50.toFixed(2)} / ${inj.fused_p95.toFixed(2)}\n`);
  }
  if (inj.top10.length > 0) {
    process.stdout.write('\n  Top 10 most injected\n');
    for (const row of inj.top10) {
      process.stdout.write(`    m${row.id}  ${row.type}|${row.scope}  ${row.count}x  avg=${row.avgFused.toFixed(2)}  ${String(row.content ?? '').slice(0, 50)}\n`);
    }
  }
  if (inj.low_quality.length > 0) {
    process.stdout.write(`\n  Low-quality injections (fused < ${inj.low_threshold})\n`);
    for (const row of inj.low_quality) {
      process.stdout.write(`    m${row.id}  ${row.type}|${row.scope}  ${row.count}x  avg=${row.avgFused.toFixed(2)}  ${String(row.content ?? '').slice(0, 50)}\n`);
    }
    process.stdout.write('    Run /ccmem:forget mNNN to remove, or wait for adaptive decay.\n');
  }
  // #585 criterion 5: the stable section is capped at 4 KiB; say how much of each scope's cache reaches a session.
  if (inj.stable_fit.length > 0) {
    process.stdout.write('\n  Stable section (4 KiB; global rows + the project\'s)\n');
    for (const row of inj.stable_fit) {
      process.stdout.write(`    ${row.scope}: stable: ${row.fit} of ${row.injectable} fit (global ${row.global.fit}/${row.global.injectable}, project ${row.project.fit}/${row.project.injectable}); ${row.members - row.injectable} cached ids no longer injectable\n`);
    }
  }
  process.stdout.write(`\n  Never injected (30d, active): ${inj.never_count} memories\n`);
  if (inj.never_count > 0) {
    process.stdout.write('    Run /ccmem:list --never-injected to see them.\n');
  }
  if (inj.perf) {
    process.stdout.write('\n  Retrieval performance (embedding ON)\n');
    process.stdout.write(`    embed:     p50=${inj.perf.embed.p50}ms  p95=${inj.perf.embed.p95}ms\n`);
    process.stdout.write(`    db read:   p50=${inj.perf.db.p50}ms  p95=${inj.perf.db.p95}ms  pool=${inj.perf.avgPool} mems\n`);
    process.stdout.write(`    cosine:    p50=${inj.perf.cosine.p50}ms  p95=${inj.perf.cosine.p95}ms\n`);
    if (inj.perf.ahead) {
      // Prompts whose vector listing ran during the embedding: db/cosine above exclude them.
      const a = inj.perf.ahead;
      process.stdout.write(`    listed during the embedding (${a.n} prompts, not in db/cosine above): list p50=${a.list.p50}ms p95=${a.list.p95}ms; after it: db p50=${a.db.p50}ms, cosine (scoring) p50=${a.cosine.p50}ms p95=${a.cosine.p95}ms\n`);
    }
  }
  process.stdout.write('\n  Local context delivery\n');
  process.stdout.write(`    additionalContext empty: ${inj.cache.empty_additional_context}/${inj.cache.total_prompts} (${inj.cache.total_prompts > 0 ? ((inj.cache.empty_additional_context / inj.cache.total_prompts) * 100).toFixed(0) : '0'}%)\n`);
  process.stdout.write(`    context file writes:     ${inj.cache.context_file_writes}/${inj.cache.total_prompts}\n`);
  process.stdout.write(`    total file bytes:        ${(inj.cache.total_file_bytes / 1024).toFixed(1)} KB\n`);
  process.stdout.write('    provider cache:          unmeasured\n');
}

function printSynthesis(result) {
  const syn = result.synthesis;
  process.stdout.write(`Synthesis pipeline (last ${syn.days} days, ${syn.weekly_runs} weekly runs)\n\n`);
  process.stdout.write('  Input quality\n');
  process.stdout.write(`    transcript cleaner:  avg ${Math.round(syn.avg_stripped_pct)}% chars stripped (${syn.cleaner_runs} runs)\n`);
  process.stdout.write(`    quality gate:        ${syn.gate_total} rejected / ${syn.proposed + syn.gate_total} proposed (${(syn.proposed + syn.gate_total) > 0 ? Math.round((syn.gate_total / (syn.proposed + syn.gate_total)) * 100) : 0}% reject rate)\n`);
  if (syn.gate_reasons.length > 0) {
    process.stdout.write(`    reject reasons:      ${syn.gate_reasons.map((row) => `${row.reason}=${row.count}`).join('  ')}\n`);
  }
  process.stdout.write('\n  Weekly synthesis\n');
  process.stdout.write(`    LLM calls:           avg ${Math.round(syn.avg_llm_calls * 10) / 10} / run\n`);
  process.stdout.write(`    proposed:            ${syn.proposed} total (avg ${syn.weekly_runs > 0 ? (syn.proposed / syn.weekly_runs).toFixed(1) : '0.0'} / run)\n`);
  process.stdout.write(`    accepted:            ${syn.accepted} (${syn.proposed > 0 ? Math.round((syn.accepted / syn.proposed) * 100) : 0}% acceptance)\n`);
  process.stdout.write(`    rejected:            ${syn.rejected}\n`);
  process.stdout.write('\n  Output quality\n');
  process.stdout.write(`    consolidated active: ${syn.consolidated_active}\n`);
  process.stdout.write(`    superseded:          ${syn.consolidated_superseded}\n`);
}

function printRestartHistory(result) {
  process.stdout.write(`ccmem: restart_history ${result.restart_history.length}\n`);
  for (const row of result.restart_history) {
    process.stdout.write(
      `restart ts=${row.ts} from=${row.from_version} to=${row.to_version} pid=${row.daemon_pid ?? 'unknown'} waited_ms=${row.waited_ms} task=${row.in_flight_task_type ?? 'none'}#${row.in_flight_task_id ?? 'none'}\n`
    );
  }
}

function printConfig(result) {
  printConfigSummary(result);
  process.stdout.write('non-default:\n');
  for (const keyPath of result.config.non_default_keys) {
    process.stdout.write(`  ${keyPath}\n`);
  }
  process.stdout.write('unknown:\n');
  for (const keyPath of result.config.unknown_keys) {
    process.stdout.write(`  ${keyPath}\n`);
  }
}

function formatSettingValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return String(value);
  }

  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

function formatMinutes(ms) {
  return (Number(ms ?? 0) / 60000).toFixed(1).replace(/\.0$/, '.0');
}

// The intake gate's rejections are auditable but nobody was looking at them.
// Printed before the insufficient-data bail so the rate is visible on a young
// store too — that is when a badly-tuned regex does the most damage.
function printQualityGateRejects(rejects) {
  if (!rejects) {
    return;
  }

  process.stdout.write(`Quality gate rejections (last ${rejects.window_days} days): ${rejects.total}\n`);
  for (const row of rejects.by_reason) {
    process.stdout.write(`  ${String(row.reason).padEnd(24)} ${row.count}\n`);
  }
  if (rejects.total > 0) {
    process.stdout.write('  (use /ccmem:audit to read the 80-char excerpt on each quality_gate_reject row\n');
    process.stdout.write('   and judge whether these were genuine noise or legitimate constraint memories)\n');
  }
  process.stdout.write('\n');
}

function printTuning(result) {
  const tuning = result.tuning;

  printQualityGateRejects(tuning.quality_gate_rejects);

  if (tuning.insufficient) {
    process.stdout.write(`ccmem: insufficient data (have ${tuning.days_available} days, need >=${tuning.min_days})\n`);
    return;
  }

  process.stdout.write(`Tuning suggestions (based on last 30 days, ${tuning.days_available} days of data)\n\n`);

  for (const suggestion of tuning.suggestions) {
    const suffix = suggestion.action === 'keep' ? ' (keep)' : '';
    process.stdout.write(
      `  ${suggestion.key.padEnd(44)} current: ${formatSettingValue(suggestion.current)}  suggest: ${formatSettingValue(suggestion.suggest)}${suffix}\n`
    );
    process.stdout.write(`    rationale: ${suggestion.rationale}\n`);
    process.stdout.write(`    impact:    ${suggestion.impact}\n\n`);
  }

  if (tuning.audit_id != null) {
    process.stdout.write(`(use /ccmem:audit show ${tuning.audit_id} for full signal breakdown)\n`);
  }
}

function printRetrieval(result) {
  const retrieval = result.retrieval;
  process.stdout.write(`Embedding: ${retrieval.embedding_enabled ? 'enabled' : 'disabled'} (${retrieval.embedding_provider})\n`);
  process.stdout.write(`    stale vectors:          ${retrieval.stale_vectors} (signature mismatch — will be re-embedded by vec_backfill)\n`);
  process.stdout.write(`Circuit: ${retrieval.circuit}`);
  if (retrieval.circuit_open_until != null) {
    process.stdout.write(` until ${formatLocalTimestamp(retrieval.circuit_open_until)}`);
  }
  process.stdout.write('\n');
  // #583 / #584: make the two facts readable — how much the lexical channel actually contributed,
  // and what the candidate denominator is. Pure lines live in retrievalReadouts so the wording is
  // one place and the test pins it.
  if (retrieval.lexical) {
    process.stdout.write(`${lexicalLine(retrieval.lexical, retrieval.lexical.weight, retrieval.lexical.fts_mode)}\n`);
  }
  if (retrieval.candidate_ratio) {
    process.stdout.write(`${candidateLine(retrieval.candidate_ratio)}\n`);
  }
  if (retrieval.shadow_or) {
    process.stdout.write(`${shadowOrLine(retrieval.shadow_or)}\n`);
  }
  if (retrieval.benchmark) {
    process.stdout.write(`Benchmark: recall@3=${retrieval.benchmark.recall_at_3 ?? 'n/a'} total=${retrieval.benchmark.total} last run=${formatLocalTimestamp(retrieval.benchmark.run_at ?? retrieval.benchmark.ts)}\n`);
  }
}

function printCircuitStatus(result) {
  process.stdout.write(`Circuit: ${result.embedding_circuit.status}`);
  if (result.embedding_circuit.open_until != null) {
    process.stdout.write(` until ${formatLocalTimestamp(result.embedding_circuit.open_until)}`);
  }
  process.stdout.write('\n');
}

function printConfigSummary(result) {
  const nonDefaultCount = result.config.non_default_keys.length;
  const unknownCount = result.config.unknown_keys.length;
  process.stdout.write(
    `ccmem: config ${nonDefaultCount} non-default ${nonDefaultCount === 1 ? 'key' : 'keys'}, ` +
    `${unknownCount} unknown ${unknownCount === 1 ? 'key' : 'keys'}\n`
  );
}

function printMetrics(result) {
  const metrics = result.metrics;

  if (metrics.no_data) {
    process.stdout.write(`ccmem: no metrics data in last ${metrics.days} days\n`);
    return;
  }

  const hooks = [
    ['SessionStart', metrics.hooks.session_start],
    ['UserPromptSubmit', metrics.hooks.prompt_submit],
    ['Stop', metrics.hooks.stop]
  ];

  process.stdout.write(`Metrics (last ${metrics.days} days)\n\n`);
  process.stdout.write('  Hook latency (ms, p50 / p95)\n');
  for (const [label, hook] of hooks) {
    process.stdout.write(
      `    ${label.padEnd(16)} ${String(hook.p50 ?? '-').padStart(3)} / ${String(hook.p95 ?? '-').padEnd(4)}  (budget: ${hook.budget.p50}/${hook.budget.p95})  ${hook.status}\n`
    );
    if (hook.trend) {
      const delta = hook.trend.delta_ms >= 0 ? `+${hook.trend.delta_ms}` : `${hook.trend.delta_ms}`;
      process.stdout.write(
        `                                                  ${hook.trend.arrow} trend: ${delta}ms vs prior ${hook.trend.compare_days}d\n`
      );
    }
  }

  process.stdout.write('\n  LLM calls\n');
  process.stdout.write(`    total:        ${metrics.llm.total}        (avg ${metrics.llm.avg_per_day}/day)\n`);
  process.stdout.write(`    duration:     ${formatMinutes(metrics.llm.duration_ms)} min total (avg ${metrics.llm.avg_duration_s}s/call)\n`);
  process.stdout.write(
    `    failures:     ${metrics.llm.failures}         (${metrics.llm.total ? ((metrics.llm.failures / metrics.llm.total) * 100).toFixed(1) : '0.0'}%)\n`
  );
  process.stdout.write(`    dead-letters: ${metrics.llm.dead_letters}         ${metrics.llm.dead_letters > 0 ? 'WARN' : 'OK'}\n`);

  process.stdout.write('\n  Pool flow\n');
  process.stdout.write(`    Tier 1.5 clusters quarantined: ${metrics.flow.tier15_clusters}\n`);
  process.stdout.write(`    security_audit quarantined:    ${metrics.flow.security_quarantined}\n`);
  process.stdout.write(
    `    revalidation quarantined:      ${metrics.flow.revalidation_quarantined}   flagged: ${metrics.flow.revalidation_flagged}\n`
  );
  process.stdout.write(
    `    cross-scope alerts emitted:    ${metrics.flow.cross_scope_alerts_emitted}   acknowledged: ${metrics.flow.cross_scope_alerts_acknowledged}\n`
  );
  process.stdout.write(
    `    contradictions detected:       ${metrics.flow.contradictions_detected}\n`
  );

  process.stdout.write('\n  Embedding\n');
  process.stdout.write(`    embedded: ${metrics.embedding.embedded}\n`);
  process.stdout.write(`    pending:  ${metrics.embedding.pending}\n`);
  process.stdout.write(`    rate:     ${Math.round(metrics.embedding.avg_rate_per_day)}/day avg\n`);

  process.stdout.write(`\n  Memory pool (end of ${metrics.memory_pool.day_key})\n`);
  process.stdout.write(
    `    active: ${metrics.memory_pool.active}  probation: ${metrics.memory_pool.probation}  quarantine: ${metrics.memory_pool.quarantine}  archived: ${metrics.memory_pool.archived}\n`
  );
}

/** The default report; false when it found something broken. */
function printOverview(result) {
  let healthy = true;
  process.stdout.write(`ccmem: db ${result.db.health} schema=${result.db.schema_version} path=${result.db.path}\n`);

  if (result.daemon.alive) {
    process.stdout.write(
      `ccmem: daemon alive pid=${result.daemon.pid} host=${result.daemon.hostname} heartbeat_ms=${result.daemon.heartbeat_age_ms} startup_schema=${result.daemon.startup_schema_version ?? 'unknown'} uptime_sec=${result.daemon.uptime_sec ?? 'unknown'}\n`
    );
  } else {
    process.stdout.write('ccmem: daemon unavailable\n');
  }
  // Tester #496 criterion 7: extraction that keeps timing out is memory that arrives late or never; say so.
  if (result.extraction_timeouts_24h > 0) {
    process.stdout.write(`ccmem: ${result.extraction_timeouts_24h} memory extraction calls timed out in the last 24 h\n`);
  }
  // #496 residual + #635: every audited failure of the last 24 h, one line per action (a refusal apart from faults).
  const failureGroups = new Map();
  for (const row of result.failures_24h) {
    const key = row.kind === 'error' ? row.action : `${row.action} (${row.kind})`;
    failureGroups.set(key, [...(failureGroups.get(key) ?? []), row]);
  }
  for (const [label, rows] of failureGroups) {
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    process.stdout.write(`ccmem: ${total} ${label} in the last 24 h (${rows.map((row) => `${row.error_class} ${row.count}`).join(', ')}); audit_log has the details\n`);
  }

  // A launchd job that execs a path that no longer exists is a KeepAlive
  // crash loop writing into daemon.err.log; so is a job whose last exit
  // code is nonzero. Either is a failure here, not a note.
  if (result.daemon.plist?.problems?.length) {
    for (const problem of result.daemon.plist.problems) {
      process.stdout.write(`ccmem: FAIL daemon plist ${result.daemon.plist.path}: ${problem}\n`);
    }
    healthy = false;
  }

  process.stdout.write(`ccmem: project_key ${result.project_key.value} source=${result.project_key.source}\n`);
  process.stdout.write(`ccmem: tier2 ${result.tier2.available ? 'available' : 'unavailable'}\n`);
  printConfigSummary(result);

  // #415 D / #416: the runtime the retrieval path is on, and the one line that explains a
  // silent LIKE fallback or Codex hooks that are installed but never approved.
  const fts = result.runtime.fts;
  const ftsText = fts.status === 'ready' ? 'ready' : `${fts.status} (retrieval falls back to LIKE)`;
  process.stdout.write(`Runtime  : node ${result.runtime.node} | sqlite ${result.runtime.sqlite} | fts5 ${ftsText}\n`);
  if (fts.trigger_health === 'repair-needed') {
    process.stdout.write(`FTS triggers: repair-needed (legacy=${fts.legacy_triggers.join(',') || 'none'}, missing=${fts.missing_triggers.join(',') || 'none'}, unrecognized=${fts.trigger_name_conflicts.join(',') || 'none'})\n`);
    healthy = false;
  } else {
    process.stdout.write(`FTS triggers: ${fts.trigger_health}\n`);
  }
  const hooks = result.codex_hooks;
  if (hooks.installed) {
    const approved = hooks.approved === hooks.total ? 'all approved' : `${hooks.approved} of ${hooks.total} approved — open codex and run /hooks`;
    process.stdout.write(`Codex    : hooks installed, ${approved}\n`);
    // Tester #452: approved is not the same as running -- count the sessions the hooks never saw.
    const reach = result.codex_sessions_24h;
    const subagents = reach.subagent_sessions ? `, ${reach.subagent_sessions} subagent sessions excluded` : '';
    if (reach.missed === null) {
      // Tester #452 (nit): with ccmem off or in shadow the hooks run but record no session, so
      // "never reached" would blame approval for what is only the mode.
      process.stdout.write(`Codex    : last 24h ${reach.sessions} sessions${subagents}; not checked against the ccmem hooks while ccmem mode is ${reach.mode} (hooks record no session then; ccmem mode active)\n`);
    } else {
      const missed = reach.missed
        ? hooks.approved < hooks.total
          ? ' (check hook approval and the hook command)'
          : ' (check the hook command and whether this session type runs hooks)'
        : '';
      process.stdout.write(`Codex    : last 24h ${reach.sessions} sessions${subagents}, ${reach.hooks_off} requested hooks off for that run, ${reach.missed} never reached the ccmem hooks${missed}\n`);
    }
  } else if (hooks.home_exists) {
    process.stdout.write('Codex    : ccmem hooks are not installed (ccmem install codex)\n');
  }
  // #579: omp and pi, from their own session directories. Nothing is printed for an agent with no session and no
  // install: it does not run here. Review: the session header does not record the mode, so the count includes the
  // print (and pi's json) runs the adapters skip on purpose; it is labelled so, and no advice is drawn from it.
  for (const [agent, label, skippedRuns, reach] of [['omp', 'OMP      ', 'print', result.omp_sessions_24h], ['pi', 'pi       ', 'print/json', result.pi_sessions_24h]]) {
    if (reach.sessions === 0 && !reach.installed) continue;
    if (reach.missed === null) {
      process.stdout.write(`${label}: last 24h ${reach.sessions} sessions; not checked against the ccmem hooks while ccmem mode is ${reach.mode} (hooks record no session then; ccmem mode active)\n`);
    } else {
      const installed = reach.installed ? 'extension installed' : `extension not installed (ccmem install ${agent})`;
      process.stdout.write(`${label}: ${installed}; last 24h ${reach.sessions} sessions on disk (includes ${skippedRuns} runs, which ccmem skips), ${reach.sessions - reach.missed} seen by ccmem\n`);
    }
  }
  for (const { value, calls } of result.unrecognised_agents) {
    process.stdout.write(`Hooks    : ${calls} hook calls from an unrecognised agent '${value}'\n`);
  }
  // #625: an install whose recorded node is gone runs none of that agent's hooks; nothing else would say so.
  for (const { agent, node } of result.install_node_paths.filter((entry) => !entry.exists)) {
    const approve = agent === 'codex' ? ', then approve the changed hooks with /hooks in codex' : '';
    process.stdout.write(`ccmem: FAIL install ${agent}: its hooks run ${node}, which no longer exists, so every ${agent} hook fails -- fix: ccmem uninstall ${agent} && ccmem install ${agent}${approve}\n`);
    healthy = false;
  }
  // #579: sessions that start but never run the prompt hook get no per-prompt retrieval, and nothing else says so.
  for (const row of result.hook_calls_by_agent.agents.filter((entry) => entry.no_prompt_coverage)) {
    process.stdout.write(`WARN     : ${row.agent} ran ${row.session_start} session starts and 0 prompt hooks in the last ${result.hook_calls_by_agent.days} days -- none of its prompts got per-prompt memory retrieval (see #579; omp runs no prompt hook for turns another extension starts)\n`);
  }
  if (result.injections_by_agent_24h?.length) {
    const parts = result.injections_by_agent_24h.map((row) => `${row.agent ?? 'unattributed'} ${row.injections} (${row.sessions} sessions)`);
    process.stdout.write(`Injected : last 24h by agent: ${parts.join(', ')}\n`);
  }

  if (result.migrations) {
    for (const row of result.migrations) {
      process.stdout.write(
        `migration ${row.from_version}->${row.to_version} by=${row.applied_by} desc=${row.description}\n`
      );
    }
  }
  return healthy;
}
