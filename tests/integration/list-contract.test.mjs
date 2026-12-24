import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from '../helpers/frozen-store.mjs';

const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const dataRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'ccmem-list-scope-')));
const env = isolatedEnv(dataRoot);
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { resolveProjectKey } = await import('../../scripts/lib/project-key.mjs');

test.before(async () => {
  const db = openDb();
  try {
    const cwd = dataRoot;
    await insertMemory(db, { cwd, content: 'scope alpha global', scope: 'global', originAgent: 'codex', embedSync: false });
    await insertMemory(db, { cwd, content: 'scope beta own', pinned: 1, embedSync: false });
    await insertMemory(db, { cwd, content: 'scope gamma other', projectKey: 'list-other/repo', embedSync: false });
    const quarantined = await insertMemory(db, { cwd, content: 'scope quarantine other', projectKey: 'list-other/repo', embedSync: false });
    db.prepare("UPDATE memories SET decay_status = 'quarantine', quarantined_at = ? WHERE id = ?").run(Date.now(), quarantined.id);
    const now = Date.now();
    db.prepare('UPDATE memories SET updated_at = ? + id, last_touched_at = ? - id').run(now, now);
  } finally {
    db.close();
  }
});

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

function cli(...args) {
  const out = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd: dataRoot, env, encoding: 'utf8', timeout: 20000 });
  assert.ifError(out.error);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

function textIds(...args) {
  return [...cli('list', ...args).matchAll(/^\[m(\d+)\]/gm)].map((match) => Number(match[1]));
}

function jsonList(...args) {
  return JSON.parse(cli('list', '--json', ...args));
}

function jsonIds(payload) {
  return payload.memories.map(({ id }) => id);
}

test('ordinary list uses the same project default and explicit scopes in both formats', () => {
  for (const [flags, expected] of [
    [[], [2, 1]],
    [['--scope', 'project'], [2, 1]],
    [['--scope', 'global'], [1]],
    [['--scope', 'all'], [2, 3, 1]]
  ]) {
    const json = jsonList(...flags);
    assert.deepEqual(jsonIds(json), expected, `json ${flags.join(' ')}`);
    assert.deepEqual(textIds(...flags), jsonIds(json), `text ${flags.join(' ')}`);
  }
});

test('ordinary text and JSON page one order and preserve their row contracts', () => {
  const args = ['--scope', 'all', '--limit', '1', '--offset', '2'];
  const text = cli('list', ...args);
  assert.match(text, /^\[m1\].*origin_agent=codex$/m);
  assert.equal(text.trim().split('\n').length, 2, 'one row and the count');
  assert.match(text, /^ccmem: 3-3 of 3$/m);
  const payload = jsonList(...args);
  assert.deepEqual(Object.keys(payload).sort(), ['memories', 'project_key', 'query', 'scope', 'total', 'version']);
  assert.equal(payload.version, 1);
  assert.equal(payload.total, 3);
  assert.equal(payload.project_key, resolveProjectKey(dataRoot));
  assert.deepEqual(jsonIds(payload), [1]);
  assert.deepEqual(Object.keys(payload.memories[0]).sort(),
    ['content', 'created_at', 'id', 'pinned', 'project_key', 'scope', 'score', 'source', 'tags', 'trust_score', 'type', 'updated_at']);
  assert.equal(payload.memories[0].score, null);
});

test('list query pages matching current-project and global hits in the same order', () => {
  const query = ['scope', '--scope', 'project'];
  const expected = [2, 1];
  assert.deepEqual(jsonIds(jsonList(...query)), expected);
  assert.deepEqual(textIds(...query), expected);
  const page = [...query, '--offset', '1', '--limit', '1'];
  assert.deepEqual(jsonIds(jsonList(...page)), expected.slice(1));
  assert.deepEqual(textIds(...page), expected.slice(1));
});

test('diagnostic lists retain their cross-project queries', () => {
  assert.match(cli('list', '--quarantined'), /\nccmem: 1-1 of 1\n$/);
  assert.match(cli('list', '--never-injected', '--limit', '2'), /\nccmem: 1-2 of 3\n$/);
  assert.deepEqual(textIds('--quarantined'), [4]);
  assert.deepEqual(textIds('--never-injected'), [1, 2, 3]);
});

// Tester #803: a diagnostic list ignored every one of these and answered with the full list, exit 0.
test('a flag the chosen list cannot use is refused, not ignored', () => {
  for (const [args, message] of [
    [['scope', '--quarantined'], /--quarantined does not accept a query/],
    [['scope', '--never-injected'], /--never-injected does not accept a query/],
    [['--quarantined', '--never-injected'], /--quarantined does not accept --never-injected/],
    [['--quarantined', '--days', '7'], /--quarantined does not accept --days/],
    [['--quarantined', '--score'], /--quarantined does not accept --score/],
    [['--never-injected', '--score'], /--never-injected does not accept --score/],
    [['--never-injected', '--scope', 'all'], /--never-injected does not accept --scope/],
    [['--quarantined', '--offset', '1'], /--quarantined does not accept --offset/],
    [['--quarantined', '--json'], /--quarantined does not accept --json/],
    [['--days', '7'], /--days needs --never-injected/],
    [['--score'], /--score needs a query/]
  ]) {
    const out = spawnSync(process.execPath, ['--no-warnings', CLI, 'list', ...args], { cwd: dataRoot, env, encoding: 'utf8', timeout: 20000 });
    assert.equal(out.status, 64, `${args.join(' ')}: ${out.stdout}${out.stderr}`);
    const json = args.includes('--json');
    assert.match(json ? JSON.parse(out.stdout).error : out.stderr, message, args.join(' '));
    if (!json) assert.equal(out.stdout, '', args.join(' '));
  }
  assert.deepEqual(textIds('--never-injected', '--days', '7'), [1, 2, 3]);
});

test('legacy export without scope returns all rows, and Orca fallback scopes remain disjoint', () => {
  const projectKey = jsonList().project_key;
  const all = JSON.parse(cli('export')).memories;
  assert.deepEqual(all.map(({ id }) => id), [1, 2, 3]);
  const project = JSON.parse(cli('export', '--json', '--scope', 'project')).memories;
  const global = JSON.parse(cli('export', '--json', '--scope', 'global')).memories;
  assert.deepEqual(project.map(({ id, scope, project_key }) => [id, scope, project_key]), [[2, 'project', projectKey]]);
  assert.deepEqual(global.map(({ id, scope, project_key }) => [id, scope, project_key]), [[1, 'global', null]]);
});
