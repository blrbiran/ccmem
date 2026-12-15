import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { resolveProjectKey } from '../../scripts/lib/project-key.mjs';
import * as exports from '../../scripts/lib/cmd/export.mjs';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function addRows(db, projectKey, until) {
  const insert = db.prepare(`INSERT INTO memories (id,scope,project_key,type,content,source,status,decay_status,
    last_touched_at,created_at,updated_at,expires_at,tags) VALUES (?,?,?,'rule',?,'user_explicit',?,'active',1,1,1,?,?)`);
  insert.run(1, 'project', projectKey, 'Current project rule', 'active', null, null);
  insert.run(2, 'project', projectKey, 'Expired project rule', 'active', until - 1, null);
  insert.run(3, 'global', null, 'Rule at the expiry instant', 'active', until, null);
  insert.run(4, 'global', null, 'Rule just after the expiry instant', 'active', until + 1, null);
  insert.run(5, 'project', 'other/project', 'Foreign project rule', 'active', null, null);
  insert.run(6, 'global', null, 'Superseded rule', 'superseded', null, null);
  insert.run(7, 'project', projectKey, 'Project correction stays available to Orca', 'active', null, '["retrieval_only","orca-correction"]');
}

test('the exported run view excludes the exact millisecond boundary, without excluding retrieval-only corrections', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureSchema(db);
    addRows(db, 'fake/project', 10_123);
    assert.deepEqual(exports.cmdRunMemoryExport(db, {projectKey: 'fake/project', asOf: 10_123}).memories.map(row => row.id), [1,4,7]);
  } finally { db.close(); }
});

test('both run views admit creation at the snapshot and refuse later definitions', () => {
  const db = new DatabaseSync(':memory:');
  const projectKey = 'fixture/project';
  const asOf = 10_123;
  try {
    ensureSchema(db);
    const insert = db.prepare(`INSERT INTO memories (id,scope,project_key,type,content,source,status,
      created_at,updated_at,last_touched_at,expires_at,tags)
      VALUES (?,'project',?,'rule','Use SHELF_ORDER_821 for fixture sorting.','user_explicit',?,?,?,?,?,?)`);
    insert.run(1, projectKey, 'active', asOf - 1, asOf - 1, asOf - 1, asOf + 1, null);
    insert.run(2, projectKey, 'active', asOf, asOf, asOf, null, '["retrieval_only","orca-correction"]');
    insert.run(3, projectKey, 'active', asOf + 1, asOf + 1, asOf + 1, null, null);
    insert.run(4, projectKey, 'active', asOf - 1, asOf - 1, asOf - 1, asOf, null);
    insert.run(5, projectKey, 'superseded', asOf - 1, asOf - 1, asOf - 1, null, null);
    insert.run(6, 'fixture/other', 'active', asOf - 1, asOf - 1, asOf - 1, null, null);
    assert.deepEqual(exports.cmdTaskMemoryExport(db, {projectKey, asOf, query:'Inspect SHELF_ORDER_821'}).memories.map(row => row.id), [1,2]);
    assert.deepEqual(exports.cmdRunMemoryExport(db, {projectKey, asOf}).memories.map(row => row.id), [1,2]);
    assert.deepEqual(exports.cmdExport(db, {scope:'project', projectKey}).memories.map(row => row.id), [1,2,3,4]);
  } finally { db.close(); }
});

test('the real run export names the new version and filters expired rows without changing the legacy read or journal mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'ccmem-run-export-'));
  try {
    const dbPath = join(root, 'global.db');
    const projectKey = resolveProjectKey(realpathSync(root));
    const db = new DatabaseSync(dbPath);
    ensureSchema(db);
    addRows(db, projectKey, 100);
    db.close();
    const before = readFileSync(dbPath);
    const run = (...args) => spawnSync(process.execPath, ['--no-warnings', cli, 'export', '--json', ...args], {
      cwd: root, env: {...process.env, CCMEM_DATA_ROOT: root}, encoding: 'utf8', timeout: 6_000
    });
    const fresh = run('--current-for-run');
    assert.equal(fresh.status, 0, fresh.stderr);
    const payload = JSON.parse(fresh.stdout);
    assert.deepEqual(payload.memories.map(row => row.id), [1,7]);
    assert.equal(payload.version, 'orca-run-memory-v1');
    assert.equal(payload.project_key, projectKey);
    assert.deepEqual(readFileSync(dbPath), before);
    const ro = new DatabaseSync(dbPath, {readOnly: true});
    try { assert.equal(ro.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'); } finally {ro.close();}
    const invalid = run('--current-for-run', '--scope', 'global');
    assert.notEqual(invalid.status, 0);
    assert.deepEqual(readFileSync(dbPath), before);
    const old = run('--scope', 'project');
    assert.equal(old.status, 0, old.stderr);
    const legacy = JSON.parse(old.stdout);
    assert.equal(legacy.version, '0.7');
    assert.deepEqual(legacy.memories.map(row => row.id), [1,2,7]);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('run export includes committed WAL frames without seeing the open writer transaction', () => {
  const root = mkdtempSync(join(tmpdir(), 'ccmem-run-wal-'));
  const writer = new DatabaseSync(join(root, 'global.db'));
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    ensureSchema(writer);
    addRows(writer, resolveProjectKey(realpathSync(root)), 100);
    writer.exec("BEGIN IMMEDIATE; UPDATE memories SET content='not committed' WHERE id=1");
    const result = spawnSync(process.execPath, ['--no-warnings', cli, 'export', '--json', '--current-for-run'], {
      cwd: root, env: {...process.env, CCMEM_DATA_ROOT: root}, encoding: 'utf8', timeout: 6_000
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).memories.map(row => row.content), ['Current project rule','Project correction stays available to Orca']);
    assert.equal(writer.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally { writer.close(); rmSync(root, {recursive:true, force:true}); }
});
