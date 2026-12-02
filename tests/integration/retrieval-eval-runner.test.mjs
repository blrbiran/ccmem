import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Design: docs/superpowers/specs/2026-11-30-retrieval-evaluation-design.md, acceptance criteria 1-2 and 5. The runner
// must refuse a malformed bundle by name before it scores anything, must score labelled and no-relevant cases the way
// the design defines (unjudged is not irrelevant; undefined denominators are null, not zero), and must run only in an
// isolated data root.
const here = path.dirname(new URL(import.meta.url).pathname);
const script = path.join(here, '../../scripts/analysis/retrieval-eval.mjs');
const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-runner-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const vec = (x, y) => [x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y)), 0];
const bundle = (overrides = {}) => ({
  version: 1,
  signature: 'test:sig:4',
  memories: [
    { id: 'm-backup', content: 'Use sqlite backup before any migration test.', type: 'fact', scope: 'project', vector: vec(1, 0) },
    { id: 'm-release', content: 'Release tagging needs a green main.', type: 'fact', scope: 'project', vector: vec(0.2, 0.1) },
    { id: 'm-maybe', content: 'Maybe the daemon should restart on schema change.', type: 'fact', scope: 'project', vector: vec(0.3, 0.2) }
  ],
  cases: [
    { id: 'c-backup', prompt: 'migration backup', vector: vec(1, 0), relevant: ['m-backup'], uncertain: ['m-maybe'] },
    { id: 'c-none', prompt: 'unrelated quokka marmalade', vector: vec(0, 1), relevant: [] }
  ],
  ...overrides
});

const run = (payload, { extraArgs = [], dataRoot } = {}) => {
  const file = path.join(dir, `bundle-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(payload));
  const env = { ...process.env, NODE_OPTIONS: '--no-warnings' };
  if (dataRoot === undefined) delete env.CCMEM_DATA_ROOT;
  else env.CCMEM_DATA_ROOT = dataRoot;
  const result = spawnSync(process.execPath, ['--experimental-sqlite', script, '--bundle', file, '--json', ...extraArgs], { encoding: 'utf8', env });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

test('a bundle whose case names a memory the snapshot does not hold is refused by name', () => {
  const { code, err } = run(bundle({ cases: [{ id: 'c1', prompt: 'x', vector: vec(1, 0), relevant: ['m-missing'] }] }));
  assert.equal(code, 1);
  assert.match(err, /E_EVAL_BUNDLE.*m-missing/);
});

test('a vector with the wrong dimension is refused before scoring', () => {
  const { code, err } = run(bundle({ memories: [{ id: 'm1', content: 'x', vector: [1, 0, 0] }], cases: [{ id: 'c1', prompt: 'x', vector: vec(1, 0) }] }));
  assert.equal(code, 1);
  assert.match(err, /E_EVAL_BUNDLE.*dims/);
});

test('a run against the production-shaped data root is refused', () => {
  const { code, err } = run(bundle(), { dataRoot: `${process.env.HOME}/.claude/ccmem` });
  assert.equal(code, 1);
  assert.match(err, /E_EVAL_DATA_ROOT/);
});

test('a labelled case and a no-relevant case are scored as the design says', () => {
  const root = mkdtempSync(path.join(dir, 'root-'));
  const { code, out, err } = run(bundle(), { dataRoot: root });
  assert.equal(code, 0, err);
  const report = JSON.parse(out);
  const byId = Object.fromEntries(report.cases.map((row) => [row.id, row]));
  // The backup memory is at cosine 1.0 to the query; recall over its single relevant item must be 1.
  assert.equal(byId['c-backup'].recall, 1);
  assert.equal(byId['c-backup'].hits, 1);
  // "Unjudged is not irrelevant": the uncertain row may be returned without lowering recall.
  assert.ok(byId['c-backup'].precision !== null);
  // The no-relevant case reports what it returned, not a recall; a returned row is a false positive.
  assert.equal(byId['c-none'].kind, 'no-relevant');
  assert.equal(typeof byId['c-none'].falsePositives, 'number');
  assert.equal(byId['c-none'].recall, undefined, 'a no-relevant case has no recall denominator');
  assert.equal(report.bundle.signature, 'test:sig:4');
  assert.match(report.bundle.sha256, /^[0-9a-f]{64}$/);
});

test('the same bundle and configuration produce the same scores (determinism)', () => {
  const rootA = mkdtempSync(path.join(dir, 'root-a-'));
  const rootB = mkdtempSync(path.join(dir, 'root-b-'));
  const first = JSON.parse(run(bundle(), { dataRoot: rootA }).out);
  const second = JSON.parse(run(bundle(), { dataRoot: rootB }).out);
  assert.deepEqual(first.aggregate, second.aggregate);
  assert.deepEqual(first.cases.map((row) => [row.id, row.hits, row.recall]), second.cases.map((row) => [row.id, row.hits, row.recall]));
});
// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1, criterion 2. The run's before/after listing of
// its own root is the only evidence that it wrote there and nowhere else; a listing that is always empty (the old
// `require` in an ESM file, swallowed by its try) proves nothing.
test('the run lists what it wrote into its own data root', () => {
  const root = mkdtempSync(path.join(dir, 'root-tree-'));
  const { code, out, err } = run(bundle(), { dataRoot: root });
  assert.equal(code, 0, err);
  const report = JSON.parse(out);
  assert.ok(report.dataRootAfter > report.dataRootBefore, `expected the store files to be listed, got ${report.dataRootBefore} -> ${report.dataRootAfter}`);
});

// Revision 1, MUST 1: the configuration a run scores under is the bundle's, frozen; whatever config file the caller's
// environment points at must not leak in (an owner's shell exporting CCMEM_CONFIG_PATH would otherwise silently change
// the provider, the floor or the mode the bundle is being judged on).
test('an inherited CCMEM_CONFIG_PATH is never read', () => {
  const root = mkdtempSync(path.join(dir, 'root-cfg-'));
  const broken = path.join(dir, 'broken-config.json');
  writeFileSync(broken, '{ not json');
  const file = path.join(dir, 'bundle-cfg.json');
  writeFileSync(file, JSON.stringify(bundle()));
  const env = { ...process.env, NODE_OPTIONS: '--no-warnings', CCMEM_DATA_ROOT: root, CCMEM_CONFIG_PATH: broken };
  const result = spawnSync(process.execPath, ['--experimental-sqlite', script, '--bundle', file, '--json'], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const baseline = JSON.parse(run(bundle(), { dataRoot: mkdtempSync(path.join(dir, 'root-cfg-b-')) }).out);
  assert.deepEqual(JSON.parse(result.stdout).aggregate, baseline.aggregate);
});
