import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Tester #593: pulling ccmem's source ahead of the production store locked the whole CLI, including the diagnostic verbs
 * that exist to answer "what is going on": `admin diagnose`, `stats` and `admin daemon status` all exited 1 with
 * "run `ccmem admin migrate`", while the migration itself requires `ccmem admin daemon stop` first — and `daemon status`
 * was refused too, so the operator could not even see the daemon's state before stopping it.
 *
 * Read-only verbs now open the older store as it is and print a banner naming both versions. Write paths keep the gate.
 */
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const { newestRewritingVersion } = await import('../helpers/frozen-store.mjs');
const NEWEST_REWRITING = await newestRewritingVersion();

/** A store one migration behind the code, in DELETE journal mode so a silent journal-mode write is visible. */
function staleStore(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-stale-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'), CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl') };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], { encoding: 'utf8', env, timeout: 20_000 });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const db = new DatabaseSync(path.join(root, 'global.db'));
  const current = db.prepare('SELECT version FROM schema_meta').get().version;
  // Make the store look one migration behind without undoing a migration (the columns may already exist): the pending
  // plan is what the gate reads, and it only needs a version lower than the latest migration file.
  // Below the newest migration that rewrites data, so memory is off (not read-only) while it is pending.
  db.prepare('UPDATE schema_meta SET version = ?').run(Math.min(current, NEWEST_REWRITING) - 1);
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();
  const journalMode = () => {
    const copy = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
    try { return copy.prepare('PRAGMA journal_mode').get().journal_mode; } finally { copy.close(); }
  };
  return { cli, journalMode, root };
}

test('the read-only verbs answer on a store one migration behind, and say so (#593)', (t) => {
  const { cli } = staleStore(t);
  for (const args of [['stats'], ['list'], ['admin', 'diagnose'], ['admin', 'daemon', 'status']]) {
    const out = cli(...args);
    assert.equal(out.status, 0, `${args.join(' ')} must answer on a stale store; stderr: ${out.stderr}`);
    const both = `${out.stdout}${out.stderr}`;
    assert.match(both, /read-only view/, `${args.join(' ')} must say the view is read-only`);
    assert.match(both, /code expects \d+/, `${args.join(' ')} must name the schema the code expects`);
  }
});

test('a write verb keeps the gate, and names the two-step way forward (#593)', (t) => {
  const { cli } = staleStore(t);
  const out = cli('forget', '1');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /schema migration required/);
  // Criterion 2: both steps in order, not just the one that then refuses for a second reason.
  assert.match(out.stderr, /the ccmem daemon applies it when it moves onto the new code \(`ccmem admin daemon restart` does it now/);
  assert.match(out.stderr, /read-only/);
});

test('a read-only view changes nothing it refuses: a DELETE-mode store stays DELETE (#593)', (t) => {
  const { cli, journalMode } = staleStore(t);
  assert.equal(journalMode(), 'delete', 'the fixture starts in DELETE mode');
  assert.equal(cli('stats').status, 0);
  assert.equal(journalMode(), 'delete', 'opening read-only must not switch the journal mode');
});

// #593 (the remaining half): with a migration pending, the SessionStart hook injected nothing and said so only on
// stderr, which Claude Code does not show the person -- memory was silently off. The hook output now carries a
// top-level systemMessage the person sees, naming the two steps; the session still starts (exit 0, empty context).
test('a SessionStart hook on a store one migration behind tells the person, and the session still starts (#593)', (t) => {
  const { root } = staleStore(t);
  const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1' };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  const out = spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'hook.mjs'), 'session-start'], {
    encoding: 'utf8', env, timeout: 20_000, input: JSON.stringify({ session_id: 'stale-1', cwd: root, transcript_path: path.join(root, 'none.jsonl') })
  });
  assert.equal(out.status, 0, out.stderr);
  const payload = JSON.parse(out.stdout);
  // mutation: drop the systemMessage -> red
  assert.match(payload.systemMessage ?? '', /ccmem: memory is off for this session.*schema migration required.*the ccmem daemon applies it when it moves onto the new code \(`ccmem admin daemon restart` does it now/);
  assert.equal(payload.hookSpecificOutput?.additionalContext ?? '', '');
});

// #593 remainder: Codex renders a hook's top-level systemMessage too (its hook output wire carries the field), so a Codex
// session is told as well, instead of starting with memory silently off.
test('a Codex SessionStart hook on the same store tells the person too (#593)', (t) => {
  const { root } = staleStore(t);
  const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1' };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  const out = spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'hook.mjs'), 'session-start', '--agent', 'codex'], {
    encoding: 'utf8', env, timeout: 20_000, input: JSON.stringify({ session_id: 'stale-2', cwd: root })
  });
  assert.equal(out.status, 0, out.stderr);
  const payload = JSON.parse(out.stdout);
  // mutation: restore the claude-code-only condition in migrationNotice -> red
  assert.match(payload.systemMessage ?? '', /ccmem: memory is off for this session.*schema migration required/);
  assert.equal(payload.hookSpecificOutput?.additionalContext ?? '', '');
});

// #593: on an older store the daemon refuses to start, and said so only on one stderr line in daemon.err.log. `daemon
// status` printed a bare "not running", which reads like a crash; it now names the refusal and the way forward.
test('daemon status on a store one migration behind says the daemon refuses to start until migrated (#593)', (t) => {
  const { cli } = staleStore(t);
  const out = cli('admin', 'daemon', 'status');
  assert.equal(out.status, 0, out.stderr);
  // mutation: drop pending_migration from the status result -> red
  assert.match(out.stdout, /daemon not running; the schema is behind the code \(\d+ → \d+\): the ccmem daemon applies it when it moves onto the new code/);
});
