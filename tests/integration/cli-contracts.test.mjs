import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-23-cli-command-table §A4, R3, R6: what callers outside this repository rely on (Orca starts every `orca-*`,
 * `export`, `list --json` and `show --json` call below by exactly these argument lists and maps the exit codes). Written
 * against the CLI as it was before the command table, so a change here is a change of contract, not of implementation.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-contracts-'));
const root = path.join(dir, 'store');
const missing = path.join(dir, 'missing');
const project = path.join(dir, 'project');
mkdirSync(project);
test.after(() => rmSync(dir, { recursive: true, force: true }));

function run(argv, { input = '', dataRoot = root } = {}) {
  const env = isolatedEnv(dataRoot, {
    HOME: path.join(dir, 'home'), CODEX_HOME: path.join(dir, 'codex'), CCMEM_OMP_AGENT_DIR: path.join(dir, 'omp'),
    CCMEM_PI_AGENT_DIR: path.join(dir, 'pi'), CCMEM_PLUGIN_LINK: path.join(dir, 'claude', 'plugins', 'ccmem'),
    CCMEM_BIN_LINK: path.join(dir, 'bin-ccmem'), CCMEM_EVAL_DIR: path.join(dir, 'eval')
  });
  const out = spawnSync(process.execPath, ['--no-warnings', CLI, ...argv], { cwd: project, env, encoding: 'utf8', input, timeout: 30_000 });
  assert.ifError(out.error);
  return out;
}

function ok(argv, options) {
  const out = run(argv, options);
  assert.equal(out.status, 0, `${argv.join(' ')}\n${out.stderr}`);
  return out.stdout;
}

const memoryId = /#(\d+)/.exec(ok(['save', 'Deploys go through the blue pipeline']))[1];
ok(['save', 'Prefer concise answers', '--global']);

test('the probe: top-level help exits 0, names orca-outcome and creates nothing (R6)', () => {
  for (const argv of [[], ['--help'], ['-h'], ['help']]) {
    const out = run(argv, { dataRoot: missing });
    assert.equal(out.status, 0);
    assert.match(out.stdout, /^Usage: ccmem <command> \[options\]/);
    assert.match(out.stdout, /orca-outcome/);
  }
  assert.equal(existsSync(missing), false);
});

test('orca-outcome: help 0, bare and unknown 64, upsert and list', () => {
  assert.match(ok(['orca-outcome', '--help'], { dataRoot: missing }), /orca-outcome/);
  assert.equal(run(['orca-outcome'], { dataRoot: missing }).status, 64);
  assert.equal(run(['orca-outcome', 'frobnicate'], { dataRoot: missing }).status, 64);
  assert.equal(existsSync(missing), false);

  const body = { version: 1, runId: 'run-1', taskId: 't', attempt: 1, outcome: 'succeeded', abandoned: false, memoryIds: [Number(memoryId)], observedAt: 1798000000000 };
  assert.equal(JSON.parse(ok(['orca-outcome', 'upsert'], { input: JSON.stringify(body) })).state, 'recorded');
  const refused = run(['orca-outcome', 'upsert'], { input: 'not json' });
  assert.equal(refused.status, 64);
  assert.match(refused.stderr, /^ccmem: orca-outcome: /);
  assert.equal(refused.stdout, '');
  assert.equal(JSON.parse(ok(['orca-outcome', 'list', '--json', '--since', '2020-01-01'])).rows.length, 1);
  assert.match(ok(['orca-outcome', 'list']), /^run run-1 project=/);
});

test('orca-correction: bare and unknown 64, upsert and withdraw answer one JSON object', () => {
  assert.equal(run(['orca-correction'], { dataRoot: missing }).status, 64);
  assert.equal(run(['orca-correction', 'frobnicate'], { dataRoot: missing }).status, 64);
  assert.equal(existsSync(missing), false);
  const input = JSON.stringify({ version: 1, id: 'c-1', content: 'Use pnpm, not npm, in this repository' });
  assert.equal(typeof JSON.parse(ok(['orca-correction', 'upsert'], { input })), 'object');
  assert.equal(typeof JSON.parse(ok(['orca-correction', 'withdraw'], { input: JSON.stringify({ version: 1, id: 'c-1' }) })), 'object');
  const refused = run(['orca-correction', 'upsert'], { input: '{}' });
  assert.equal(refused.status, 64);
  assert.match(refused.stderr, /^ccmem: orca-correction: /);
});

