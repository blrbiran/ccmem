import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { dedupe, readCandidates } from '../../scripts/analysis/history-eval/cases.mjs';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md §1 + Revision 1 (MUST 3, SUGGEST 16), criterion 10. A case
// must be a prompt the owner typed: anything an agent, a hook or the harness wrote would measure retrieval on text no
// person asks, and a secret must never reach the judge. The fixture is a fake projects dir, never ~/.claude/projects.
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-cases-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

const REAL = 'How does the daemon decide when to restart onto new code?';
const user = (content, extra = {}) => ({ type: 'user', cwd: '/Users/o/code/app', sessionId: 's1', timestamp: '2026-11-01T00:00:00Z', message: { role: 'user', content }, ...extra });
const session = (project, file, entrypoint, entries) => {
  mkdirSync(path.join(root, project), { recursive: true });
  const header = entrypoint === undefined ? [] : [{ type: 'attachment', entrypoint }];
  writeFileSync(path.join(root, project, file), [...header, ...entries].map((entry) => JSON.stringify(entry)).join('\n'));
};

session('-Users-o-code-app', 'a.jsonl', 'cli', [
  user(REAL),
  user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }, { type: 'text', text: 'and the rest of the result' }]),
  user('<system-reminder>context the harness added</system-reminder>'),
  user('A subagent asks the parent about the release flow', { isSidechain: true }),
  user('x'.repeat(3000)),
  user('Please rotate the key sk-abcdefghijklmnopqrstuvwxyz0123 used by the bridge')
]);
session('-Users-o-code-app', 'b.jsonl', 'cli', [user(`  ${REAL.toUpperCase()}  `, { sessionId: 's2', timestamp: '2026-11-02T00:00:00Z' })]);
session('-Users-o-code-app', 'c.jsonl', 'sdk-cli', [user('An orchestrator prompt sent through claude -p to a worker')]);
session('-Users-o-code-app', 'd.jsonl', undefined, [user('A session whose entrypoint was never recorded at all')]);
session('-Users-o-code-wt', 'e.jsonl', 'cli', [user('A dispatched worker in a tmux pane asks this', { cwd: '/Users/o/code/.wt-feature' })]);

test('only the prompt the owner typed survives the filters and dedupe', () => {
  const { candidates, skipped } = readCandidates(root);
  const { kept, exact } = dedupe(candidates);
  assert.deepEqual(kept.map((c) => c.prompt), [REAL]);
  assert.equal(exact, 1, 'the upper-cased, re-spaced copy in another session is the same prompt');
  // Each filter is named, so a run can say how much each one removed (and a mutation that drops one shows up here).
  assert.equal(skipped.sidechain, 1);
  assert.equal(skipped['non-text-block'], 1);
  assert.equal(skipped['reminder-only'], 1);
  assert.equal(skipped.paste, 1);
  assert.equal(skipped.secret, 1, 'a prompt carrying a key is never a case: it would be sent to the judge');
  assert.equal(skipped['session-entrypoint-sdk-cli'], 1, 'claude -p sessions are agent-written');
  assert.equal(skipped['session-entrypoint-missing'], 1);
  assert.equal(skipped['agent-cwd'], 1, 'dispatch worktrees run as cli but are agent-written');
  assert.equal(kept[0].sessionId, 's1');
  assert.equal(kept[0].cwd, '/Users/o/code/app');
});
