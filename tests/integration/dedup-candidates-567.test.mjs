import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #567: duplicates got through three doors. The daemon's dedup compared a new memory only with the 20 most recently
// touched ones, so a repeat of anything older was stored again; `ccmem save` never looked; and importing the same
// export twice doubled the store. Isolated store, embedding off (the cosine lane gets vectors written directly).
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-dedup-567-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { cmdImport } = await import('../../scripts/lib/cmd/import.mjs');
const { cmdExport } = await import('../../scripts/lib/cmd/export.mjs');
const { dedupCheck } = await import('../../scripts/lib/dedup.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

const CLI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'scripts/cli.mjs');
const PROJECT = 'dedup-567/repo';
const SIG = 'openai:text-embedding-3-small:1536';
const CFG = {
  dedup: { enabled: true, fts_candidate_limit: 20, cosine_candidate_limit: 20, jaccard_threshold: 0.3, trigram_size: 3, cosine_threshold: 0.85 },
  embedding: { enabled: true, provider: 'openai', openai_model: 'text-embedding-3-small', openai_dim: 1536 }
};

function oneHot(index) {
  const vec = new Float32Array(1536);
  vec[index] = 1;
  return vec;
}

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'memories']) db.exec(`DELETE FROM ${table}`);
}

async function seed(db, content, { vec = null, touchedAt = Date.now(), scope = 'project' } = {}) {
  const row = await insertMemory(db, {
    cwd: dataRoot, content, scope, projectKey: scope === 'global' ? null : PROJECT, type: 'fact', embedSync: false,
    lastTouchedAt: touchedAt, ...(vec ? { embeddingBlob: vecToBlob(vec) } : {})
  });
  if (vec) db.prepare('UPDATE memories SET embedding_sig = ? WHERE id = ?').run(SIG, row.id);
  return row.id;
}

// 25 newer, unrelated memories push the old one out of the "20 most recently touched" window.
async function bury(db) {
  for (let i = 0; i < 25; i += 1) {
    await seed(db, `unrelated filler ${i} qwv${i}x plokt${i} zrrm${i}`, { vec: oneHot(100 + i) });
  }
}

test('the daemon dedup finds a lexical repeat of a memory older than the 20 most recent (FTS lane) (#567)', async () => {
  const db = openDb();
  try {
    reset(db);
    const old = await seed(db, 'The release script must run gradle clean before assembleRelease', { touchedAt: Date.now() - 90 * 86_400_000 });
    await bury(db);
    const result = dedupCheck(db, { content: 'The release script must run gradle clean before assembleRelease always', scope: 'project', projectKey: PROJECT }, CFG);
    // mutation: drop the FTS lane from candidateRows -> red (only the 20 recent fillers are compared)
    assert.equal(result.duplicate, true);
    assert.equal(result.existingId, old);
  } finally {
    db.close();
  }
});

test('the daemon dedup finds a paraphrase of an old memory by its vector (cosine top-N lane) (#567)', async () => {
  const db = openDb();
  try {
    reset(db);
    const old = await seed(db, 'wibblejolt henooo blipzork totally separate beta', { vec: oneHot(7), touchedAt: Date.now() - 90 * 86_400_000 });
    await bury(db);
    // Lexically disjoint from the old row, same direction: only the cosine lane can see it.
    const result = dedupCheck(db, { content: 'zzqx flarnorb distinctive alpha', scope: 'project', projectKey: PROJECT, contentVec: oneHot(7) }, CFG);
    // mutation: drop the cosine top-N lane from candidateRows -> red
    assert.equal(result.duplicate, true);
    assert.equal(result.existingId, old);
    assert.equal(result.lane, 'cosine');
  } finally {
    db.close();
  }
});

function cli(...args) {
  const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot };
  delete env.CCMEM_CONFIG_PATH;
  return spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { cwd: dataRoot, env, encoding: 'utf8', timeout: 20_000 });
}

