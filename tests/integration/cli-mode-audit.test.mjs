import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbBytes, frozenStore, isolatedEnv } from '../helpers/frozen-store.mjs';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-cli-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');

function run(root, ...args) {
  const out = spawnSync(NODE, ['--no-warnings', CLI, ...args], {
    cwd: REPO_ROOT, env: isolatedEnv(root), encoding: 'utf8', timeout: 20_000
  });
  assert.ifError(out.error);
  return out;
}

test('cli mode queries and updates the stored mode', () => {
  for (const mode of ['shadow', 'off', 'active']) {
    const set = run(dataRoot, 'mode', mode);
    assert.equal(set.status, 0, set.stderr);
    assert.equal(set.stdout, `ccmem: mode=${mode}\n`);
    const read = run(dataRoot, 'mode');
    assert.equal(read.status, 0, read.stderr);
    assert.equal(read.stdout, set.stdout);
  }
});

test('mode query and an audit miss on a missing root create nothing', () => {
  const root = path.join(dataRoot, 'missing');
  const mode = run(root, 'mode');
  assert.equal(mode.status, 0, mode.stderr);
  assert.equal(mode.stdout, 'ccmem: mode=active\n');
  assert.equal(existsSync(root), false);
  const audit = run(root, 'audit', 'show', '1', '--json');
  assert.equal(audit.status, 2, audit.stderr);
  assert.match(audit.stderr, /audit.*1.*not found/);
  assert.deepEqual(JSON.parse(audit.stdout), { status: 'not_found', error: 'audit row 1 not found', id: 1 });
  assert.equal(existsSync(root), false);
});

test('audit show preserves its row JSON and reports unknown IDs in both modes without writes', (t) => {
  const ts = 12345;
  let id;
  const { root } = frozenStore(t, { seed: (db) => {
    id = Number(db.prepare('INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, ?, ?, ?)')
      .run(ts, 'save', '[1]', '{"ok":true}').lastInsertRowid);
  } });
  const before = dbBytes(root);
  for (const flags of [[], ['--json']]) {
    const found = run(root, 'audit', 'show', String(id), ...flags);
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout), { id, ts, action: 'save', affected_ids: '[1]', details: '{"ok":true}' });
    const absent = run(root, 'audit', 'show', '999999', ...flags);
    assert.equal(absent.status, 2, absent.stderr);
    assert.match(absent.stderr, /audit.*999999.*not found/);
    if (flags.length) assert.equal(JSON.parse(absent.stdout).status, 'not_found');
    else assert.equal(absent.stdout, '');
    assert.deepEqual(dbBytes(root), before);
  }
});

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));
