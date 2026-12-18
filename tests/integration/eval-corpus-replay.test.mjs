import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1 (R1.1, R1.4, MUST 1), criteria 3, 4, 5. The two
// arms must differ ONLY in fts.mode (everything else is the frozen owner config), a replay must never run on the
// production root or on a bundle whose files changed, and a memory extracted from the prompt's own conversation must
// never reach the judge (it is near-trivially found by every arm and would inflate both).
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-replay-'));
const sourceRoot = path.join(base, 'source');
mkdirSync(sourceRoot);
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = sourceRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(base, { recursive: true, force: true }));

// A configured provider makes the semantic path (and the cosine floor) apply; its endpoint is unreachable on purpose.
const embedding = { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small', openai_dim: 3 };
writeFileSync(path.join(sourceRoot, 'config.json'), JSON.stringify({ embedding }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { buildSnapshot, sha256File } = await import('../../scripts/analysis/eval-corpus/snapshot.mjs');
const { replayBundle } = await import('../../scripts/analysis/eval-corpus/replay.mjs');

const SIG = currentEmbeddingSig(getProvider(loadConfig()), loadConfig());
// The floor is what makes AND drop a lexical-only match that OR's rescue keeps.
writeFileSync(path.join(sourceRoot, 'config.json'), JSON.stringify({ embedding, retrieval: { min_cosine_by_signature: { [SIG]: 0.6 } } }));
const PROJECT = 'github.com/o/app';
const ids = {};
const db = openDb();
const add = (name, content, vector, session = null, projectKey = PROJECT) => {
  insertMemory(db, { cwd: base, content, type: 'fact', scope: 'project', projectKey, embedSync: false });
  ids[name] = Number(db.prepare('SELECT id FROM memories WHERE content = ?').get(content).id);
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ?, session_id = ? WHERE id = ?').run(vecToBlob(new Float32Array(vector)), SIG, session, ids[name]);
};
add('semantic', 'Unrelated wording but the same meaning as the question.', [1, 0, 0]);
add('lexical', 'Release tagging needs a green main before the version bump.', [0, 0, 1]);
add('leak', 'Checklist written while answering this very prompt about release tagging.', [0.95, 0.31, 0], 'sess-1');
for (let i = 0; i < 12; i += 1) add(`filler${i}`, `Filler note number ${i} about gardening ${'abcdefghijkl'[i]}${i} soil.`, [0, 1, 0]);
add('aBest', 'The primary reference for distributed deployment.', [1, 0, 0], null, 'mixed');
add('gold', '共和国 uses Apache here.', [0.8, 0.6, 0], 'mixed-self', 'mixed');
add('oneTerm', 'Apache runs.', [0, 0, 1], null, 'mixed');
add('floor', '共和国 uses Apache here?', [0, 0, 1], null, 'mixed');
// Pinned rows rank first, so this would displace the gold hit if B disabled the floor.
db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(ids.floor);
add('otherScope', '共和国 uses Apache here!', [1, 0, 0], null, 'other');
add('hello', '你好世界', [1, 0, 0], null, 'empty');
db.close();
const asOf = Date.now();

const bundleDir = path.join(base, 'bundle');
const built = buildSnapshot({ sourceDbPath: path.join(sourceRoot, 'global.db'), sourceConfigPath: path.join(sourceRoot, 'config.json'), bundleDir, asOf });
const manifest = () => ({
  version: 2, signature: SIG, schemaVersion: built.schemaVersion,
  files: { 'snapshot.db': sha256File(built.snapshotPath), 'config.json': sha256File(built.configPath) }
});
const cases = [{ id: 'c1', prompt: 'release tagging quokka', projectKey: PROJECT, sessionId: 'sess-1', vector: [1, 0, 0] }];

const freshRoot = (name) => {
  const root = path.join(base, name);
  mkdirSync(root);
  process.env.CCMEM_DATA_ROOT = root;
  return root;
};

test('B differs from A only by the mode, and the same-session row is excluded from both differences', async () => {
  const [row] = await replayBundle({ bundleDir, manifest: manifest(), cases, dataRoot: freshRoot('r1') });
  assert.equal(row.k, 6);
  assert.ok(row.A.includes(ids.semantic) && row.B.includes(ids.semantic), 'the cosine match is common to both arms');
  assert.ok(!row.A.includes(ids.lexical), 'AND drops the lexical-only row below the floor');
  assert.ok(row.B.includes(ids.lexical), "OR's rescue keeps it");
  assert.deepEqual(row.onlyB, [ids.lexical]);
  assert.deepEqual(row.onlyA, []);
  assert.deepEqual(row.excluded, [ids.leak], 'the memory saved by the prompt\'s own session is excluded');
});

// 2026-12-18 default-switch eval (#696/#700): a bundle built for one consumer replays that consumer's shipped default
// (A) against its opt-in candidate (B), not AND-vs-OR.
test('the hook pair replays the default read against replacement recall, both without the stable rows', async () => {
  // The fixture's whole store fits the 4 KiB stable section, so both arms deliver nothing beyond it.
  const [stable] = await replayBundle({ bundleDir, manifest: { ...manifest(), asOf, arms: 'hook-replacement' }, cases, dataRoot: freshRoot('pair-hook-stable') });
  assert.deepEqual([stable.A, stable.B, stable.pathB], [[], [], 'applicable-replacement']);
  // Without a stable section the per-prompt rows show.
  const noCache = path.join(base, 'bundle-no-cache');
  mkdirSync(noCache);
  copyFileSync(built.snapshotPath, path.join(noCache, 'snapshot.db'));
  copyFileSync(built.configPath, path.join(noCache, 'config.json'));
  const scratch = new DatabaseSync(path.join(noCache, 'snapshot.db'));
  scratch.exec('DELETE FROM injection_cache');
  scratch.close();
  const files = { 'snapshot.db': sha256File(path.join(noCache, 'snapshot.db')), 'config.json': sha256File(path.join(noCache, 'config.json')) };
  const [row] = await replayBundle({ bundleDir: noCache, manifest: { ...manifest(), files, asOf, arms: 'hook-replacement' }, cases, dataRoot: freshRoot('pair-hook') });
  assert.ok(row.A.includes(ids.semantic) && !row.A.includes(ids.lexical), 'A is the default hook read: cosine floor on');
  assert.ok(row.B.includes(ids.lexical) && !row.B.includes(ids.semantic), 'B matches the words of the one prose line');
});

test('the orca pair replays every visible row in Orca order against the ranked task export', async () => {
  const goal = [{ ...cases[0], id: 'g1', sessionId: null }];
  const [row] = await replayBundle({ bundleDir, manifest: { ...manifest(), asOf, arms: 'orca-ranked' }, cases: goal, dataRoot: freshRoot('pair-orca') });
  assert.equal(row.pathA, 'orca-run-memory-v1');
  assert.equal(row.pathB, 'orca-task-memory-v1');
  assert.equal(row.A.length, 15, 'the default bundle does not depend on the goal: every visible project row fits');
  assert.ok(row.B.length > 0 && row.B.length <= 6 && row.B.includes(ids.lexical) && !row.B.includes(ids.semantic));
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), arms: 'nope' }, cases: goal, dataRoot: freshRoot('pair-bad') }), /E_EVAL_BUNDLE: unknown arm pair/);
});

