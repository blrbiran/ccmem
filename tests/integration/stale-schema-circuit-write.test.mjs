import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * #593 follow-up: the CLI lets a fixed list of verbs open a store one migration behind, on the promise that they only
 * read. `admin diagnose` was on the list with every argument, and `admin diagnose --embedding-circuit open|close` writes
 * config_kv -- so the read-only view wrote to the old schema. Those two sub-options now take the blocking path every
 * write takes: refused, with the two-step way forward. `--embedding-circuit status` (and plain diagnose) still answer.
 */
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));

function staleStore(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-stale-circuit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'), CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl') };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], { encoding: 'utf8', env, timeout: 20_000 });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const dbPath = path.join(root, 'global.db');
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE schema_meta SET version = version - 1').run();
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();
  const hash = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  const circuitRows = () => {
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    try { return probe.prepare(`SELECT COUNT(*) AS n FROM config_kv WHERE key LIKE 'embedding.circuit%'`).get().n; } finally { probe.close(); }
  };
  return { cli, hash, circuitRows };
}

for (const verb of ['open', 'close']) {
  test(`admin diagnose --embedding-circuit ${verb} on a store one migration behind is refused and writes nothing (#593)`, (t) => {
    const { cli, hash, circuitRows } = staleStore(t);
    const before = hash();
    const out = cli('admin', 'diagnose', '--embedding-circuit', verb);
    // mutation: drop the circuit line from isReadOnlyVerb -> exit 0 and (for open) a config_kv row on the old schema, red
    assert.equal(out.status, 1, `must be refused; stdout: ${out.stdout}`);
    assert.match(out.stderr, /schema migration required.*the ccmem daemon applies it when it moves onto the new code \(`ccmem admin daemon restart` does it now/);
    assert.equal(circuitRows(), 0);
    assert.equal(hash(), before, 'the store is untouched');
  });
}

test('admin diagnose --embedding-circuit status still answers read-only on the same store (#593)', (t) => {
  const { cli, hash } = staleStore(t);
  const before = hash();
  const out = cli('admin', 'diagnose', '--embedding-circuit', 'status');
  assert.equal(out.status, 0, out.stderr);
  assert.match(`${out.stdout}${out.stderr}`, /read-only view/);
  assert.equal(hash(), before);
});
