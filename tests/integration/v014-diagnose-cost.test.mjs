import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-diagcost-'));
const diagnoseCwd = mkdtempSync(path.join(tmpdir(), 'ccmem-diagcost-cwd-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const env = {
  ...process.env,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot
};
delete env.CCMEM_CONFIG_PATH;

const NODE = process.execPath;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');

const { daemonCostFile } = await import('../../scripts/lib/metrics.mjs');

function runCost(extraArgs = []) {
  return execFileSync(NODE, [CLI, 'admin', '--', 'diagnose', '--cost', ...extraArgs], {
    cwd: diagnoseCwd,
    env,
    encoding: 'utf8'
  });
}

function row(over) {
  return {
    ts: Date.now(),
    task_type: 'weekly_synthesis',
    output_format: 'json',
    queue_wait_ms: 5,
    wall_clock_ms: 1000,
    exit_code: 0,
    timed_out: false,
    input_tokens: 100,
    output_tokens: 10,
    total_cost_usd: 0.001,
    ...over
  };
}

function seed(rows) {
  const body = rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  writeFileSync(daemonCostFile(), body, 'utf8');
}

// (a) no file at all
test('diagnose --cost: no daemon-cost.jsonl on disk yet', () => {
  rmSync(daemonCostFile(), { force: true });
  const out = runCost();
  assert.match(out, /no daemon-cost data yet/);
  assert.match(out, /not found/);
});

// (b) a file whose rows are all outside the window
test('diagnose --cost: rows exist but none fall inside the window', () => {
  seed([row({ ts: Date.now() - 30 * 86_400_000 })]);
  const out = runCost();
  assert.match(out, /no daemon calls in the trailing 7d/);
  assert.match(out, /1 row\(s\) on disk, all outside the window/);
});

// (c) a populated window
test('diagnose --cost: a populated window prints calls, tokens, and cost', () => {
  seed([row(), row({ input_tokens: 400, output_tokens: 40, total_cost_usd: 0.004 })]);
  const out = runCost();
  assert.match(out, /calls: 2 \(0 unmeasured\)/);
  assert.match(out, /tokens: input=500 output=50/);
  assert.match(out, /total_cost_usd: \$0\.0050/);
});

// (d) unparseable lines present
test('diagnose --cost: unparseable lines are counted and reported, not silently dropped', () => {
  writeFileSync(daemonCostFile(), `${JSON.stringify(row())}\nnot valid json\n`, 'utf8');
  const out = runCost();
  assert.match(out, /1 unparseable line\(s\) skipped/);
  assert.match(out, /calls: 1/);
});

// (e) Finding 1 regression — tokens present, total_cost_usd null. Before the
// fix, the gate keyed off input_tokens alone, so this fell into the "else"
// branch and called null.toFixed(4), crashing the whole subcommand with
// `TypeError: Cannot read properties of null (reading 'toFixed')`.
test('diagnose --cost: a row with tokens but no cost does not crash the printer (Finding 1 regression)', () => {
  seed([row({ input_tokens: 900, output_tokens: 120, total_cost_usd: null })]);
  const out = runCost();
  assert.match(out, /tokens: input=900 output=120/);
  assert.match(out, /total_cost_usd: not measured/);
});

// (e, mirror) Finding 1's silent twin — cost present, tokens absent. Before
// the fix, the same input_tokens==null gate was true, so this printed
// "no measured calls in window (all text-path)" and discarded the one
// number this feature exists to report, without ever throwing.
test('diagnose --cost: a row with cost but no tokens is not silently discarded (Finding 1 regression)', () => {
  seed([row({ input_tokens: null, output_tokens: null, total_cost_usd: 0.0042 })]);
  const out = runCost();
  assert.doesNotMatch(out, /no measured calls/);
  assert.match(out, /tokens: input=not measured output=not measured/);
  assert.match(out, /total_cost_usd: \$0\.0042/);
});

// Finding 2 — unmeasured_calls previously keyed off output_format === 'text'
// only. JSON-path calls that time out carry the exact same all-null tokens
// and must count as unmeasured too, and a failed-call count must be visible
// so a week of nothing but timeouts doesn't read as healthy.
test('diagnose --cost: json-path timeouts count as unmeasured and as failed, not hidden as healthy', () => {
  seed([
    row({ timed_out: true, exit_code: null, input_tokens: null, output_tokens: null, total_cost_usd: null }),
    row({ timed_out: true, exit_code: null, input_tokens: null, output_tokens: null, total_cost_usd: null }),
    row({ timed_out: true, exit_code: null, input_tokens: null, output_tokens: null, total_cost_usd: null })
  ]);
  const out = runCost();
  assert.match(out, /calls: 3 \(3 unmeasured\)/);
  assert.match(out, /failed_calls: 3/);
  assert.match(out, /tokens: input=not measured output=not measured/);
  assert.match(out, /total_cost_usd: not measured/);
});

test('cost JSON distinguishes measured zero from each no-data reason', () => {
  seed([row({ ts: Date.now() - 2 * 86_400_000, total_cost_usd: 0, input_tokens: 0, output_tokens: 0 })]);
  const empty = JSON.parse(runCost(['--json', '--days', '1']));
  assert.equal(empty.status, 'no_data');
  assert.equal(empty.reason, 'outside_window');
  assert.equal(empty.window_days, 1);
  assert.equal(Object.hasOwn(empty, 'calls'), false);
  const available = JSON.parse(runCost(['--json']));
  assert.equal(available.status, 'available');
  assert.equal(available.calls, 1);
  assert.equal(available.total_cost_usd, 0);
  assert.match(runCost(), /total_cost_usd: \$0\.0000/);
  writeFileSync(daemonCostFile(), 'bad json\n');
  const unreadable = JSON.parse(runCost(['--json']));
  assert.equal(unreadable.status, 'no_data');
  assert.equal(unreadable.reason, 'no_parseable_rows');
  assert.equal(unreadable.unparseable_lines, 1);
  rmSync(daemonCostFile());
  assert.equal(JSON.parse(runCost(['--json'])).reason, 'missing_file');
});

test('cost JSON reports usage and read failures without touching a store', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-cost-json-'));
  const root = path.join(dir, 'store');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(NODE, ['--no-warnings', CLI, 'admin', 'diagnose', '--cost', '--json', ...args], {
    cwd: dir, env: { ...env, CCMEM_DATA_ROOT: root }, encoding: 'utf8', timeout: 20_000
  });
  for (const [args, name] of [[['--days'], /--days/], [['--unknown'], /--unknown/]]) {
    const out = run(...args);
    assert.equal(out.status, 64, out.stderr);
    assert.match(JSON.parse(out.stdout).error, name);
    assert.equal(existsSync(root), false);
  }
  mkdirSync(path.join(root, 'daemon-cost.jsonl'), { recursive: true, mode: 0o700 });
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(JSON.parse(failed.stdout).error, /EISDIR/);
  assert.equal(existsSync(path.join(root, 'global.db')), false);
});

test('cost JSON does not open SQLite on an unreadable existing store', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-cost-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'global.db'));
  const out = spawnSync(NODE, ['--no-warnings', CLI, 'admin', 'diagnose', '--cost', '--json'], {
    cwd: dir, env: { ...env, CCMEM_DATA_ROOT: dir }, encoding: 'utf8', timeout: 20_000
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).status, 'no_data');
  assert.equal(JSON.parse(out.stdout).reason, 'missing_file');
  assert.equal(out.stderr, '');
});

test.after(() => {
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(diagnoseCwd, { recursive: true, force: true });
});