test('export --current-for-run: fixed texts and exits, in any flag order', () => {
  for (const argv of [['--json', '--current-for-run'], ['--current-for-run', '--json']]) {
    assert.equal(JSON.parse(ok(['export', ...argv])).version, 'orca-run-memory-v1');
  }
  assert.equal(run(['export', '--json', '--current-for-run'], { dataRoot: missing }).status, 1);
  for (const extra of [[], ['--json', '--scope', 'all'], ['--json', '--json'], ['--json', '--bogus'], ['--json', 'surplus']]) {
    const out = run(['export', '--current-for-run', ...extra], { dataRoot: missing });
    assert.deepEqual([out.status, out.stdout, out.stderr], [2, '', 'usage: ccmem export --json --current-for-run\n'], extra.join(' '));
  }
  const ranked = ['export', '--json', '--current-for-run', '--query-stdin'];
  assert.equal(JSON.parse(ok(ranked, { input: 'blue pipeline deploys' })).version, 'orca-task-memory-v1');
  for (const [argv, input] of [[ranked, ''], [ranked, 'a\0b'], [['export', '--query-stdin'], 'q'], [['export', '--json', '--query-stdin'], 'q'], [[...ranked, '--bogus'], 'q'], [[...ranked, '--json'], 'q']]) {
    const out = run(argv, { input, dataRoot: missing });
    assert.deepEqual([out.status, out.stdout, out.stderr], [2, '', 'ccmem: ccmem-task-query-invalid\n'], argv.join(' '));
  }
  const unavailable = run(ranked, { input: 'q', dataRoot: missing });
  assert.deepEqual([unavailable.status, unavailable.stdout, unavailable.stderr], [1, '', 'ccmem: ccmem-task-memory-unavailable\n']);
  assert.equal(existsSync(missing), false);
});

test('the JSON reads Orca parses: export --scope, list and show', () => {
  for (const scope of ['global', 'project', 'all']) {
    assert.ok(JSON.parse(ok(['export', '--json', '--scope', scope])).memories.length >= 1, scope);
  }
  const page = JSON.parse(ok(['list', '--json', '--limit', '1', '--offset', '1']));
  assert.equal(page.memories.length, 1);
  assert.equal(page.total, 2);
  const found = JSON.parse(ok(['list', 'blue pipeline', '--json', '--limit', '5', '--offset', '0']));
  assert.equal(found.memories[0].id, Number(memoryId));
  const shown = JSON.parse(ok(['show', memoryId, '--json']));
  assert.equal(shown.version, 1);
  assert.equal(shown.memory.id, Number(memoryId));
  assert.equal(run(['show', '99999999']).status, 2);
  // Spec R4, R5: Orca reads exactly exit 2 as "no such memory"; exit 1 would be a 502 there.
  const absent = run(['show', '99999999', '--json']);
  assert.equal(absent.status, 2);
  const { status, error, id } = JSON.parse(absent.stdout);
  assert.deepEqual([status, id], ['not_found', 99999999]);
  assert.match(error, /may be archived or belong to another project/);
  assert.equal(absent.stderr, `ccmem: ${error}\n`);
});

test('an optional value and `--` read as documented (R2)', () => {
  const bare = JSON.parse(ok(['admin', 'diagnose', '--embedding-circuit', '--json']));
  assert.deepEqual(bare, JSON.parse(ok(['admin', 'diagnose', '--embedding-circuit', 'status', '--json'])));
  assert.equal(run(['admin', 'diagnose', '--embedding-circuit', 'half']).status, 64);
  assert.match(ok(['save', '--', '--help']), /saved memory/);
  assert.match(ok(['list']), /\| project --help$/m);
});

