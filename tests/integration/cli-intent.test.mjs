import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { dbBytes, frozenStore, isolatedEnv } from '../helpers/frozen-store.mjs';

const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function run(root, argv) {
  const out = spawnSync(process.execPath, ['--no-warnings', CLI, ...argv], {
    cwd: path.dirname(root), env: isolatedEnv(root), encoding: 'utf8', timeout: 20_000
  });
  assert.ifError(out.error);
  return out;
}

function assertRefused(root, argv, name) {
  const out = run(root, argv);
  assert.equal(out.status, 64, `${argv.join(' ')}\n${out.stdout}${out.stderr}`);
  assert.match(out.stderr, name);
  assert.equal(out.stdout, '');
}

const cases = [
  [['save', ''], /content/],
  [['save', '   '], /content/],
  [['save', 'body', '--expires'], /--expires/],
  [['save', 'body', '--unknown'], /--unknown/],
  [['save', 'body', '--replaces'], /--replaces/],
  [['save', 'body', '--replaces', '0'], /--replaces/],
  [['import'], /import/],
  [['import', 'a', 'b'], /import/],
  [['import', '--unknown'], /--unknown/],
  [['export', '--json', '--scope'], /--scope/],
  [['export', '--scope', '--json'], /--scope/],
  [['export', '--scope', 'everywhere'], /--scope/],
  [['export', '--scope', 'all', '--scope', 'global'], /--scope/],
  [['export', 'surplus'], /export.*surplus/],
  [['list', '--limit'], /--limit/],
  [['list', '--limit', '1.5'], /--limit/],
  [['list', '--json', '--offset', '0x10'], /--offset/],
  [['list', '--offset', '9007199254740992'], /--offset/],
  [['list', '--scope', 'everywhere'], /--scope/],
  [['list', '--unknown'], /--unknown/],
  [['list', '--never-injected', '--days', '0'], /--days/],
  [['list', '--quarantined', '--scope', 'project'], /--scope/],
  [['list', '--quarantined', '--offset', '0'], /--offset/],
  [['list', '--never-injected', '--scope', 'all'], /--scope/],
  [['list', '--never-injected', '--offset', '1'], /--offset/],
  [['list', 'query', '--scope', 'global'], /--scope/],
  [['list', 'query', '--json', '--scope', 'all'], /--scope/],
  [['mode', 'inactive'], /mode.*inactive/],
  [['mode', 'shadow', 'surplus'], /mode.*surplus/],
  [['audit', 'show'], /audit show.*id/i],
  [['audit', 'show', '1e2'], /audit show.*id/i],
  [['audit', 'show', '9007199254740992'], /audit show.*id/i],
  [['audit', 'show', '1', '2'], /audit show.*2/],
  [['admin', 'diagnose', '--cost', '--days'], /--days/],
  [['admin', 'diagnose', '--feedback', '--days', '1.5'], /--days/],
  [['admin', 'diagnose', '--feedback', '--cost'], /--feedback|--cost/],
  [['admin', 'diagnose', '--cost', '--unknown'], /--unknown/],
  [['admin', 'release', 'build', '--label'], /--label/],
  [['admin', 'release', 'build', '--label', ''], /--label/],
  [['admin', 'release', 'build', '--unknown'], /--unknown/],
  [['admin', 'release', 'build', '--json'], /--json/],
  [['admin', 'release', 'list', 'surplus'], /release list.*surplus/],
  [['admin', 'release', 'show', '../outside'], /release show.*id/i],
  [['admin', 'release', 'use', '--restart'], /release use.*id/i],
  [['admin', 'release', 'rollback', '--verify'], /--verify/]
];

for (const [argv, name] of cases) {
  test(`${argv.join(' ')} refuses on a missing root without creating it`, (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), 'ccmem-intent-'));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const root = path.join(parent, 'missing');
    assertRefused(root, argv, name);
    assert.equal(existsSync(root), false);
  });
}

test('invalid CLI arguments leave an existing store and release directory untouched', (t) => {
  const { root } = frozenStore(t);
  const before = dbBytes(root);
  for (const [argv, name] of cases) {
    assertRefused(root, argv, name);
    assert.deepEqual(dbBytes(root), before, argv.join(' '));
    assert.equal(existsSync(path.join(root, 'releases')), false, argv.join(' '));
    const db = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', argv.join(' '));
    } finally {
      db.close();
    }
  }
});
