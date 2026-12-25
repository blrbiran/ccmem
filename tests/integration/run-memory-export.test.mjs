import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { vecToBlob } from '../../scripts/lib/embedding/cosine.mjs';
import { resolveProjectKey } from '../../scripts/lib/project-key.mjs';
import { isolatedEnv } from '../helpers/frozen-store.mjs';

// Spec 2026-12-25-run-memory-one-ranking-design.md. Every case is the real command in a new process, as Orca starts it:
// two of the faults it guards against (a width not known yet, a failed load) exist only in a process that just started.
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const GOAL = 'Inspect SHELF_ORDER_821 before the amber move';
const NEAR = [1, 0, 0, 0];
const FAR = [0, 1, 0, 0];

function store(t, embedding = { enabled: false }, extra = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ccmem-run-export-')));
  const root = join(cwd, 'store');
  mkdirSync(root);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ embedding, ...extra }));
  const db = new DatabaseSync(join(root, 'global.db'));
  db.exec('PRAGMA journal_mode = WAL');
  ensureSchema(db);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const insert = db.prepare(`INSERT INTO memories (scope, project_key, type, content, source, status, decay_status, created_at, updated_at,
    last_touched_at, expires_at, tags, embedding, embedding_sig) VALUES (?, ?, 'rule', ?, 'user_explicit', ?, ?, 1, 1, 1, ?, ?, ?, ?)`);
  const add = (content, { scope = 'project', key = resolveProjectKey(cwd), status = 'active', decay = 'active', expires = null, tags = null, vec = null } = {}) =>
    Number(insert.run(scope, scope === 'global' ? null : key, content, status, decay, expires, tags, vec && vecToBlob(new Float32Array(vec)), vec && 'ollama:tiny:4').lastInsertRowid);
  const run = (goal = GOAL) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', cli, 'export', '--json', '--current-for-run', '--query-stdin'], { cwd, env: isolatedEnv(root) });
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => { out.stdout += chunk; });
    child.stderr.on('data', (chunk) => { out.stderr += chunk; });
    child.on('close', (status) => resolve({ ...out, status, answer: status === 0 ? JSON.parse(out.stdout) : null }));
    child.stdin.end(goal);
  });
  const failures = () => db.prepare("SELECT value FROM config_kv WHERE key = 'embedding.consecutive_failures'").get()?.value ?? null;
  return { db, add, run, failures, projectKey: resolveProjectKey(cwd) };
}

/** `embed(body, res)` answers /api/embed; the tag list always names the model. */
async function ollama(t, embed) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => (req.url === '/api/tags' ? res.end(JSON.stringify({ models: [{ name: 'tiny:latest' }] })) : embed(body, res)));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { enabled: true, provider: 'ollama', ollama_model: 'tiny', ollama_base_url: `http://127.0.0.1:${server.address().port}` };
}
const answerNear = (body, res) => res.end(JSON.stringify({ embeddings: JSON.parse(body).input.map(() => NEAR) }));
const ids = (out) => out.answer.memories.map((row) => row.id);

test('a run is given the live rows of its own project that fit the goal, corrections included, and nothing global', async (t) => {
  // disable_scope_isolation widens a prompt's search for an evaluation; a run is never widened.
  const s = store(t, { enabled: false }, { eval: { disable_scope_isolation: true } });
  const rule = s.add('SHELF_ORDER_821 uses amber bins');
  const correction = s.add('SHELF_ORDER_821 is read before any move', { tags: '["retrieval_only","orca-correction"]' });
  s.add('An unrelated note about lanterns');
  // Better matches than the project's own, and more of them than there are places: none may take one.
  for (const word of ['lamp rug vase desk', 'fern moss reed ivy', 'salt rye oats corn', 'kite drum harp bell', 'coal zinc lead iron', 'plum pear fig lime', 'wren crow lark swan']) {
    s.add(`Inspect SHELF_ORDER_821 before the amber move ${word}`, { scope: 'global' });
    s.add(`Inspect SHELF_ORDER_821 before the amber move ${word}`, { key: 'other/project' });
  }
  s.add('SHELF_ORDER_821 expired', { expires: 2 });
  s.add('SHELF_ORDER_821 replaced', { status: 'superseded' });
  s.add('SHELF_ORDER_821 held back', { decay: 'quarantine' });
  const out = await s.run();
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(ids(out).sort(), [rule, correction]);
  assert.deepEqual([out.answer.version, out.answer.project_key, out.answer.total], ['orca-run-memory-v2', s.projectKey, 3]);
  const none = await s.run('kumquat');
  assert.deepEqual([ids(none), none.answer.total], [[], 3], 'nothing fits, and the answer says there was something to choose from');
});

test('a new process ranks by the embedding when the model\'s width is not configured', async (t) => {
  const s = store(t, await ollama(t, answerNear));
  const near = s.add('Containers are arranged by colour', { vec: NEAR });
  s.add('An unrelated note about lanterns', { vec: FAR });
  const out = await s.run('unshared vocabulary only');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(ids(out)[0], near, 'no word is shared, so only the vector can have found it');
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM query_embedding_cache').get().n, 1);
});

test('an embedding server that is gone or hangs costs a counted failure and a ranking by words, inside Orca\'s 30 s', async (t) => {
  const gone = store(t, { enabled: true, provider: 'ollama', ollama_model: 'tiny', ollama_base_url: 'http://127.0.0.1:1' });
  // The default timeout is 30 s; the run's own is 5 s.
  const hangs = store(t, await ollama(t, () => {}));
  await Promise.all([gone, hangs].map(async (s) => {
    const rule = s.add('SHELF_ORDER_821 uses amber bins');
    const started = Date.now();
    const out = await s.run();
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(ids(out), [rule]);
    assert.equal(s.failures(), '1');
    assert.ok(Date.now() - started < 20_000, `${Date.now() - started} ms`);
  }));
});

test('a provider that is not set up is not an outage: words, no warning, nothing counted', async (t) => {
  const s = store(t, { enabled: true, provider: 'openai' });
  const rule = s.add('SHELF_ORDER_821 uses amber bins');
  const out = await s.run();
  assert.deepEqual([ids(out), out.stderr, s.failures()], [[rule], '', null]);
});

test('the goal is never printed, even when the server repeats it in its error', async (t) => {
  const s = store(t, await ollama(t, (body, res) => {
    if (body.includes('dimension probe')) return answerNear(body, res);
    res.statusCode = 400;
    res.end(body);
  }));
  s.add('SHELF_ORDER_821 uses amber bins', { vec: NEAR });
  const out = await s.run();
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /embedding API failed, falling back/);
  assert.doesNotMatch(out.stdout + out.stderr, /Inspect SHELF|before the amber move/);
});

test('a writer holding the store costs the cache entry, not the memory', async (t) => {
  const s = store(t, await ollama(t, answerNear));
  const near = s.add('Containers are arranged by colour', { vec: NEAR });
  s.db.exec("BEGIN IMMEDIATE; UPDATE memories SET content = 'not committed'");
  const out = await s.run('unshared vocabulary only');
  s.db.exec('ROLLBACK');
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.answer.memories.map((row) => [row.id, row.content]), [[near, 'Containers are arranged by colour']]);
  assert.equal(s.failures(), null, 'a busy store is not an embedding failure');
});