test('a replay on the production root is refused by name', async () => {
  const prod = path.join(process.env.HOME, '.claude', 'ccmem');
  process.env.CCMEM_DATA_ROOT = prod;
  await assert.rejects(replayBundle({ bundleDir, manifest: manifest(), cases, dataRoot: prod }), /E_EVAL_DATA_ROOT/);
});

test('a snapshot changed after the manifest was written is refused by name', async () => {
  const frozen = manifest();
  const copyDir = path.join(base, 'bundle-copy');
  mkdirSync(copyDir);
  writeFileSync(path.join(copyDir, 'snapshot.db'), readFileSync(built.snapshotPath));
  writeFileSync(path.join(copyDir, 'config.json'), readFileSync(built.configPath));
  appendFileSync(path.join(copyDir, 'snapshot.db'), Buffer.from([0]));
  await assert.rejects(replayBundle({ bundleDir: copyDir, manifest: frozen, cases, dataRoot: freshRoot('r2') }), /E_EVAL_BUNDLE: snapshot\.db sha256/);
});

test('a snapshot from a newer schema, or vectors under another signature, are refused by name', async () => {
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), schemaVersion: 999 }, cases, dataRoot: freshRoot('r3') }), /E_EVAL_BUNDLE: snapshot schema 999/);
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), signature: 'ollama:other:7' }, cases, dataRoot: freshRoot('r4') }), /E_EVAL_VECTOR_SIGNATURE/);
});

