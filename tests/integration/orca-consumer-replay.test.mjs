import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../../scripts/analysis/eval-corpus/orca-consumer.mjs', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const asOf = 1_795_000_000_000;
const goodWireId = 2;

function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-orca-offline-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const fixtures = path.join(root, 'fixtures');
  const bundle = path.join(fixtures, 'small');
  for (const dir of [source, fixtures, bundle]) mkdirSync(dir, { mode: 0o700 });
  const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: source, CCMEM_EVAL_DIR: fixtures, HOME: root, TMPDIR: root };
  delete env.CCMEM_CONFIG_PATH;
  const dbModule = new URL('../../scripts/lib/db.mjs', import.meta.url).href;
  const saveModule = new URL('../../scripts/lib/cmd/save.mjs', import.meta.url).href;
  const seeded = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    const { openDb, getSchemaVersion } = await import(${JSON.stringify(dbModule)});
    const { insertMemory } = await import(${JSON.stringify(saveModule)});
    const db = openDb();
    insertMemory(db, { cwd: process.env.HOME, content: 'QUOKKA_SCOPE_821 is a global rule', type: 'fact', scope: 'global', embedSync: false });
    insertMemory(db, { cwd: process.env.HOME, content: 'QUOKKA_SCOPE_821 is a project fact', type: 'fact', scope: 'project', projectKey: 'repo', embedSync: false });
    db.exec('UPDATE memories SET pinned=id=1, created_at=${asOf}-2+id, updated_at=${asOf}-2+id');
    process.stdout.write(String(getSchemaVersion(db)));
    db.close();
  `], { env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const snapshot = readFileSync(path.join(source, 'global.db'));
  const cases = [{ id: 'first', projectKey: 'repo', prompt: 'QUOKKA_SCOPE_821' }, { id: 'second', projectKey: 'repo', prompt: 'zxcvbnm' }]
    .map((row) => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(path.join(bundle, 'snapshot.db'), snapshot, { mode: 0o600 });
  writeFileSync(path.join(bundle, 'cases.jsonl'), cases, { mode: 0o600 });
  writeFileSync(path.join(bundle, 'replay.jsonl'), 'preserve this historical result\n', { mode: 0o600 });
  const manifest = { schema: 'ccmem-orca-consumer-input-v1', schemaVersion: Number(seeded.stdout), asOf,
    files: { 'snapshot.db': digest(snapshot), 'cases.jsonl': digest(cases) } };
  writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  const inventory = () => readdirSync(bundle).map((name) => {
    const file = path.join(bundle, name);
    return [name, statSync(file).mode, digest(readFileSync(file))];
  });
  const worker = (mode) => {
    const file = path.join(root, `${mode}.mjs`);
    writeFileSync(file, `
      import { createInterface } from 'node:readline';
      import assert from 'node:assert/strict';
      const lines = createInterface({ input:process.stdin });
      const print = v => process.stdout.write(JSON.stringify(v)+'\\n');
      print({schema:'orca-memory-evaluator-v1',revision:'sha256:'+'a'.repeat(64)});
      assert.equal(process.env.CCMEM_DATA_ROOT, undefined);
      for await (const line of lines) {
        const req = JSON.parse(line);
        assert.equal(req.export.kind,'stdout');
        const bytes = Buffer.from(req.export.base64,'base64');
        assert.equal(bytes.at(-1),10);
        const data = JSON.parse(bytes);
        assert.equal(data.exported_at,${asOf});
        assert.equal(data.project_key,'repo');
        const ids = data.memories.filter(x => x.scope === 'project').map(x => x.id);
        if (!req.ranked) assert(!('goal' in req));
        if (!req.ranked || req.goal === 'QUOKKA_SCOPE_821') assert(data.memories.some(r => r.scope === 'global'));
        const id = req.id + (${JSON.stringify(mode)} === 'wrong' ? 1 : 0);
        print(ids.length ? {id,ids,state:'delivered',bytes:36,tokens:9} : {id,ids,state:'none',reason:'none-selected',bytes:0,tokens:0});
      }
      if (${JSON.stringify(mode)} === 'late-failure') process.exitCode=12;
    `, { mode: 0o600 });
    return file;
  };
  const run = (artifact) => spawnSync(process.execPath, [entry, '--name', 'small', '--orca-evaluator', artifact], { env, encoding: 'utf8', timeout: 15000 });
  return { bundle, inventory, worker, run };
}

test('the frozen Orca lane supplies real exports, reuses the default project arm, and does not rewrite history', (t) => {
  const fixture = world(t);
  const baseline = fixture.inventory();
  const answer = fixture.run(fixture.worker('success'));
  assert.equal(answer.status, 0, answer.stderr);
  const result = JSON.parse(answer.stdout);
  assert.equal(result.schema, 'ccmem-orca-consumer-replay-v1');
  assert.equal(result.asOf, asOf);
  assert.deepEqual(result.counts, { defaultExports: 1, rankedExports: 2, workers: 1 });
  assert.deepEqual(result.rows.map((row) => [row.id, row.A.ids, row.B.ids, row.B.reason ?? null]), [
    ['first', [goodWireId], [goodWireId], null], ['second', [goodWireId], [], 'none-selected'],
  ]);
  const repeated = fixture.run(fixture.worker('success'));
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).rowsSha256, result.rowsSha256);
  assert.deepEqual(fixture.inventory(), baseline);
});

test('a corrupted snapshot, wrong request id or final worker failure cannot publish a replay', (t) => {
  const fixture = world(t);
  const baseline = fixture.inventory();
  for (const kind of ['wrong', 'late-failure']) {
    const failed = fixture.run(fixture.worker(kind));
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(failed.stdout, '');
    assert.match(failed.stderr, /E_EVAL_ORCA_WORKER/);
    assert.deepEqual(fixture.inventory(), baseline);
  }
  const altered = new DatabaseSync(path.join(fixture.bundle, 'snapshot.db'));
  try { altered.exec('PRAGMA user_version=777'); } finally { altered.close(); }
  const damaged = fixture.inventory();
  const failed = fixture.run(fixture.worker('success'));
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /E_EVAL_BUNDLE.*snapshot.db/);
  assert.equal(failed.stdout, '');
  assert.deepEqual(fixture.inventory(), damaged);
});

test('a verified but non-maintained FTS snapshot fails before a worker can represent it as empty', (t) => {
  const fixture = world(t);
  const file = path.join(fixture.bundle, 'snapshot.db');
  const db = new DatabaseSync(file);
  try { db.exec('DROP TABLE memories_fts'); } finally { db.close(); }
  const manifestPath = path.join(fixture.bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  manifest.files['snapshot.db'] = digest(readFileSync(file));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const baseline = fixture.inventory();
  const answer = fixture.run(fixture.worker('success'));
  assert.equal(answer.status, 1, answer.stderr);
  assert.equal(answer.stdout, '');
  assert.match(answer.stderr, /E_EVAL_BUNDLE.*FTS/);
  assert.deepEqual(fixture.inventory(), baseline);
});

test('the ranked CLI encoder preserves the independent transport boundary for a trailing LF', async () => {
  const { encodeTaskMemoryExport } = await import('../../scripts/lib/cmd/export.mjs');
  const pad = 512 * 1024 - Buffer.byteLength(JSON.stringify({ text: '' }));
  const frame = encodeTaskMemoryExport({ text: 'x'.repeat(pad) });
  assert.equal(Buffer.byteLength(frame), 512 * 1024 + 1);
  assert.equal(frame.at(-1), '\n');
  assert.equal(encodeTaskMemoryExport({ text: 'x'.repeat(pad + 1) }), null);
  assert.equal(encodeTaskMemoryExport(null), null);
});

test('an export SQLite integer failure is an arm result on the real evaluator, not a failed worker', { skip: !process.env.CCMEM_TEST_ORCA_EVALUATOR }, (t) => {
  const fixture = world(t);
  const file = path.join(fixture.bundle, 'snapshot.db');
  const db = new DatabaseSync(file);
  try { db.exec('UPDATE memories SET id=9007199254740992 WHERE id=2'); } finally { db.close(); }
  const manifestPath = path.join(fixture.bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  manifest.files['snapshot.db'] = digest(readFileSync(file));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const answer = fixture.run(process.env.CCMEM_TEST_ORCA_EVALUATOR);
  assert.equal(answer.status, 0, answer.stderr);
  const result = JSON.parse(answer.stdout);
  assert.deepEqual(result.rows.map(row => [row.A.state, row.A.reason]), [['error', 'ccmem-failed:1'], ['error', 'ccmem-failed:1']]);
  assert.equal(result.rows[1].B.reason, 'none-selected');
});

test('actual pinned Orca artifact keeps the project hit and excludes the pinned global', { skip: !process.env.CCMEM_TEST_ORCA_EVALUATOR }, (t) => {
  const fixture = world(t);
  const answer = fixture.run(process.env.CCMEM_TEST_ORCA_EVALUATOR);
  assert.equal(answer.status, 0, answer.stderr);
  const result = JSON.parse(answer.stdout);
  assert.deepEqual(result.rows.map((row) => [row.A.ids, row.B.ids, row.B.reason ?? null]), [
    [[goodWireId], [goodWireId], null], [[goodWireId], [], 'none-selected'],
  ]);
});
