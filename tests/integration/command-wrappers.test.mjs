import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from '../helpers/frozen-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const COMMANDS = path.join(ROOT, 'commands');
const dir = mkdtempSync(path.join(tmpdir(), 'ccmem-command-wrapper-'));
const dataRoot = path.join(dir, 'store');
const shimDir = path.join(dir, 'bin');
mkdirSync(dataRoot, { mode: 0o700 });
mkdirSync(shimDir, { mode: 0o700 });
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

writeFileSync(path.join(shimDir, 'ccmem'),
  `#!/bin/sh\nexec ${shQuote(process.execPath)} --no-warnings ${shQuote(CLI)} "$@"\n`, { mode: 0o700 });

const { openDb } = await import('../../scripts/lib/db.mjs');
const db = openDb();
let auditId;
try {
  auditId = Number(db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, 'wrapper', '[1]', '{"ok":true}')`
  ).run(Date.now()).lastInsertRowid);
} finally {
  db.close();
}

test.after(() => rmSync(dir, { recursive: true, force: true }));

function wrapperLine(verb) {
  const lines = readFileSync(path.join(COMMANDS, `${verb}.md`), 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1);
}

function runWrapper(verb, args = []) {
  const line = wrapperLine(verb);
  const expanded = line.replace('$ARGUMENTS', args.map(shQuote).join(' '));
  const env = { ...isolatedEnv(dataRoot), PATH: `${shimDir}${path.delimiter}${process.env.PATH}` };
  const out = spawnSync('/bin/sh', ['-c', expanded], { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
  assert.ifError(out.error);
  return out;
}

function globalContents() {
  const out = runWrapper('list', ['--json', '--scope', 'global']);
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout).memories.map((row) => row.content);
}

test('live command wrappers pass $ARGUMENTS without injecting a separator', () => {
  for (const file of readdirSync(COMMANDS).filter((name) => name.endsWith('.md')).sort()) {
    const verb = file.slice(0, -3);
    assert.equal(wrapperLine(verb), `ccmem ${verb} $ARGUMENTS`, file);
  }
});

test('save wrapper expands flags and dash-leading content after explicit --', () => {
  const global = runWrapper('save', ['wrapper global body', '--global']);
  assert.equal(global.status, 0, global.stderr);
  assert.ok(globalContents().includes('wrapper global body'));
  assert.ok(!globalContents().includes('wrapper global body --global'));

  const dash = runWrapper('save', ['--global', '--', '-dash body']);
  assert.equal(dash.status, 0, dash.stderr);
  assert.ok(globalContents().includes('-dash body'));
  assert.ok(!globalContents().includes('-- -dash body'));

  const projectDash = runWrapper('save', ['--', '-dash project body']);
  assert.equal(projectDash.status, 0, projectDash.stderr);
  const all = JSON.parse(runWrapper('list', ['--json', '--scope', 'all']).stdout).memories;
  const row = all.find((entry) => entry.content === '-dash project body');
  assert.ok(row);
  assert.equal(row.scope, 'project');
});

test('list wrapper keeps flags and a dash-leading query after explicit --', () => {
  const global = runWrapper('list', ['--json', '--scope', 'global']);
  assert.equal(global.status, 0, global.stderr);
  assert.equal(JSON.parse(global.stdout).scope, 'global');
  const query = runWrapper('list', ['--json', '--', '-dash']);
  assert.equal(query.status, 0, query.stderr);
  const payload = JSON.parse(query.stdout);
  assert.equal(payload.query, '-dash');
  assert.equal(payload.scope, 'project');
});

test('mode wrapper accepts values and explicit -- positionals', () => {
  const explicit = runWrapper('mode', ['--', 'shadow']);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout, 'ccmem: mode=shadow\n');
  const off = runWrapper('mode', ['off']);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, 'ccmem: mode=off\n');
  const query = runWrapper('mode', []);
  assert.equal(query.status, 0, query.stderr);
  assert.equal(query.stdout, 'ccmem: mode=off\n');
});

test('audit wrapper expands show <id> --json', () => {
  const out = runWrapper('audit', ['show', String(auditId), '--json']);
  assert.equal(out.status, 0, out.stderr);
  const row = JSON.parse(out.stdout);
  assert.equal(row.id, auditId);
  assert.equal(row.action, 'wrapper');
});
