import test from 'node:test';
import assert from 'node:assert/strict';
import { checkQuality } from '../../scripts/lib/quality-gate.mjs';

test('checkQuality rejects short version snapshots', () => {
  assert.deepEqual(checkQuality('schema version 10'), {
    pass: false,
    reason: 'version_snapshot'
  });
});

test('checkQuality rejects test-count summaries after min length passes', () => {
  assert.deepEqual(checkQuality('regression summary 961/961 pass'), {
    pass: false,
    reason: 'test_count'
  });
});

test('checkQuality rejects timestamp-dominant content', () => {
  assert.deepEqual(checkQuality('2026-06-13 2026-06-13 2026-06-13 parser note'), {
    pass: false,
    reason: 'timestamp_dominant'
  });
});

test('checkQuality judges paths by their share of the text, not their number', () => {
  assert.equal(checkQuality('scripts/lib/a.mjs scripts/lib/b.mjs scripts/lib/c.mjs').reason, 'too_specific');
  // Both were refused as `path_list`: three slashes and none of eight English verbs (mutation: put that rule back -> red).
  for (const kept of [
    '三臂对照的结论：首条延迟分别是 11/15/14 秒，花费 77/105/98 积分，质量 3/4 持平，所以保留第一臂，其余两臂停掉。',
    'Orca handoffs are per repository: docs/handoff/handoff.md is the only living file, .superpowers/sdd history stays verbatim, and origin/main is checked with ls-remote before a claim that something is published.'
  ]) assert.deepEqual(checkQuality(kept), { pass: true, reason: null });
});

test('checkQuality allows disabling a specific rule', () => {
  assert.deepEqual(checkQuality('schema version 10', {
    rules_enabled: { version_snapshot: false }
  }), {
    pass: true,
    reason: null
  });
});