test('eval hands its arguments to the implementation, whose usage exit is 2 (R3)', () => {
  const usage = 'usage: ccmem eval replay --bundle <synthetic-json> --json\n';
  for (const argv of [[], ['replay'], ['replay', '--help'], ['bogus', '--json'], ['replay', '--json', '--bundle', 'x']]) {
    const out = run(['eval', ...argv], { dataRoot: missing });
    assert.deepEqual([out.status, out.stdout, out.stderr], [2, '', usage], argv.join(' '));
  }
  assert.equal(ok(['eval', '--help'], { dataRoot: missing }), usage.replace('usage: ', ''));
  const corpus = run(['eval', 'report', '--name', '../outside'], { dataRoot: missing });
  assert.equal(corpus.status, 1);
  assert.match(corpus.stderr, /ccmem eval-corpus: usage: --name <bundle>/);
  assert.equal(existsSync(missing), false);
});

test('install and uninstall refuse an unknown target with 64; llm approve without a terminal is 77', () => {
  for (const argv of [['install', 'vim'], ['uninstall'], ['uninstall', 'vim'], ['uninstall', 'claude'], ['install', 'claude', '--bin-link']]) {
    assert.equal(run(argv, { dataRoot: missing }).status, 64, argv.join(' '));
  }
  const refused = run(['admin', 'llm', 'approve'], { dataRoot: missing });
  assert.equal(refused.status, 77);
  assert.match(refused.stderr, /refusing to approve a backend switch without a terminal/);
  assert.equal(existsSync(missing), false);
});

test('spellings accepted before the command table still work', () => {
  const accepted = [
    ['pin', `m${memoryId}`], ['pin', '--remove', memoryId], ['save', '--global', '--', '-dash body'], ['list', '--score', 'blue', 'pipeline'],
    ['mode', '--', 'active'], ['admin', '--', 'daemon', 'status'], ['admin', 'daemon', 'status', '--json'],
    ['admin', 'diagnose', '--embedding-circuit'], ['admin', 'diagnose', '--embedding-circuit', '--json'], ['admin', 'diagnose', '--embedding-circuit', 'status'],
    ['admin', 'diagnose', '--context-history', '--days', '3'], ['admin', 'diagnose', '--key', '--json'], ['admin', 'diagnose', '--migrations'],
    ['admin', 'cron', 'list', '--verbose'], ['admin', 'cron', 'list', '--issues'],
    ['admin', 'cron', 'list', '--history', '--task', 'daily_maintenance'], ['admin', 'cron', 'list', '--task', 'daily_maintenance', '--history', '3', '--verbose'],
    ['admin', 'repair-legacy-schema', '--table', 'tasks', '--table', 'memory_feedback', '--json'],
    ['admin', 'tasks-prune', '--failed-days', '30', '--success-days', '90'], ['admin', 'migrate', '--dry-run', '--json'],
    ['admin', 'recall-report', '--days', '3', '--top', '5', '--by-agent', '--json'], ['admin', 'llm', 'status'], ['admin', 'semantic', 'status'],
    ['resurrect', '--quarantined', '--all'], ['resurrect', '--alerts', '--limit', '3'], ['stats', '--buckets', '--json'],
    ['admin', 'release', 'list', '--json'], ['admin', 'db-stats', '--json'], ['admin', 'store', 'backup']
  ];
  for (const argv of accepted) ok(argv);
});

test('retrieval-check names a bad --corpus or --k, exit 64, and opens no store (tester #783)', () => {
  const dataRoot = path.join(dir, 'untouched');
  const file = (name, text) => { const at = path.join(dir, name); writeFileSync(at, text); return at; };
  for (const [flag, value, said] of [
    ['--corpus', path.join(dir, 'nope.json'), /cannot be read \(ENOENT\)/],
    ['--corpus', file('bad.json', 'not json'), /not valid JSON/],
    ['--corpus', file('object.json', '{}'), /must hold a JSON array/],
    ['--k', 'bogus', /positive safe integer/],
    ['--k', '1,0', /positive safe integer/]
  ]) {
    const out = run(['admin', 'retrieval-check', flag, value], { dataRoot });
    assert.equal(out.status, 64, `${flag} ${value}: ${out.stderr}`);
    assert.match(out.stderr, said);
    assert.doesNotMatch(out.stderr, /admin diagnose/);
  }
  assert.equal(existsSync(path.join(dataRoot, 'global.db')), false);
});
