import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const asOf = 10_123;
const fixture = {
  version: 'ccmem-lexical-fixture-v1', asOf,
  memories: [
    {id:'after', content:'starfruit procedure alive', expiresAt:asOf+1},
    {id:'cutoff', content:'starfruit procedure at cutoff', expiresAt:asOf},
    {id:'before', content:'starfruit procedure expired', expiresAt:asOf-1},
    {id:'future', content:'starfruit procedure not yet known', createdAt:asOf+1},
    {id:'foreign', content:'starfruit procedure other project', projectKey:'other'},
    {id:'local', content:'starfruit procedure active project', projectKey:'mine'}
  ],
  cases: [
    {id:'time-and-scope', projectKey:'mine', prompt:'starfruit', required:['after','local'], forbidden:['cutoff','before','future','foreign']},
    {id:'no-answer', projectKey:'mine', prompt:'kumquat', empty:true}
  ]
};
function sandbox(run) {
  const dir=mkdtempSync(join(tmpdir(), 'ccmem-eval-replay-test-'));
  try {
    const path=join(dir, 'bundle.json');
    const config=join(dir, 'config.json');
    writeFileSync(config, 'not even JSON');
    const replay=(data, env = {}) => {
      writeFileSync(path, JSON.stringify(data));
      const result = spawnSync(process.execPath, ['--no-warnings', cli, 'eval', 'replay', '--bundle', path, '--json'], {
        cwd:dir, env:{...process.env, CCMEM_DATA_ROOT:dir, CCMEM_CONFIG_PATH:config, ...env}, encoding:'utf8', timeout:8_000
      });
      assert.deepEqual(readdirSync(dir).sort(), ['bundle.json','config.json']);
      assert.equal(readFileSync(config,'utf8'), 'not even JSON');
      return result;
    };
    return run(replay);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

test('the real eval command replays at the frozen instant without inherited config or writes', () => sandbox(replay => {
  const result=replay(fixture);
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.cases.map(x=>x.returned.toSorted()), [['after','local'],[]]);
  assert.deepEqual(report.cases.map(x=>x.path), ['B-lexical-only','B-lexical-only']);
  assert.equal(report.backend,'fts5');
  assert.equal(replay(fixture, {CCMEM_DISABLE_FTS5:'1'}).stdout,result.stdout);
}));

test('changing only the gold does not change any candidates and makes the exit non-zero', () => sandbox(replay => {
  const wrong = {...fixture, cases:[{...fixture.cases[0], required:['foreign'], forbidden:['local']}]};
  const result=replay(wrong);
  assert.equal(result.status,1,result.stderr);
  const [item]=JSON.parse(result.stdout).cases;
  assert.deepEqual(item.returned.toSorted(), ['after','local']);
  assert.deepEqual(item.missing, ['foreign']);
  assert.deepEqual(item.unexpected, ['local']);
}));

test('an exact continuation inherits bounded user intent in replay, but a new request does not', () => sandbox(replay => {
  const result = replay({...fixture, cases:[
    {id:'continue', projectKey:'mine', prompt:'继续。', priorPrompt:'starfruit', required:['local']},
    {id:'switch', projectKey:'mine', prompt:'kumquat', priorPrompt:'starfruit', empty:true}
  ]});
  assert.equal(result.status, 0, result.stderr);
  const [continued, switched] = JSON.parse(result.stdout).cases;
  assert(continued.returned.includes('local'));
  assert.deepEqual(switched.returned, []);
}));

test('unsupported keys and conflicting gold fail validation, not retrieval', () => sandbox(replay => {
  for (const bundle of [{...fixture,config:{provider:'openai'}}, {...fixture,cases:[{...fixture.cases[0],forbidden:['local']}]}]) {
    const result=replay(bundle);
    assert.equal(result.status,2,result.stderr);
    assert.match(result.stderr,/E_EVAL_BUNDLE/);
    assert.equal(result.stdout,'');
  }
}));

// #697 E1: the private-corpus verbs are forwarded to eval-corpus.mjs (one implementation, one entry point).
test('ccmem eval report --name runs the corpus tool against CCMEM_EVAL_DIR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccmem-eval-wrapper-'));
  try {
    const result = spawnSync(process.execPath, ['--no-warnings', cli, 'eval', 'report', '--name', 'absent'], {
      cwd: dir, env: { ...process.env, CCMEM_DATA_ROOT: dir, CCMEM_EVAL_DIR: dir }, encoding: 'utf8', timeout: 8_000
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^ccmem eval-corpus: ENOENT.*absent\/manifest\.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
