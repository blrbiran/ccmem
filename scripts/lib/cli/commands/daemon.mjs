import { cmdAdminDaemon } from '../../admin/daemon.mjs';
import { formatLlmStatus } from '../../admin/llm.mjs';
import { MIGRATION_REMEDY } from '../../db.mjs';

export async function daemonStatus({ json }, { openStore }) {
  const result = await cmdAdminDaemon(openStore(), { verb: 'status' });
  if (json) {
    // #581: the same fields the text lines are made of, for scripts. plist_drift carries key names only, never values.
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const { missing_programs = [], session_path_dirs = [], session_claude_dir, config_problem } = result.plist_drift ?? {};
  if (config_problem) process.stderr.write(`ccmem: ${config_problem}\n`);
  if (missing_programs.length) {
    process.stderr.write(`ccmem: installed daemon programs missing: ${missing_programs.map((file) => JSON.stringify(file)).join(', ')}. If the installed nvm node was removed, or to select a replacement, run \`ccmem admin daemon install\`.\n`);
  }
  if (session_path_dirs.length) {
    const dirs = session_path_dirs.map(({ dir }) => JSON.stringify(dir)).join(', ');
    process.stderr.write(`ccmem: installed daemon PATH contains discarded entries: ${dirs}. Run \`ccmem admin daemon install\` from a stable shell.\n`);
  }
  if (session_claude_dir) {
    process.stderr.write(`ccmem: installed Claude is in a session directory: ${JSON.stringify(session_claude_dir)}. Remove or replace any explicit Claude override, then run \`ccmem admin daemon install\`.\n`);
  }
  if (!result.alive && result.pending_migration) {
    // #593 / spec 2026-12-20 §3.3: a daemon that is not running on an older store is either migrating it right now,
    // or its migration failed for this code, or it simply has not started on the new code yet.
    const { version, target } = result.pending_migration;
    const marker = result.migration;
    if (marker?.state === 'running') process.stdout.write(`ccmem: daemon migrating the schema (${marker.from} → ${marker.to}) since ${new Date(marker.started_at).toISOString()}, pid ${marker.pid}\n`);
    else if (marker?.state === 'failed') process.stdout.write(`ccmem: FAIL daemon migration ${marker.from} → ${marker.to} failed at ${new Date(marker.started_at).toISOString()}: ${marker.error}; fix the cause, then ${MIGRATION_REMEDY}\n`);
    else process.stdout.write(`ccmem: daemon not running; the schema is behind the code (${version} → ${target}): ${MIGRATION_REMEDY}\n`);
  } else if (!result.alive) {
    process.stdout.write('ccmem: daemon not running\n');
  } else {
    const running = result.running_task ? `${result.running_task.type}#${result.running_task.id}` : 'none';
    const source = result.install_variant === 'container-fallback' ? ' source=container-fallback' : '';
    // plist_drift.status is a four-value enum here (comparePlist's three plus
    // describePlistDrift's own 'not_installed'), not comparePlist's three —
    // print whatever it is rather than assuming one of three values.
    const drift = result.plist_drift;
    const differences = [...new Set([
      ...(drift?.added ?? []), ...(drift?.removed ?? []),
      ...(drift?.benign_changed ?? []), ...(drift?.template_changed ?? [])
    ])];
    const plistStatus = drift?.status === 'in_sync' && differences.length > 0
      ? `differs (no alarm; restart may leave it unchanged if a rewrite check fails): ${differences.join(', ')}`
      : drift?.status ?? 'unknown';
    const freshness = result.code_stale || result.schema_stale
      ? ` (code/schema ${result.code_stale ? 'STALE' : ''}${result.code_stale && result.schema_stale ? '+' : ''}${result.schema_stale ? 'STALE' : ''}: ${result.freshness_reason ?? 'stale'})`
      : '';
    process.stdout.write(
      `ccmem: daemon alive pid=${result.pid} host=${result.hostname} heartbeat_ms=${result.heartbeat_age_ms} startup_schema=${result.startup_schema_version ?? 'unknown'} uptime_sec=${result.uptime_sec ?? 'unknown'} running=${running}${source} plist=${plistStatus}${freshness}\n`
    );
    if (plistStatus === 'drifted') {
      // Key names only — never the values (same standing rule as the G2/G3
      // rewrite-block messages elsewhere in this file).
      const changedKeys = [
        ...new Set([
          ...(result.plist_drift.added ?? []),
          ...(result.plist_drift.removed ?? []),
          ...(result.plist_drift.changed ?? [])
        ])
      ];
      process.stderr.write(`ccmem: plist drift detected; changed keys: ${changedKeys.join(', ')}\n`);
    }
  }
  process.stdout.write(`${formatLlmStatus(result.llm)}\n`);
  const extraction = result.extraction;
  let lastSuccess = extraction.scanned_rows == null ? 'never' : `none-in-last-${extraction.scanned_rows}-tasks`;
  if (extraction.last_success_at != null) {
    const d = new Date(extraction.last_success_at);
    const pad = (n) => String(n).padStart(2, '0');
    lastSuccess = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  process.stdout.write(
    `ccmem: memory extraction last_success=${lastSuccess} skipped_24h=${extraction.skipped_24h ?? 'unavailable'} failed_24h=${extraction.failed_24h ?? 'unavailable'} timeouts_24h=${extraction.timeouts_24h ?? 'unavailable'} last_error=${extraction.last_error ?? (extraction.failed_24h === null ? 'unavailable' : 'none')}\n`
  );
  const recoveryCounts = [
    ['reclaimed_24h', extraction.reclaimed_24h],
    ['chunk_retry_24h', extraction.chunk_retry_24h],
    ['observation_gap_24h', extraction.observation_gap_24h],
    ['backend_retry_24h', extraction.backend_retry_24h]
  ].filter(([, count]) => count > 0);
  if (recoveryCounts.length) {
    process.stdout.write(`ccmem: memory extraction recovery ${recoveryCounts.map(([name, count]) => `${name}=${count}`).join(' ')}${extraction.backend_retry_24h > 0 ? ` last_backend_error=${extraction.last_backend_error}` : ''}\n`);
  }
  {
    const at = extraction.newest_memory_at;
    let newest = 'never';
    if (at != null) {
      const d = new Date(at);
      const pad = (n) => String(n).padStart(2, '0');
      const days = Math.floor((Date.now() - at) / 86_400_000);
      newest = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${days}d ago)`;
    }
    process.stdout.write(`ccmem: newest extracted memory=${newest}\n`);
  }
  // Tester #496: a summarize task whose input was unusable (no transcript, an
  // empty or too-short session, an incomplete snapshot) is 'skipped', never a
  // success. skipped_24h on the line above is what keeps "nothing was
  // extracted" from reading like "extraction worked"; the bad-payload audit
  // is the subset that carried no transcript at all, and it gets its own warn.
  if (extraction.bad_payload_24h > 0) {
    process.stderr.write(
      `ccmem: warn ${extraction.bad_payload_24h} summarize task(s) in the last 24h had no transcript to extract from (skipped_24h=${extraction.skipped_24h}); extraction never ran for them\n`
    );
  }
  const queue = result.queue;
  const sec = (ms) => (ms === null ? null : Math.round(ms / 1000));
  process.stdout.write(
    `ccmem: queue due=${queue.due} oldest_age_sec=${sec(queue.oldest_age_ms) ?? 'none'}${queue.overdue ? ' OVERDUE' : ''} last_wake_sec=${sec(queue.last_wake_age_ms) ?? 'never'}${queue.scanned_rows === null ? '' : ` scanned_rows=${queue.scanned_rows}`}\n`
  );
}

/** start, stop, restart, install, uninstall and rotate-log: one line per outcome, and the exit code it means. */
export async function daemonControl({ 'keep-bytes': keepBytes }, { openStore, verb }) {
  const result = await cmdAdminDaemon(openStore(), { verb, keepBytes });
  if (verb === 'restart' && result.plist_rewrite?.blocked_by) {
    // Only the code and the reason string — the reason never carries a
    // credential value (see evaluateGates' G3 branch) — never anything
    // from the environment dict itself.
    process.stderr.write(`ccmem: plist not rewritten (${result.plist_rewrite.blocked_by}): ${result.plist_rewrite.reason}\n`);
  }

  if (verb === 'restart') {
    for (const message of [result.plist_rewrite?.warning, result.plist_rewrite?.note]) {
      if (message) process.stderr.write(`ccmem: ${message}\n`);
    }
  }

  if (verb === 'install') {
    for (const { dir, rule } of result.path_dropped ?? []) {
      process.stderr.write(`ccmem: excluded ${JSON.stringify(dir)} from install PATH discovery (${rule})\n`);
    }
    // #625: a stale path install kept (claude command, PATH dir) is named
    // here, as are failover backends that will not work.
    for (const warning of result.warnings ?? []) {
      process.stderr.write(`ccmem: warning — ${warning}\n`);
    }
  }

  if (result.status === 'already_running') {
    process.stdout.write(`ccmem: daemon already running pid=${result.pid}\n`);
  } else if (result.status === 'started') {
    process.stdout.write(`ccmem: daemon started pid=${result.pid}\n`);
  } else if (result.status === 'started_unmanaged') {
    process.stderr.write(`ccmem: daemon pid=${result.pid} is running but nothing will restart it if it exits — ${result.reason}\n`);
    return 1;
  } else if (result.status === 'stopped') {
    process.stdout.write(`ccmem: daemon stopped pid=${result.pid}\n`);
  } else if (result.status === 'not_running') {
    process.stdout.write('ccmem: daemon not running\n');
  } else if (result.status === 'refused') {
    process.stderr.write(`ccmem: daemon ${verb} refused — ${result.reason}\n`);
    return 1;
  } else if (result.status === 'restarted') {
    process.stdout.write(`ccmem: daemon restarted pid=${result.pid}\n`);
    if (result.plist_rewrite?.blocked_by) return 3;
  } else if (result.status === 'installed') {
    const variant = result.variant ? ` (${result.variant})` : '';
    process.stdout.write(`ccmem: daemon installed${variant} ${result.plist_path}\n`);
    if (result.replaced_loaded_job) {
      process.stdout.write('ccmem: booted out the loaded job and bootstrapped the new plist\n');
    }
    if (result.stderr_log) {
      process.stdout.write(
        `ccmem: ${result.stderr_log.path} is ${result.stderr_log.size_bytes} bytes; run \`ccmem admin daemon rotate-log\` to keep the last ${result.stderr_log.default_keep_bytes / (1024 * 1024)} MiB (not rotated automatically)\n`
      );
    }
  } else if (result.status === 'unchanged') {
    process.stdout.write(`ccmem: daemon already installed and loaded with this plist; nothing changed (${result.plist_path})\n`);
    if (result.stderr_log) {
      process.stdout.write(
        `ccmem: ${result.stderr_log.path} is ${result.stderr_log.size_bytes} bytes; run \`ccmem admin daemon rotate-log\` to keep the last ${result.stderr_log.default_keep_bytes / (1024 * 1024)} MiB (not rotated automatically)\n`
      );
    }
  } else if (result.status === 'rotated') {
    process.stdout.write(
      `ccmem: daemon log rotated path=${result.path} before_bytes=${result.before_bytes} kept_bytes=${result.kept_bytes} tail=${result.tail_path}\n`
    );
  } else if (result.status === 'log_missing') {
    process.stderr.write(`ccmem: daemon log not found at ${result.path}; nothing to rotate\n`);
    return 1;
  } else if (result.status === 'uninstalled') {
    process.stdout.write(`ccmem: daemon uninstalled ${result.plist_path}\n`);
  } else if (result.status === 'not_installed') {
    process.stdout.write('ccmem: daemon not installed\n');
  } else if (result.status === 'program_missing') {
    process.stderr.write(`ccmem: daemon ${verb} refused — ${result.reason}\n`);
    return 1;
  } else if (result.status === 'install_failed') {
    process.stderr.write(
      `ccmem: WARNING — failed to register Tier 2 daemon (${result.reason}).\n` +
        'Tier 1 (inject) + Tier 1.5 (SQL maintenance) still work.\n' +
        'Tier 2 (summarize / synthesis / L4) requires the daemon.\n'
    );
    return 1;
  } else if (result.status === 'install_warn') {
    process.stdout.write(`ccmem: daemon installed ${result.plist_path}\n`);
    process.stderr.write(`ccmem: WARNING — ${result.reason}\n`);
  } else if (result.status === 'version_check_failed') {
    process.stderr.write(`ccmem: daemon install blocked (${result.reason})\n`);
    return 1;
  } else if (result.status === 'uninstall_failed') {
    process.stderr.write(`ccmem: daemon uninstall failed (${result.reason})\n`);
    return 1;
  } else if (result.status === 'restart_failed') {
    const timedOut = result.failed_status === 'start_timeout' || result.failed_status === 'stop_timeout';
    const detail = result.reason ? ` — ${result.reason}` : '';
    process.stderr.write(
      `ccmem: daemon restart failed phase=${result.phase} (${result.failed_status}) previous_pid=${result.previous_pid ?? 'unknown'}${detail}\n` +
        (result.launchd_job === 'absent'
          ? ''
          : timedOut
            ? 'ccmem: this timed out, not a diagnosed failure — the daemon may still be coming up; run `ccmem admin daemon status`\n'
            : 'ccmem: this does not prove the daemon is down — run `ccmem admin daemon status` before restarting again\n')
    );
    return 1;
  } else if (result.status === 'start_timeout' || result.status === 'stop_timeout') {
    const phase = result.status === 'start_timeout' ? 'start' : 'stop';
    const via = result.via ? ` via=${result.via}` : '';
    const confirmHint = result.via === 'launchctl' ? '; a small uptime_sec with plist=in_sync means it worked' : '';
    process.stderr.write(
      `ccmem: daemon ${phase} timed out waiting for the daemon to respond${via}\n` +
        `ccmem: a timeout is not a failure — run \`ccmem admin daemon status\`${confirmHint}\n`
    );
    return 1;
  } else {
    // start_failed, stop_failed, and any status added later: what is known is never dropped.
    process.stderr.write(`ccmem: daemon ${verb} failed (${result.status})${result.reason ? ` — ${result.reason}` : ''}\n`);
    return 1;
  }
}
