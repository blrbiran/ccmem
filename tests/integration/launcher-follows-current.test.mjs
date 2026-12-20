import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, unlinkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #686 (spec 2026-12-21-path-launcher-follows-current-design.md): bin/ccmem reached through a symlink runs the tree
// <dataRoot>/current names; run by its own path it runs its own tree. Stub trees print who ran; temp roots only.
const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const LAUNCHER = path.join(ROOT, 'bin', 'ccmem');
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'ccmem-launcher-')));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = path.join(scratch, 'unused-root');
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { readSurfaces, routeOfCliLink } = await import('../../scripts/lib/install/surfaces.mjs');
const { defaultDataRoot } = await import('../../scripts/lib/paths.mjs');

let caseNo = 0;
/** A tree whose cli.mjs prints its own name and the CCMEM_INVOKED_ROOT it saw. `launcher` copies this checkout's. */
function tree(base, name, { launcher = true } = {}) {
  const dir = path.join(base, name);
  mkdirSync(path.join(dir, 'bin'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'cli.mjs'), `console.log(JSON.stringify({ ran: ${JSON.stringify(name)}, invoked: process.env.CCMEM_INVOKED_ROOT ?? null }));\n`);
  if (launcher) copyFileSync(LAUNCHER, path.join(dir, 'bin', 'ccmem'));
  else writeFileSync(path.join(dir, 'bin', 'ccmem'), `#!/usr/bin/env bash\nexec node "$(cd -P "$(dirname "$0")" && pwd)/../scripts/cli.mjs" "$@"\n`);
  chmodSync(path.join(dir, 'bin', 'ccmem'), 0o755);
  return dir;
}

function world() {
  caseNo += 1;
  const base = path.join(scratch, `case-${caseNo}`);
  mkdirSync(base, { recursive: true });
  const a = tree(base, 'A');
  const b = tree(base, 'B');
  const dataRoot = path.join(base, 'data');
  mkdirSync(dataRoot);
  symlinkSync(b, path.join(dataRoot, 'current'));
  const link = path.join(base, 'pathbin', 'ccmem');
  mkdirSync(path.dirname(link));
  symlinkSync(path.join(a, 'bin', 'ccmem'), link);
  return { base, a, b, dataRoot, link, current: path.join(dataRoot, 'current') };
}

function run(file, env) {
  const result = spawnSync(file, ['--probe'], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  return { ...JSON.parse(result.stdout), stderr: result.stderr };
}

test('reached through a symlink, the launcher runs current and tells it the tree it came from', () => {
  const w = world();
  // mutation: drop the follow branch -> {ran: 'A'}, red
  assert.deepEqual(run(w.link, { CCMEM_DATA_ROOT: w.dataRoot }), { ran: 'B', invoked: w.a, stderr: '' });
});

test('run by its own path, the launcher runs its own tree', () => {
  const w = world();
  // mutation: drop the `-L "$INVOKED"` test -> {ran: 'B'}, red
  assert.equal(run(path.join(w.a, 'bin', 'ccmem'), { CCMEM_DATA_ROOT: w.dataRoot }).ran, 'A');
});

test('the launcher\'s default data root is defaultDataRoot()', () => {
  const w = world();
  const home = path.join(w.base, 'home');
  mkdirSync(path.dirname(defaultDataRoot(home)), { recursive: true });
  symlinkSync(w.dataRoot, defaultDataRoot(home));
  // mutation: change the launcher's default (or paths.mjs's) -> {ran: 'A'}, red
  assert.equal(run(w.link, { HOME: home }).ran, 'B');
  // Under test mode only an explicit CCMEM_DATA_ROOT is followed; an empty one, or no HOME, never.
  // mutation: drop the test-mode guard -> 'B', red
  assert.equal(run(w.link, { HOME: home, CCMEM_TEST_MODE: '1' }).ran, 'A');
  assert.equal(run(w.link, { HOME: home, CCMEM_DATA_ROOT: '' }).ran, 'A');
  assert.equal(run(w.link, {}).ran, 'A');
});

test('a current whose bin/ccmem is a symlink is not followed (no exec loop), and the fallback is said on stderr', () => {
  const w = world();
  const c = tree(w.base, 'C', { launcher: false });
  rmSync(path.join(c, 'bin', 'ccmem'));
  symlinkSync(path.join(w.a, 'bin', 'ccmem'), path.join(c, 'bin', 'ccmem'));
  unlinkSync(w.current);
  symlinkSync(c, w.current);
  // mutation: drop `! -L` -> A follows to C's link, which follows back to C: a loop (timeout), red
  const out = run(w.link, { CCMEM_DATA_ROOT: w.dataRoot });
  assert.equal(out.ran, 'A');
  assert.match(out.stderr, /current names .*C, which has no runnable bin\/ccmem; running .*A/);
});

test('a dangling current, or one without an executable bin/ccmem, falls back to the launcher\'s own tree', () => {
  const w = world();
  unlinkSync(w.current);
  symlinkSync(path.join(w.base, 'gone'), w.current);
  assert.equal(run(w.link, { CCMEM_DATA_ROOT: w.dataRoot }).ran, 'A');
  unlinkSync(w.current);
  symlinkSync(w.b, w.current);
  chmodSync(path.join(w.b, 'bin', 'ccmem'), 0o644);
  assert.equal(run(w.link, { CCMEM_DATA_ROOT: w.dataRoot }).ran, 'A');
});

test('a current holding an older launcher (no follow) runs that tree, by its real path', () => {
  const w = world();
  const old = tree(w.base, 'OLD', { launcher: false });
  unlinkSync(w.current);
  symlinkSync(old, w.current);
  assert.equal(run(w.link, { CCMEM_DATA_ROOT: w.dataRoot }).ran, 'OLD');
});

test('status: a CLI link ending at a following launcher routes through current only while current is runnable', () => {
  const w = world();
  process.env.CCMEM_DATA_ROOT = w.dataRoot;
  // mutation: skip the marker read -> 'direct', red
  assert.deepEqual(routeOfCliLink(w.link, w.current), { route: 'through-current', points: path.join(w.a, 'bin', 'ccmem'), via: 'launcher' });
  // A launcher without the marker does not follow, so its link is direct.
  const old = tree(w.base, 'OLD', { launcher: false });
  const oldLink = path.join(w.base, 'pathbin', 'old');
  symlinkSync(path.join(old, 'bin', 'ccmem'), oldLink);
  assert.equal(routeOfCliLink(oldLink, w.current).route, 'direct');
  // No runnable current: the launcher runs its own tree, so the link is direct (S8).
  unlinkSync(w.current);
  assert.equal(routeOfCliLink(w.link, w.current).route, 'direct');
  // The bin surface reads it (release status, installTargets, surfacesOutside).
  symlinkSync(w.b, w.current);
  process.env.CCMEM_BIN_LINK = w.link;
  try {
    const bin = readSurfaces({ current: w.current }).surfaces.find((row) => row.name === 'bin');
    // mutation: read the bin surface with routeOfLink -> 'direct', red
    assert.equal(bin.route, 'through-current');
    assert.equal(bin.via, 'launcher');
  } finally {
    delete process.env.CCMEM_BIN_LINK;
  }
});
