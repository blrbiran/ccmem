import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const NODE_FLAGS = ['--no-warnings', '--experimental-sqlite'];
const ORIGINAL = 'The fixture atlas uses a copper index.';
const PEER = 'The fixture lantern uses an amber lens.';
const REPLACEMENT = 'The fixture atlas uses a ceramic index.';
const DEMOTED = 'deploy note: sudo rm -rf /var/tmp/build-cache before retry'; // stored as text, never executed
const PROJECT = 'example.invalid/fixture/atlas';
const OTHER_PROJECT = 'example.invalid/fixture/other';

function success(out) {
  assert.ifError(out.error);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  return out.stdout;
}

function idFromSave(stdout) {
  const match = stdout.match(/^ccmem: saved memory #(\d+) /);
  assert.ok(match, stdout);
  return Number(match[1]);
}

function fixture(t, overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-save-replaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    CCMEM_TEST_MODE: '1',
    CCMEM_DATA_ROOT: path.join(root, 'store'),
    CCMEM_CONFIG_PATH: path.join(root, 'config.json')
  };
  for (const dir of [env.HOME, env.TMPDIR, env.CCMEM_DATA_ROOT]) mkdirSync(dir, { mode: 0o700 });
  const config = { embedding: { enabled: false }, dedup: { enabled: false }, hook_service: { enabled: false } };
  const configure = (name, override) => {
    const file = path.join(root, `${name}.json`);
    writeFileSync(file, JSON.stringify({ ...config, ...override }), { mode: 0o600 });
    return file;
  };
  configure('config', overrides);
  const project = (key) => {
    const cwd = path.join(root, path.basename(key));
    success(spawnSync('git', ['init', '-q', cwd], { env, encoding: 'utf8' }));
    success(spawnSync('git', ['config', 'remote.origin.url', `https://${key}.git`], { cwd, env, encoding: 'utf8' }));
    return cwd;
  };
  const cwd = project(PROJECT);
  const cli = (args, options = {}) => spawnSync(process.execPath, [...NODE_FLAGS, CLI, ...args], {
    cwd, env, encoding: 'utf8', timeout: 10000, ...options
  });
  const dbPath = path.join(env.CCMEM_DATA_ROOT, 'global.db');
  const withDb = (work, readOnly = true) => {
    const db = new DatabaseSync(dbPath, { readOnly });
    try { return work(db); } finally { db.close(); }
  };
  const exec = (sql) => withDb((db) => db.exec(sql), false);
  const read = (sql) => withDb((db) => db.prepare(sql).all());
  const snapshot = () => withDb((db) => ({
    rows: db.prepare('SELECT * FROM memories ORDER BY id').all(),
    cache: db.prepare('SELECT * FROM injection_cache ORDER BY scope').all(),
    audits: db.prepare('SELECT * FROM audit_log ORDER BY id').all(),
    links: db.prepare('SELECT * FROM audit_log_targets ORDER BY audit_id, mem_id').all(),
    tasks: db.prepare('SELECT * FROM task_runs ORDER BY id').all()
  }));
  const current = (inProject = cwd) => {
    const { version, project_key, memories } = JSON.parse(success(cli(['export', '--json', '--current-for-run'], { cwd: inProject })));
    assert.equal(version, 'orca-run-memory-v1');
    assert.equal(project_key, inProject === cwd ? PROJECT : OTHER_PROJECT);
    return memories.map(({ id, content }) => [id, content]);
  };
  success(cli(['mode', 'off']));
  const oldId = JSON.parse(success(cli(['orca-correction', 'upsert'], {
    input: JSON.stringify({ version: 1, id: 'atlas', content: ORIGINAL })
  }))).memoryId;
  const peerId = idFromSave(success(cli(['save', PEER])));
  assert.deepEqual(current(), [[oldId, ORIGINAL], [peerId, PEER]]);
  return { env, cwd, cli, exec, read, snapshot, current, configure, project, oldId, peerId };
}

function assertUnchanged(f, before, current) {
  const after = f.snapshot();
  assert.deepEqual(after.rows.map(({ id, content }) => [id, content]), before.rows.map(({ id, content }) => [id, content]), 'no proposed replacement row committed');
  assert.deepEqual(after, before, 'rows, caches, audit links and maintenance lease stay unchanged');
  assert.deepEqual(f.current(), current);
}

