import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #585 criterion 5: the stable section is capped at 4096 bytes and is full on real data (the global cache alone names
// ~4,900 rows; 11 reach a session), and nothing said how much of a scope's stable context was cut. `admin diagnose
// --injections` now prints, per project cache, "stable: N of M fit" from the same selection and fill a real write uses.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-stable-fit-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const { selectStableRows, stableSectionFit, writeContextFile } = await import('../../scripts/lib/context-file.mjs');

const KEY = 'github.com/example/fit';
function seed(db, scope, content) {
  const now = Date.now();
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, pinned, source, trust_score, decay_status, helpful_count,
       unhelpful_count, last_touched_at, created_at, updated_at)
     VALUES (?, ?, 'rule', ?, 0, 'user_explicit', 0.9, 'active', 0, 0, ?, ?, ?)`
  ).run(scope, scope === 'project' ? KEY : null, content, now, now, now).lastInsertRowid);
}

test('stableSectionFit counts what a real write keeps: rows that fit the 4 KiB section of those the caches name (#585)', () => {
  const db = openDb();
  try {
    // 20 globals and 10 project rules of ~300 bytes: about 13 fit in 4096 bytes.
    for (let i = 0; i < 20; i += 1) seed(db, 'global', `global rule ${i} ${'g'.repeat(300)}`);
    const projectIds = [];
    for (let i = 0; i < 10; i += 1) projectIds.push(seed(db, 'project', `project rule ${i} ${'p'.repeat(300)}`));
    rebuildInjectionCache(db, KEY);
    // One project row archived after the rebuild: still a cached id, no longer injectable.
    db.prepare("UPDATE memories SET decay_status = 'archived' WHERE id = ?").run(projectIds[0]);

    const fit = stableSectionFit(db, KEY);
    assert.equal(fit.members, 30);
    assert.equal(fit.injectable, 29);
    // The same rows a real context file gets from the same store.
    const cwd = mkdtempSync(path.join(dataRoot, 'cwd-'));
    const written = writeContextFile(cwd, [], 'fit-session', null, { stableRows: selectStableRows(db, KEY), projectKey: KEY });
    // mutation: count every injectable row as fitting (skip buildStableSection) -> 29, red
    assert.equal(fit.fit, written.stableIds.length);
    assert.ok(fit.fit > 0 && fit.fit < 29, String(fit.fit));
    assert.equal(fit.global.fit + fit.project.fit, fit.fit);
    // The project share (2 KiB) is filled before globals: project rules are not starved.
    assert.ok(fit.project.fit >= 5, JSON.stringify(fit));
    assert.equal(fit.project.injectable, 9);
    assert.equal(fit.global.injectable, 20);
  } finally {
    db.close();
  }
});

test('admin diagnose --injections prints "stable: N of M fit" per project scope (#585 criterion 5)', () => {
  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', '--', 'diagnose', '--injections'],
    { cwd: dataRoot, env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  // mutation: drop the stable_fit block in commands/diagnose.mjs -> no line, red
  assert.match(result.stdout, /^ {4}project:github\.com\/example\/fit: stable: \d+ of 29 fit \(global \d+\/20, project \d+\/9\); 1 cached ids no longer injectable$/m);
  assert.doesNotMatch(result.stderr, /stable section trimmed/, 'the readout is quiet: it does not log as a write would');
});