const gap2Args = ['replay', '--name', 'fixture', '--experiment', 'gap2-segmented-and'];
const many = Array.from({ length: 21 }, (_, i) => `term${i}`);
const gap2Cases = [
  { id: 'mixed', prompt: '中华人民共和国，Apache，Go', projectKey: 'mixed' },
  { id: 'empty', prompt: '你好世界', projectKey: 'empty' },
  { id: 'early', prompt: '中', projectKey: 'empty' },
  { id: 'latin', prompt: 'release C++', projectKey: PROJECT },
  { id: 'cap', prompt: `中 𐐨𐐩 ${many[0]} ${many.join(' ')}`, projectKey: 'other' }
].map((entry) => ({ ...entry, vector: [1, 0, 0] }));

function fixture(t, edit = () => {}, input = gap2Cases) {
  const root = mkdtempSync(path.join(base, 'gap2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const evalRoot = path.join(root, 'eval');
  const dir = path.join(evalRoot, 'fixture');
  for (const folder of [home, tmp, dir]) mkdirSync(folder, { recursive: true });
  const file = (name) => path.join(dir, name);
  copyFileSync(built.snapshotPath, file('snapshot.db'));
  const config = JSON.parse(readFileSync(built.configPath, 'utf8'));
  config.inject = { max_per_prompt: 1 };
  const rows = structuredClone(input);
  const mf = { ...manifest(), dimension: 3 };
  const options = { config, rows, mf, file };
  edit(options);
  writeFileSync(file('config.json'), JSON.stringify(config));
  writeFileSync(file('cases.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  for (const name of ['snapshot.db', 'config.json', 'cases.jsonl']) mf.files[name] = sha256File(file(name));
  const writeManifest = () => writeFileSync(file('manifest.json'), JSON.stringify(mf));
  writeManifest();
  return { root, home, tmp, evalRoot, dir, file, mf, writeManifest };
}

const cliUrl = new URL('../../scripts/analysis/eval-corpus.mjs', import.meta.url);
const providers = {
  'openai': 'openaiEmbedding', 'jina': 'jinaEmbedding', 'ollama': 'ollamaEmbedding', 'transformers-local': 'transformersLocal'
};
const providerImports = Object.entries(providers).map(([file, name]) =>
  `import { ${name} } from ${JSON.stringify(new URL(`../../scripts/lib/embedding/${file}.mjs`, import.meta.url).href)};`).join('\n');
const guard = `
  import fs from 'node:fs';
  import child from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  import { DatabaseSync } from 'node:sqlite';
  ${providerImports}
  const log = (event) => fs.appendFileSync(process.env.GAP2_DIAGNOSTICS, JSON.stringify(event) + '\\n');
  const forbidden = (name) => () => { log({ forbidden: name }); throw Error(name + ' is forbidden in replay'); };
  for (const [name, provider] of Object.entries({ ${Object.values(providers).join(', ')} })) {
    provider.load = forbidden(name + '.load');
    provider.embed = forbidden(name + '.embed');
    const apply = provider.applyConfig;
    provider.applyConfig = function (...args) {
      log({ provider: name });
      return apply.apply(this, args);
    };
  }
  globalThis.fetch = forbidden('fetch');
  child.spawn = forbidden('spawn');
  child.spawnSync = forbidden('spawnSync');
  const read = fs.readFileSync;
  const open = fs.openSync;
  const close = fs.closeSync;
  const opened = new Map();
  fs.openSync = (file, ...args) => { const fd = open(file, ...args); opened.set(fd, file); return fd; };
  fs.closeSync = (fd) => { opened.delete(fd); return close(fd); };
  fs.readFileSync = (file, ...args) => {
    if (file === process.env.CCMEM_CONFIG_PATH && typeof file === 'string') return forbidden('inherited-config')();
    const input = opened.get(file) ?? file;
    if (typeof input === 'string' && input.startsWith(process.env.CCMEM_EVAL_DIR + '/')) log({ inputRead: true });
    const bytes = read(file, ...args);
    if (process.env.GAP2_SWAP_CASES === input && typeof input === 'string') {
      fs.writeFileSync(input, '{ bad replacement', { flag: 'w' });
      log({ replaced: true });
    }
    return bytes;
  };
  const scratch = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => { log({ scratch: args[0] }); return scratch(...args); };
  syncBuiltinESMExports();
  if (process.env.GAP2_WITHOUT_ICU === '1') Intl.Segmenter = undefined;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    if (sql.includes('WHERE memories_fts MATCH ? LIMIT 1')) {
      const get = stmt.get.bind(stmt);
      stmt.get = (...args) => { log({ probe: args }); if (process.env.GAP2_PROBE_FAIL === '1') throw Error('unusable MATCH'); return get(...args); };
    }
    if (sql.includes('bm25(memories_fts)')) {
      const all = stmt.all.bind(stmt);
      stmt.all = (...args) => { const rows = all(...args); log({ match: args, ids: rows.map((r) => r.id) }); return rows; };
    }
    if (sql.includes('SELECT id, embedding') && sql.includes('embedding_sig = ?')) log({ scoring: true });
    return stmt;
  };`;

function run(f, args = gap2Args, env = {}) {
  const log = path.join(f.root, 'trace.jsonl');
  writeFileSync(path.join(f.home, 'sentinel-config.json'), 'not a ccmem config');
  writeFileSync(log, '');
  const result = spawnSync(process.execPath, ['--experimental-sqlite', `--import=data:text/javascript,${encodeURIComponent(guard)}`, cliUrl.pathname, ...args], {
    env: { ...process.env, HOME: f.home, TMPDIR: f.tmp, CCMEM_EVAL_DIR: f.evalRoot, CCMEM_DATA_ROOT: path.join(f.home, 'sentinel'),
      CCMEM_CONFIG_PATH: path.join(f.home, 'sentinel-config.json'), GAP2_DIAGNOSTICS: log, ...env }, encoding: 'utf8', timeout: 10_000
  });
  assert.ifError(result.error);
  const trace = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.deepEqual(trace.filter((event) => event.forbidden), [], 'no provider I/O or judge even if a failure was swallowed');
  return { ...result, trace };
}

const reject = (result, message, { beforeScratch = false } = {}) => {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
  assert.ok(!result.trace.some((event) => event.scoring), 'refuse before the first case');
  if (beforeScratch) assert.deepEqual(result.trace, []);
};

test('named GAP 2 refuses ambiguous selectors and escaping inputs before touching scratch', (t) => {
  const f = fixture(t);
  for (const args of [gap2Args.slice(0, -1), [...gap2Args.slice(0, -1), 'bad'], [...gap2Args, ...gap2Args.slice(3)],
    [...gap2Args.slice(0, 3), '--experiment=gap2-segmented-and', 'gap2-segmented-and'],
    ['judge', '--name', 'fixture', '--experiments', 'gap2-segmented-and'],
    ['judge', '--name', 'fixture', '--n', '--experiment', 'gap2-segmented-and'],
    ['replay', '--name', '--experimental-fixture', '--experiment'], ['judge', ...gap2Args.slice(1)], ['build', ...gap2Args.slice(1)]]) {
    reject(run(f, args), /E_EVAL_EXPERIMENT/, { beforeScratch: true });
  }
  reject(run(f, gap2Args, { CCMEM_EVAL_DIR: '' }), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
  for (const name of ['.', '..', '../fixture']) {
    reject(run(f, ['replay', '--name', name, ...gap2Args.slice(3)]), /E_EVAL_BUNDLE/, { beforeScratch: true });
  }
  const privateStore = path.join(f.home, '.claude', 'ccmem');
  mkdirSync(privateStore, { recursive: true });
  const privateAlias = path.join(f.root, 'private-alias');
  symlinkSync(privateStore, privateAlias);
  reject(run(f, gap2Args, { TMPDIR: privateAlias }), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
  reject(run(f, gap2Args, { CCMEM_DATA_ROOT: f.dir }), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
  const escape = path.join(f.evalRoot, 'escape');
  symlinkSync(f.root, escape);
  reject(run(f, ['replay', '--name', 'escape', ...gap2Args.slice(3)]), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
  linkSync(f.file('snapshot.db'), path.join(f.root, 'db-alias'));
  reject(run(f), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
  const symlink = fixture(t);
  const target = path.join(symlink.root, 'outside');
  copyFileSync(symlink.file('snapshot.db'), target);
  rmSync(symlink.file('snapshot.db'));
  symlinkSync(target, symlink.file('snapshot.db'));
  reject(run(symlink), /E_EVAL_DATA_ROOT/, { beforeScratch: true });
});

test('experiment-like legacy argument values are not selectors', (t) => {
  for (const name of ['--experimental-fixture', '--experiment']) {
    const f = fixture(t, ({ config }) => { config.inject.max_per_prompt = 6; }, cases);
    renameSync(f.dir, path.join(f.evalRoot, name));
    const replay = run(f, ['replay', '--name', name, '--experimental-legacy-flag']);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).rowsToJudge, 1);
    const dryRun = run(f, ['judge', '--model', '--experimental-fixture', '--name', name, '--dry-run']);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.equal(JSON.parse(dryRun.stdout).callsNeeded, 2);
  }
});

test('named GAP 2 refuses a different DB provider before resolving any provider identity', (t) => {
  const override = (file, value) => {
    const db = new DatabaseSync(file('snapshot.db'));
    db.prepare('INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, 0)').run('embedding.active_provider', value);
    db.close();
  };
  const mismatch = fixture(t, ({ config, mf, file }) => {
    override(file, 'ollama');
    Object.assign(config.embedding, { ollama_model: 'fixture-only', ollama_dim: 3 });
    // Before the guard, getProvider chose Ollama but currentEmbeddingSig used the JSON provider name.
    mf.signature = 'openai:fixture-only:3';
    config.retrieval.min_cosine_by_signature[mf.signature] = 0.6;
  });
  const denied = run(mismatch);
  reject(denied, /E_EVAL_VECTOR_SIGNATURE:.*active provider.*frozen config/);
  assert.deepEqual(denied.trace.filter((event) => event.provider), [], 'refuse before provider selection');

  const same = fixture(t, ({ file }) => override(file, 'openai'));
  const allowed = run(same);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(allowed.trace.some((event) => event.provider === 'openaiEmbedding'));
});

test('named GAP 2 validates the whole frozen input before scoring', (t) => {
  for (const file of ['snapshot.db', 'config.json', 'cases.jsonl']) {
    for (const value of [undefined, '0'.repeat(64)]) {
      const f = fixture(t);
      f.mf.files[file] = value;
      f.writeManifest();
      reject(run(f), /E_EVAL_BUNDLE/);
    }
  }
  for (const [mutate, error] of [
    [({ mf }) => { mf.schemaVersion -= 1; }, /E_EVAL_BUNDLE/],
    [({ file }) => { const db = new DatabaseSync(file('snapshot.db')); db.exec('UPDATE schema_meta SET version = 1'); db.close(); }, /E_EVAL_BUNDLE/],
    [({ file }) => { const db = new DatabaseSync(file('snapshot.db')); db.exec('DROP TABLE memories_fts; CREATE VIRTUAL TABLE memories_fts USING fts5(content)'); db.close(); }, /E_EVAL_BUNDLE/],
    [({ mf }) => { mf.signature = ''; }, /E_EVAL_VECTOR_SIGNATURE/],
    [({ mf, config }) => { mf.signature = null; config.embedding.enabled = false; }, /E_EVAL_VECTOR_SIGNATURE/],
    [({ mf }) => { mf.dimension = 2; }, /E_EVAL_VECTOR_SIGNATURE/],
    [({ config }) => { config.inject.max_per_prompt = 0; }, /E_EVAL_BUNDLE/],
    [({ config }) => { delete config.retrieval.min_cosine_by_signature[SIG]; }, /E_EVAL_BUNDLE/],
    [({ rows }) => { rows.at(-1).id = rows[0].id; }, /E_EVAL_BUNDLE/],
    [({ rows }) => { rows.at(-1).id = 4; }, /E_EVAL_BUNDLE/],
    [({ rows }) => { rows.at(-1).prompt = false; }, /E_EVAL_BUNDLE/],
    [({ rows }) => { rows.at(-1).projectKey = null; }, /E_EVAL_BUNDLE/],
    ...[undefined, [1, 0], [0, 0, 0], [1e-46, 0, 0], [1e39, 0, 0], ['1', 0, 0], [Infinity, 0, 0]].map((vector) =>
      [({ rows }) => { rows.at(-1).vector = vector; }, /E_EVAL_BUNDLE/])
  ]) reject(run(fixture(t, mutate)), error);
  // The normal retrieval's signature check is after its early return; preflight still must refuse.
  reject(run(fixture(t, ({ mf }) => { mf.signature = 'openai:other:3'; }, [gap2Cases[2]])), /E_EVAL_VECTOR_SIGNATURE/);
  reject(run(fixture(t), gap2Args, { GAP2_WITHOUT_ICU: '1' }), /E_EVAL_EXPERIMENT/);
  reject(run(fixture(t), gap2Args, { CCMEM_DISABLE_FTS5: '1' }), /E_EVAL_BUNDLE/);
  reject(run(fixture(t), gap2Args, { GAP2_PROBE_FAIL: '1' }), /E_EVAL_BUNDLE: unusable MATCH/);
  reject(run(fixture(t, ({ file }) => {
    const db = new DatabaseSync(file('snapshot.db'));
    db.exec('UPDATE memories SET expires_at = 9999999999999');
    db.close();
  })), /E_EVAL_BUNDLE:.*expiration/);
});

test('named GAP 2 changes only bound MATCH while keeping empty, early and control pairs', (t) => {
  const f = fixture(t);
  f.mf.files['../../never-open-this'] = 'not-a-hash';
  f.writeManifest();
  for (const name of ['replay.jsonl', 'labels.jsonl', 'report.json']) writeFileSync(f.file(name), 'legacy bytes');
  const frozen = Object.keys(f.mf.files).slice(0, 3);
  const before = frozen.map((name) => sha256File(f.file(name)));
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.experiment, 'gap2-segmented-and');
  assert.deepEqual(output.rows.map(({ id, bucket, pathA, pathB }) => [id, bucket, pathA, pathB]), [
    ['mixed', 'han-eligible', 'A', 'A'], ['empty', 'han-empty', 'A', 'A'], ['early', 'han-empty', null, null],
    ['latin', 'non-han', 'A', 'A'], ['cap', 'han-eligible', 'A', 'A']
  ]);
  const [mixed, empty, early, latin] = output.rows;
  assert.deepEqual([mixed.A, mixed.B, mixed.onlyA, mixed.onlyB], [[ids.aBest], [ids.gold], [ids.aBest], [ids.gold]]);
  assert.deepEqual(empty.B, [ids.hello]);
  assert.deepEqual([early.A, early.B], [[], []]);
  assert.deepEqual(latin.A, latin.B);
  const matches = result.trace.filter((e) => e.match);
  assert.deepEqual(matches.map((m) => m.match[0]), [
    '"中华人民共和国，apache，go"', '"共和国" "apache"', '"你好世界"', '"release" "c++"', '"release" "c++"',
    '"𐐨𐐩" "term0" "term0" "term1" "term2" "term3" "term4" "term5" "term6" "term7" "term8" "term9" "term10" "term11" "term12" "term13" "term14" "term15" "term16" "term17"',
    many.slice(0, 20).map((term) => `"${term}"`).join(' ')
  ]);
  assert.deepEqual(matches[1].ids.toSorted(), [ids.gold, ids.floor].toSorted());
  assert.equal(output.buckets['han-empty'].cases, 2);
  assert.equal(output.buckets['han-empty'].noEligible, 2);
  assert.deepEqual(output.buckets['han-empty'].paths.B, { A: 1, early: 1 });
  assert.equal(existsSync(path.join(f.home, 'sentinel')), false, 'inherited data root is not used');
  assert.equal(output.buckets['han-eligible'].membershipChanged, 1);
  assert.deepEqual(frozen.map((name) => sha256File(f.file(name))), before);
  for (const name of ['replay.jsonl', 'labels.jsonl', 'report.json']) assert.equal(readFileSync(f.file(name), 'utf8'), 'legacy bytes');
});

test('legacy replay CLI retains pre-experiment stdout and artifact bytes', (t) => {
  const f = fixture(t, ({ config }) => { config.inject.max_per_prompt = 6; }, cases);
  const result = run(f, gap2Args.slice(0, 3));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify({ cases: 1, differing: 1, rowsToJudge: 1, excludedRows: 1, paths: { A: { A: 1 }, B: { A: 1 } } }, null, 2) + '\n');
  assert.equal(readFileSync(f.file('replay.jsonl'), 'utf8'), JSON.stringify({ id: 'c1', k: 6, A: [ids.semantic, ids.leak], pathA: 'A', B: [ids.lexical, ids.semantic, ids.leak], pathB: 'A', excluded: [ids.leak], onlyA: [], onlyB: [ids.lexical] }) + '\n');
});


test('order-only churn is not pooled and a same-session changed hit is excluded', (t) => {
  const [mixed] = gap2Cases;
  const rank = fixture(t, ({ config }) => { config.inject.max_per_prompt = 2; }, [mixed]);
  const reordered = run(rank);
  assert.equal(reordered.status, 0, reordered.stderr);
  const summary = JSON.parse(reordered.stdout);
  const [row] = summary.rows;
  assert.deepEqual([row.A, row.B, row.onlyA, row.onlyB], [[ids.aBest, ids.gold], [ids.gold, ids.aBest], [], []]);
  assert.equal(summary.buckets['han-eligible'].orderOnlyChanged, 1);
  assert.equal(summary.buckets['han-eligible'].membershipChanged, 0);

  const self = fixture(t, () => {}, [{ ...mixed, sessionId: 'mixed-self' }]);
  const excluded = run(self);
  assert.equal(excluded.status, 0, excluded.stderr);
  const [selfRow] = JSON.parse(excluded.stdout).rows;
  assert.deepEqual([selfRow.B, selfRow.onlyB, selfRow.excluded], [[ids.gold], [], [ids.gold]]);
});

test('AND query option cannot replace OR or leak into an unfrozen call', async () => {
  const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
  process.env.CCMEM_DATA_ROOT = sourceRoot;
  const config = loadConfig();
  const db = openDb();
  const prepare = db.prepare.bind(db);
  const bound = [];
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (sql.includes('bm25(memories_fts)')) {
      const all = stmt.all.bind(stmt);
      stmt.all = (...args) => { bound.push(args[0]); return all(...args); };
    }
    return stmt;
  };
  try {
    await retrieveMemories(db, cases[0].prompt, PROJECT, {
      ...config, retrieval: { ...config.retrieval, fts: { ...config.retrieval.fts, mode: 'or' } }
    }, { queryVec: new Float32Array(cases[0].vector), queryVecSig: SIG, evalAndFtsQuery: '' });
    await retrieveMemories(db, cases[0].prompt, PROJECT, {
      ...config, embedding: { ...config.embedding, enabled: false }
    }, { evalAndFtsQuery: '' });
    assert.deepEqual(bound, ['"release" OR "tagging" OR "quokka"', '"release" "tagging" "quokka"']);
  } finally {
    db.close();
  }
});


test('named GAP 2 scores the exact captured and hashed cases bytes', (t) => {
  const f = fixture(t);
  const result = run(f, gap2Args, { GAP2_SWAP_CASES: realpathSync(f.file('cases.jsonl')) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.trace.filter((event) => event.replaced), [{ replaced: true }]);
  assert.deepEqual(JSON.parse(result.stdout).rows.map((row) => row.id), gap2Cases.map((row) => row.id));
});
