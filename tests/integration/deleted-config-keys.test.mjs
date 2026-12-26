import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Own data root, set before any import reads it: getConfigPath() is
// $CCMEM_DATA_ROOT/config.json, and this file writes a config.json there.
// CCMEM_CONFIG_PATH would take priority over that path, so it is cleared too.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-deleted-keys-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { DEFAULT_CONFIG, loadConfig } = await import('../../scripts/lib/config.mjs');
const { collectConfigDeltas } = await import('../../scripts/lib/config-delta.mjs');

// The six dead keys deleted by the 2026-10-18 human ruling (handoff §2.3
// item 1; docs/superpowers/specs/2026-08-19-dead-key-disposition.md). Each
// promised a behaviour no code path ever had. Users who copied
// config.default.json into ~/.claude/ccmem/config.json still carry them, so
// deleting a key must leave such a config loadable (the daemon dies loudly on a
// ConfigError; hooks and the daemon both go through loadConfig()) and must make
// diagnose name the leftover so the operator can remove it.
const DELETED = [
  'consolidation.minBatchSize',
  'cron.dead_letter_alert',
  // #567: read nowhere; dedup candidates are not age-windowed (a duplicate of an old memory is still a duplicate).
  'dedup.window_days',
  'inject.max_chars',
  'llm.claude_p_timeout_per_task.l4_review',
  'security.cross_scope.similarity_min',
  'security.quarantine.hard_delete_days',
  // #570: their readers fed on regex-driven trust or frozen counters (trust-floor cluster quarantine, audit pools A/C,
  // the trust a resurrected row was given) and were deleted with them.
  'security.tier1_5_security',
  'security.audit.pool_a',
  'security.audit.pool_c',
  'security.quarantine.resurrect_trust',
  // #705 F1: its only reader, the prompt-submit regex/cosine positive-feedback write, was removed.
  'feedback.l1_positive',
  // 2026-12-26 (#814): the daily table they configured is no longer written.
  'metrics_rollup.enabled',
  'metrics_rollup.retention_days',
  // Spec 2026-12-27-no-unanswered-queues: the three queues that waited for a person are no longer made.
  'cross_project',
  'contradiction',
  'security.cross_scope.dedup_window_days',
  'security.cross_scope.alert_retention_days',
  'llm.claude_p_timeout_per_task.contradiction_merge',
  'tuning_suggest.dedup_window_p90_ratio'
];

function get(obj, keyPath) {
  return keyPath.split('.').reduce((o, k) => (o && typeof o === 'object' && k in o ? o[k] : undefined), obj);
}

test('the deleted dead keys are gone from DEFAULT_CONFIG', () => {
  for (const keyPath of DELETED) {
    assert.equal(get(DEFAULT_CONFIG, keyPath), undefined, `${keyPath} should be deleted`);
  }
});

test('a user config still holding the deleted keys loads, and diagnose lists exactly them as unknown', () => {
  writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
    inject: { max_chars: 4000 },
    llm: { claude_p_timeout_per_task: { l4_review: 90000, contradiction_merge: 60000 } },
    cron: { dead_letter_alert: 5 },
    dedup: { window_days: 30 },
    security: {
      cross_scope: { similarity_min: 0.6, dedup_window_days: 30, alert_retention_days: 60 },
      quarantine: { hard_delete_days: 14, resurrect_trust: 0.4 },
      tier1_5_security: { enabled: true, trust_max: 0.2, cluster_min_size: 5 },
      audit: {
        pool_a: { trustMin: 0.2, trustMax: 0.5, windowDays: 14, maxRows: 50 },
        pool_c: { unhelpfulMin: 3, windowDays: 7, maxRows: 50 }
      }
    },
    consolidation: { minBatchSize: 5 },
    feedback: { l1_positive: { enabled: true, cosine_threshold: 0.65 } },
    metrics_rollup: { enabled: false, retention_days: 30 },
    cross_project: { audit: { enabled: true, schedule_hour: 4 }, alert_retention_days: 60 },
    contradiction: { alert_retention_days: 60 },
    tuning_suggest: { dedup_window_p90_ratio: 0.5 }
  }));

  const cfg = loadConfig();

  // The surviving neighbours still resolve to their defaults: the stale keys
  // merge in as surplus, they do not displace or corrupt their sections.
  assert.equal(cfg.inject.max_per_prompt, DEFAULT_CONFIG.inject.max_per_prompt);
  assert.equal(cfg.security.quarantine.sunset_days, DEFAULT_CONFIG.security.quarantine.sunset_days);
  assert.equal(cfg.cron.daily_at, DEFAULT_CONFIG.cron.daily_at);
  assert.equal(cfg.consolidation.maxClusterSize, DEFAULT_CONFIG.consolidation.maxClusterSize);
  assert.equal(cfg.feedback.l25_probe.enabled, DEFAULT_CONFIG.feedback.l25_probe.enabled);
  assert.equal(
    cfg.llm.claude_p_timeout_per_task.summarize_pending,
    DEFAULT_CONFIG.llm.claude_p_timeout_per_task.summarize_pending
  );

  // A deleted section is reported by its leaves (config-delta walks into an unknown subtree).
  const expected = DELETED.flatMap((keyPath) => {
    const stale = get(JSON.parse(readFileSync(path.join(dataRoot, 'config.json'), 'utf8')), keyPath);
    return stale && typeof stale === 'object'
      ? Object.keys(stale).flatMap((k) => (stale[k] && typeof stale[k] === 'object'
        ? Object.keys(stale[k]).map((kk) => `${keyPath}.${k}.${kk}`)
        : [`${keyPath}.${k}`]))
      : [keyPath];
  });
  assert.deepEqual([...collectConfigDeltas(cfg).unknown].sort(), expected.sort());
});