test('ccmem save stores a near-duplicate, names it on stderr and exits 0 (#567)', () => {
  const db = openDb();
  reset(db);
  db.close();
  const first = cli('save', 'Always run the linter before pushing a branch');
  assert.equal(first.status, 0, first.stderr);
  const firstId = Number(/#(\d+)/.exec(first.stdout)[1]);
  const second = cli('save', 'Always run the linter before pushing any branch');
  assert.equal(second.status, 0, second.stderr);
  // mutation: drop the near-duplicate stderr line in commands/save.mjs -> red
  assert.match(second.stderr, new RegExp(`^ccmem: near-duplicate of m${firstId} \\(jaccard 0\\.\\d\\d\\)$`, 'm'));
  const check = openDb();
  try {
    assert.equal(Number(check.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n), 2, 'stored anyway');
  } finally {
    check.close();
  }
  const unrelated = cli('save', 'Postgres vacuum settings live in the ops repository');
  assert.doesNotMatch(unrelated.stderr, /near-duplicate/);
});

test('ccmem save --replaces <id> supersedes the old memory with the new one (#567)', () => {
  const db = openDb();
  reset(db);
  db.close();
  const first = cli('save', 'Deploys go out on Tuesdays');
  const oldId = Number(/#(\d+)/.exec(first.stdout)[1]);
  const second = cli('save', 'Deploys go out on Thursdays', '--replaces', `m${oldId}`);
  assert.equal(second.status, 0, second.stderr);
  const newId = Number(/#(\d+)/.exec(second.stdout)[1]);
  const check = openDb();
  try {
    const old = check.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(oldId);
    // mutation: drop the supersede UPDATE in cmdSave -> red (measured first: later asserts would also catch it)
    assert.deepEqual({ ...old }, { status: 'superseded', superseded_by: newId });
    assert.match(second.stdout, new RegExp(`m${oldId} is superseded by m${newId}`));
    // The replaced memory is no longer live, so its replacement is not reported as nearly repeating it.
    assert.doesNotMatch(second.stderr, /near-duplicate/);
    assert.equal(check.prepare('SELECT content FROM memories WHERE id = ?').get(newId).content, 'Deploys go out on Thursdays');
    assert.ok(check.prepare("SELECT 1 FROM audit_log WHERE action = 'memory_replaced'").get());
  } finally {
    check.close();
  }
  const refused = cli('save', 'Something else', '--replaces', String(oldId));
  assert.equal(refused.status, 64, 'an already-superseded memory cannot be replaced again');
  assert.match(refused.stderr, /--replaces m\d+: status is superseded/);
});

test('importing the same export twice adds nothing the second time; near-duplicates are imported and counted (#567)', async () => {
  const db = openDb();
  try {
    reset(db);
    const globalId = await seed(db, 'Exported global memory about caching', { scope: 'global' });
    const projectId = await seed(db, 'Exported project memory about retries');
    const file = path.join(dataRoot, 'export.json');
    writeFileSync(file, JSON.stringify(cmdExport(db, {})));

    const again = await cmdImport(db, { cwd: dataRoot, filePath: file });
    // mutation: drop the exact-duplicate check in cmdImport -> red (imported 2, the store doubles)
    assert.deepEqual(
      { imported: again.imported, duplicates: again.duplicates, failed: again.failed, skipped: again.skipped },
      { imported: 0, duplicates: 2, failed: 0, skipped: 2 }
    );
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n), 2);
    // #567 remainder: a skip was only a count in the command's output, gone once the terminal closed; the audit log now
    // says which existing memory each skipped row duplicated.
    // mutation: drop the writeAudit in cmdImport's duplicate branch -> no rows, red
    const skips = db.prepare(
      `SELECT t.mem_id, a.details FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
       WHERE a.action = 'import_skip_duplicate' ORDER BY t.mem_id`
    ).all();
    assert.deepEqual(skips.map((row) => Number(row.mem_id)), [globalId, projectId].sort((x, y) => x - y));
    assert.equal(JSON.parse(skips.find((row) => Number(row.mem_id) === globalId).details).scope, 'global');

    const variants = path.join(dataRoot, 'variants.json');
    writeFileSync(variants, JSON.stringify({ version: '0.7', memories: [
      // Same text up to case and whitespace: a duplicate.
      { scope: 'global', type: 'fact', content: '  exported GLOBAL   memory about caching ' },
      // Same words plus one: a near-duplicate, imported.
      { scope: 'global', type: 'fact', content: 'Exported global memory about caching layers' },
      { scope: 'global', type: 'fact', content: 'Completely new memory on the deploy calendar' }
    ] }));
    const mixed = await cmdImport(db, { cwd: dataRoot, filePath: variants });
    // mutation: drop the near-duplicate count in cmdImport -> red
    assert.deepEqual(
      { imported: mixed.imported, duplicates: mixed.duplicates, near: mixed.near_duplicates },
      { imported: 2, duplicates: 1, near: 1 }
    );
  } finally {
    db.close();
  }
});