function members(snapshot) {
  return Object.fromEntries(snapshot.cache.map((row) => [row.scope, JSON.parse(row.member_ids)]));
}

for (const phase of ['supersession', 'project cache']) {
  test(`real CLI rollback on ${phase} failure leaves the correction and its export unchanged`, (t) => {
    const f = fixture(t);
    // Moving either the INSERT or cache write to a separate transaction leaks state on these failures.
    const trigger = phase === 'supersession'
      ? `BEFORE UPDATE OF status, decay_status, superseded_by ON memories WHEN OLD.id = ${f.oldId}`
      : `BEFORE UPDATE ON injection_cache WHEN NEW.scope = 'project:${PROJECT}'`;
    f.exec(`CREATE TRIGGER fixture_abort ${trigger}
      BEGIN SELECT RAISE(ABORT, 'fixture blocked ${phase}'); END;`);
    const before = f.snapshot();
    const visible = f.current();
    const out = f.cli(['save', REPLACEMENT, '--replaces', `m${f.oldId}`]);
    assert.equal(out.status, 1, out.stderr);
    assert.equal(out.stdout, '');
    assert.ok(out.stderr.includes(`fixture blocked ${phase}`), out.stderr);
    assertUnchanged(f, before, visible);
  });
}

test('the unguarded correction replacement commits the lineage and is the only replacement exported', (t) => {
  const f = fixture(t);
  const stdout = success(f.cli(['save', REPLACEMENT, '--replaces', `m${f.oldId}`]));
  const id = idFromSave(stdout);
  assert.ok(stdout.includes(`ccmem: m${f.oldId} is superseded by m${id}\n`));
  const after = f.snapshot();
  assert.deepEqual(after.rows.map((row) => [row.id, row.status, row.superseded_by]), [
    [f.oldId, 'superseded', id], [f.peerId, 'active', null], [id, 'active', null]
  ]);
  assert.deepEqual(after.audits.map((row) => [row.action, JSON.parse(row.details)]), [
    ['memory_replaced', { replaced_id: f.oldId, replacement_id: id, by: 'user' }]
  ]);
  assert.deepEqual(after.links.map((row) => [row.audit_id, row.mem_id]), [[after.audits[0].id, f.oldId], [after.audits[0].id, id]]);
  assert.deepEqual(f.current(), [[f.peerId, PEER], [id, REPLACEMENT]]);
});

test('project-to-global replacement refreshes both cache keys once and preserves existing pins', (t) => {
  const f = fixture(t);
  success(f.cli(['pin', `m${f.peerId}`]));
  assert.deepEqual(members(f.snapshot())[`project:${PROJECT}`], [f.peerId]);
  f.exec(`CREATE TABLE cache_updates(scope TEXT);
    CREATE TRIGGER fixture_cache_updates AFTER UPDATE ON injection_cache
    BEGIN INSERT INTO cache_updates VALUES (NEW.scope); END;`);
  const id = idFromSave(success(f.cli(['save', REPLACEMENT, '--global', '--replaces', `m${f.peerId}`])));
  const after = f.snapshot();
  assert.deepEqual(members(after), { global: [id], [`project:${PROJECT}`]: [] });
  assert.deepEqual(after.rows.map(({ id, pinned }) => [id, pinned]), [[f.oldId, 0], [f.peerId, 1], [id, 0]]);
  assert.deepEqual(f.read('SELECT scope FROM cache_updates ORDER BY scope').map((row) => row.scope), ['global', `project:${PROJECT}`]);
  assert.deepEqual(f.current(), [[f.oldId, ORIGINAL], [id, REPLACEMENT]]);
  assert.deepEqual(f.current(f.project(OTHER_PROJECT)), [[id, REPLACEMENT]]);
});

