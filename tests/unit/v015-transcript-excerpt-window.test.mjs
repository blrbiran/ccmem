import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');

/**
 * How much conversation text one summarize_pending call reads (one chunk of the transcript cursor).
 *
 * WHY this matters, not just what it does (Rule 9): the window used to be a TAIL, and consecutive calls on one session
 * almost never overlapped -- measured over 99 sessions / 768 production calls, the new text between adjacent calls had
 * p50 = 3541 chars -- so a narrow window left most of the transcript unread by any call. Widening was measured, not
 * assumed (handoff XXXIII, 18 paired endpoints): distinct KEPT ideas per call 6.00 -> 9.11 (paired Wilcoxon
 * p = 0.000412) at the same $/kept idea. Since the transcript cursor (spec 2026-12-18 R4.3) the value is the chunk
 * size over the unread prefix, 16,000 conversation characters by default (97.8 % of measured turns in one call);
 * dropping back toward 1000 would multiply calls per turn and split turns mid-thought, which is why the measured
 * floor -- not the exact value -- is what is asserted.
 */
const MEASURED_WINDOW_CHARS = 4000;

test('summarize_pending reads a transcript window wide enough to be worth its cost', () => {
  const window = DEFAULT_CONFIG.summarize?.transcript_excerpt_max;

  assert.equal(typeof window, 'number', 'summarize must carry its own excerpt window');
  assert.ok(
    window >= MEASURED_WINDOW_CHARS,
    `excerpt window ${window} chars is under the measured ${MEASURED_WINDOW_CHARS}; ` +
      'narrowing it drops distinct kept memories per call without lowering the price of one'
  );
});

test('the shipped config file carries the same excerpt window as the code default', () => {
  const shipped = JSON.parse(readFileSync(path.join(repoRoot, 'config.default.json'), 'utf8'));

  // v013-config-sync compares key PATHS across the two defaults, never values,
  // so a value can drift on one side alone and every other test stays green.
  // The typeof assertion keeps this test from passing vacuously when BOTH
  // sides are missing the key.
  assert.equal(typeof shipped.summarize?.transcript_excerpt_max, 'number');
  assert.equal(
    shipped.summarize?.transcript_excerpt_max,
    DEFAULT_CONFIG.summarize?.transcript_excerpt_max,
    'a user who copies config.default.json into place must get the window the code was measured with'
  );
});
