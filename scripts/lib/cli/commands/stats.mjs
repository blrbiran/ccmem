import { cmdStats } from '../../cmd/stats.mjs';

export async function stats({ json, buckets }, { openStore }) {
  const result = await cmdStats(openStore(), { buckets });
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  process.stdout.write('Tier 1   : ok injecting / retrieving (always on)\n');
  process.stdout.write(`Tier 1.5 : ok opportunistic maintenance ${result.tier15.ran ? 'ran now' : result.tier15.skipped === 'pending_migration' ? 'skipped (read-only view until migrated)' : 'already up to date'}\n`);

  if (result.tier2.alive) {
    process.stdout.write(
      `Tier 2   : ok daemon alive pid=${result.tier2.pid} host=${result.tier2.hostname} heartbeat_ms=${result.tier2.heartbeat_age_ms}\n`
    );
  } else {
    process.stdout.write(
      `Tier 2   : warn daemon not running pending summarize=${result.tier2.pending.summarize_pending} synthesis=${result.tier2.pending.weekly_synthesis} security_audit=${result.tier2.pending.security_audit} vec_backfill=${result.tier2.pending.vec_backfill}\n`
    );
  }

  process.stdout.write(
    `Semantic : ${result.semantic.status} | loaded=${result.semantic.loaded} | embedded=${result.semantic.embedded} | pending=${result.semantic.pending} | model=${result.semantic.model} | dim=${result.semantic.dim}\n`
  );
  process.stdout.write(
    `Memories : ${result.memories.active} active / ${result.memories.probation} probation / ${result.memories.quarantined} quarantine / ${result.memories.archived} archived\n`
  );
  process.stdout.write(`Trust    : avg ${result.trust.avg.toFixed(2)}\n`);
  if (result.security.quarantined > 0 || result.security.alerts_pending > 0) {
    process.stdout.write(
      `Security : ${result.security.quarantined} quarantined (${result.security.pending_sunset} pending sunset) | ${result.security.alerts_pending} cross-scope alerts pending\n`
    );
  }
  if (result.security.contradictions_pending > 0) {
    process.stdout.write(
      `Contradict: ${result.security.contradictions_pending} unacknowledged audit alerts (a record, not a to-do)\n`
    );
  }
  if (result.injection.active_count > 0 && (result.injection.never_injected_30d / result.injection.active_count) > result.injection.alert_ratio) {
    process.stdout.write(
      `Injection: ${result.injection.never_injected_30d} memories never injected in 30d (${Math.round((result.injection.never_injected_30d / result.injection.active_count) * 100)}%) — run /ccmem:admin diagnose --injections\n`
    );
  }
  if (result.promote.pending > 0) {
    process.stdout.write(
      `Promote  : ${result.promote.pending} cross-project patterns detected — run /ccmem:resurrect --promote-candidates\n`
    );
  }
  process.stdout.write(
    `Feedback : helpful ${result.feedback.helpful} / unhelpful ${result.feedback.unhelpful} / unknown ${result.feedback.unknown} (last 14d)\n`
  );
  if (result.synthesis.consolidated_active > 0) {
    process.stdout.write(
      `Synthesis: ${result.synthesis.consolidated_active} consolidated active (${result.synthesis.acceptance_rate}% acceptance rate, last 30d)\n`
    );
  }
  if (!result.tuning.insufficient && result.tuning.suggestion_count > 0) {
    process.stdout.write(
      `Tuning  : ${result.tuning.suggestion_count} suggestions available — run /ccmem:admin diagnose --tuning\n`
    );
  }
}