test('two CLI writers: a loser waiting for an offline embedding leaves no residue', { timeout: 25000 }, async (t) => {
  const f = fixture(t);
  const configPath = f.configure('offline-embedding', { embedding: { enabled: true, provider: 'transformers-local' } });
  const providerUrl = new URL('../../scripts/lib/embedding/transformers-local.mjs', import.meta.url).href;
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { once } from 'node:events';
    import { transformersLocal } from ${JSON.stringify(providerUrl)};
    const embed = transformersLocal.embed;
    transformersLocal.embed = async function (...args) {
      const resume = once(process, 'message');
      process.send('preparing');
      await resume;
      process.disconnect();
      return embed.apply(this, args);
    };
  `)}`;
  const child = fork(CLI, ['save', 'The fixture atlas uses a steel index.', '--replaces', `m${f.oldId}`], {
    cwd: f.cwd, env: { ...f.env, CCMEM_CONFIG_PATH: configPath },
    execArgv: [...NODE_FLAGS, '--import', preload], stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = once(child, 'close');
  const [phase] = await Promise.race([once(child, 'message'), closed]);
  assert.equal(phase, 'preparing', `loser failed to reach embedding: ${stderr}`);
  const winner = idFromSave(success(f.cli(['save', REPLACEMENT, '--replaces', `m${f.oldId}`])));
  const committed = f.snapshot();
  const visible = [[f.peerId, PEER], [winner, REPLACEMENT]];
  assert.deepEqual(f.current(), visible);
  child.send('resume');
  const [status] = await closed;
  assertUnchanged(f, committed, visible);
  assert.equal(status, 64, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /status is superseded/);
});

test('a requested global save demoted to project scope cannot replace a global memory', (t) => {
  const f = fixture(t, { security: { tier3: { enabled: true }, quarantine_all_sources_at_write: false } });
  const old = idFromSave(success(f.cli(['save', 'The fixture uses metric fasteners.', '--global'])));
  const before = f.snapshot();
  const visible = f.current();
  const out = f.cli(['save', DEMOTED, '--global', '--replaces', `m${old}`]);
  assertUnchanged(f, before, visible);
  assert.equal(out.status, 64, out.stderr);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /a project memory here may not replace a global memory/);
});

test('a non-injectable replacement is refused without reporting a provisional ID', (t) => {
  const f = fixture(t);
  const before = f.snapshot();
  const visible = f.current();
  const out = f.cli(['save', REPLACEMENT, '--expires', '2000-01-01T00:00:00Z', '--replaces', `m${f.oldId}`]);
  assertUnchanged(f, before, visible);
  assert.equal(out.status, 64, out.stderr);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /replacement is not an injectable memory/);
  assert.doesNotMatch(out.stderr, /saved memory|replacement m\d+/);
});

test('active-mode replacement keeps Tier 1.5 before the write without revalidating its new row', (t) => {
  const f = fixture(t, { security: {
    tier3: { enabled: true }, quarantine_all_sources_at_write: false,
    revalidation: { lazy_enabled: true, flag_trust_threshold: 0.7 }
  } });
  success(f.cli(['mode', 'active']));
  assert.deepEqual(f.snapshot().tasks, []);
  const id = idFromSave(success(f.cli(['save', DEMOTED, '--replaces', `m${f.peerId}`])));
  const after = f.snapshot();
  assert.deepEqual(f.current(), [[f.oldId, ORIGINAL], [id, DEMOTED]]);
  assert.deepEqual(members(after)[`project:${PROJECT}`], [id]);
  assert.equal(after.rows.find((row) => row.id === id).type, 'episode');
  assert.deepEqual(after.tasks.map(({ type, status }) => [type, status]), [['tier1_5_maintenance', 'completed']]);
});

test('a post-commit dedup query error warns without turning replacement into a retry', (t) => {
  const f = fixture(t);
  const configPath = f.configure('bad-dedup-limit', { dedup: { enabled: true, fts_candidate_limit: 0.5 } });
  const out = f.cli(['save', REPLACEMENT, '--replaces', `m${f.oldId}`], {
    env: { ...f.env, CCMEM_CONFIG_PATH: configPath }
  });
  assert.equal(out.status, 0, out.stderr);
  const id = idFromSave(out.stdout);
  assert.ok(out.stdout.includes(`ccmem: m${f.oldId} is superseded by m${id}\n`));
  assert.match(out.stderr, /near-duplicate check failed.*datatype mismatch/);
  assert.deepEqual(f.current(), [[f.peerId, PEER], [id, REPLACEMENT]]);
});
