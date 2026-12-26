import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { isolatedEnv, metricsLines } from '../helpers/frozen-store.mjs';

/**
 * A host that goes away closes the pipes of the hook it started, and whatever read a daemon's log can end before the
 * daemon does. Node then emits EPIPE on the stream, and with no listener that is an uncaught exception: the hook lost its
 * answer or its metrics line to a warning nobody could read, and the daemon died with its lock row and its task left
 * behind. cli-closed-stdout.test.mjs pins the same rule for the CLI's stdout.
 *
 * The pipe is closed before the child writes anything, which makes every write fail.
 */
const SCRIPTS = fileURLToPath(new URL('../../scripts/', import.meta.url));

function store(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-closed-pipe-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false }, hook_service: { enabled: false } }));
  const db = new DatabaseSync(path.join(root, 'global.db'));
  db.exec('PRAGMA busy_timeout = 5000;'); // the daemon under test writes to the same store
  ensureSchema(db);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, db };
}

function start(root, script, args, closed, env = {}) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(SCRIPTS, script), ...args], { cwd: root, env: isolatedEnv(root, env), stdio: 'pipe' });
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) {
    if (name === closed) child[name].destroy();
    else child[name].on('data', (chunk) => { out[name] += chunk; });
  }
  const exited = new Promise((resolve) => child.on('close', (status, signal) => resolve({ ...out, status, signal })));
  return { child, exited };
}

function hook(root, args, closed, env) {
  const { child, exited } = start(root, 'hook.mjs', args, closed, env);
  child.stdin.end(JSON.stringify({ session_id: 's1', cwd: root, prompt: 'where do the amber bins go' }));
  return exited;
}

for (const mode of ['session-start', 'prompt-submit', 'stop']) {
  test(`${mode}: a host that closed stdout costs the answer, not the metrics line, and is no failure`, async (t) => {
    const { root } = store(t);
    const out = await hook(root, [mode], 'stdout');
    assert.deepEqual([out.status, out.signal, out.stderr], [0, null, '']);
    assert.equal(metricsLines(root).length, 1);
  });

  test(`${mode}: a warning that nobody can read does not take the answer with it`, async (t) => {
    const { root } = store(t);
    const out = await hook(root, [mode, '--agent', 'nobody'], 'stderr');
    assert.deepEqual([out.status, out.signal], [0, null]);
    assert.doesNotThrow(() => JSON.parse(out.stdout), out.stdout);
    assert.equal(metricsLines(root).length, 1);
  });
}

test('an answer written without a metrics line survives a closed stdout too', async (t) => {
  const { root } = store(t);
  // Nothing ends the process after this write: it is the path of a pending migration.
  const db = new DatabaseSync(path.join(root, 'global.db'));
  db.exec("DELETE FROM schema_meta; INSERT INTO schema_meta (version, applied_at) VALUES (3, 1)");
  db.close();
  const out = await hook(root, ['prompt-submit'], 'stdout');
  assert.match(out.stderr, /^ccmem: .*migrat/i);
  assert.doesNotMatch(out.stderr, /EPIPE/);
  assert.equal(out.status, 0);
});

test('a daemon whose log reader went away keeps working and still leaves its lock behind it clean', async (t) => {
  const { root, db } = store(t);
  const add = db.prepare("INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, status) VALUES ('contradiction_audit', '{}', 1, 1, ?, ?)");
  add.run(1, 'running'); // reported on stderr as reclaimed, at startup
  const queued = Number(add.run(null, 'queued').lastInsertRowid); // retired: settles without a model call
  const { child, exited } = start(root, 'daemon/main.mjs', [], 'stderr');
  const ended = exited.then(() => 'ended');
  try {
    const status = () => db.prepare('SELECT status FROM tasks WHERE id = ?').get(queued).status;
    for (let n = 0; n < 200 && status() === 'queued'; n += 1) {
      if (await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 50))]) === 'ended') break;
    }
    assert.equal(status(), 'skipped');
    child.kill('SIGTERM');
    const out = await exited;
    assert.deepEqual([out.status, out.signal], [0, null]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daemon_lock').get().n, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test('an output error that is not a closed pipe still ends the process loudly', () => {
  const module = pathToFileURL(path.join(SCRIPTS, 'lib/closed-pipe.mjs')).href;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { ignoreClosedPipes } from ${JSON.stringify(module)}; ignoreClosedPipes();
     process.stdout.emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' }));`], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /disk full/);
});
