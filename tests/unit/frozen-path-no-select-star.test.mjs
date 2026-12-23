import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §2.2 / §6 T6. While an additive migration is pending, the hooks read
 * the old schema, and code that names a column the store lacks fails at prepare -- that failure is the capability check
 * (it turns into "memory off"). `SELECT *` defeats it: the query succeeds and a later `row.newColumn` is silently
 * `undefined`. So no `SELECT *` / `alias.*` in the modules that run while frozen.
 *
 * The list is explicit (not the import closure: that also pulls in daemon modules the frozen path never runs, via
 * tier15 -> admin/daemon.mjs, review R-S2). Accepted drift: a module added to the frozen path later must be added here.
 */
const FROZEN_PATH = {
  'scripts/hook.mjs': 'the blacklist check opens the store read-stale',
  'scripts/handlers/session-start.mjs': 'SessionStart reads mode, cache, stable rows',
  'scripts/handlers/prompt-submit.mjs': 'UserPromptSubmit reads mode, retrieval, stable rows',
  'scripts/lib/retrieval.mjs': 'retrieveMemories, on the frozen connection',
  'scripts/lib/stable-section.mjs': 'selectStableRows',
  'scripts/lib/injectable.mjs': 'the injectable predicate every stable read uses',
  'scripts/lib/delivery.mjs': 'chooses the rows (its writes are skipped while frozen)',
  'scripts/lib/retrieval-only.mjs': 'part of the injectable predicate',
  'scripts/lib/mode.mjs': 'getMode',
  'scripts/lib/render.mjs': 'renders the rows read',
  'scripts/lib/embedding/provider.mjs': 'readConfigKv and the circuit read config_kv',
  'scripts/lib/recent-injections.mjs': 'imported by both handlers (its writes are skipped while frozen)',
  'scripts/daemon/backend-state.mjs': 'proposalNotice -> openProposal, describeFailover'
};

const SELECT_STAR = /SELECT\s+\*/i;
const ALIAS_STAR = /\b[A-Za-z_]\w*\.\*\s*(,|FROM\b)/i;

test('no SELECT * or alias.* in a module that runs while a migration is pending (spec §6 T6)', () => {
  for (const [file, why] of Object.entries(FROZEN_PATH)) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, SELECT_STAR, `${file} (${why}) must name its columns`);
    assert.doesNotMatch(text, ALIAS_STAR, `${file} (${why}) must name its columns`);
  }
});

test('the patterns themselves catch both shapes', () => {
  assert.match('`SELECT *\n FROM llm_switch_proposals`', SELECT_STAR);
  assert.match('SELECT m.*, f.id FROM memories m', ALIAS_STAR);
  assert.doesNotMatch('SELECT id, content FROM memories', SELECT_STAR);
});
