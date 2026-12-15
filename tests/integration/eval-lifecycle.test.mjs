import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const stream = {project:'fixture/project', session:'session-a', generation:'branch-a'};
const records = [
  {kind:'other', text:'unrelated opening'},
  {kind:'assert', fact:'sort-order', content:'Use amber bins for SHELF_ORDER_821.'},
  {kind:'other', text:'z'.repeat(4500)},
  {kind:'replace', fact:'sort-order', previous:2, content:'Use green bins for SHELF_ORDER_821.'},
  {kind:'other', text:'unrelated ending'}
];
const fixture = {
  version:'ccmem-lifecycle-fixture-v1', asOf:10_123, stream, records, query:'Inspect SHELF_ORDER_821',
  stages:[{through:3, expected:[2]}, {through:5, expected:[4]}, {through:5, expected:[4]}]
};

function replay(bundle) {
  const root = mkdtempSync(join(tmpdir(), 'ccmem-lifecycle-cli-'));
  try {
    const source = join(root,'fixture.json');
    const invalidConfig = join(root,'config.json');
    writeFileSync(source, JSON.stringify(bundle), {mode:0o600, flag:'wx'});
    writeFileSync(invalidConfig, 'not JSON', {mode:0o600, flag:'wx'});
    const result = spawnSync(process.execPath, ['--no-warnings', cli, 'eval', 'replay', '--bundle', source, '--json'], {
      cwd:root, env:{PATH:process.env.PATH, HOME:root, TMPDIR:root, CCMEM_DATA_ROOT:root, CCMEM_CONFIG_PATH:invalidConfig},
      encoding:'utf8', timeout:8_000
    });
    assert.deepEqual(readdirSync(root).sort(), ['config.json','fixture.json']);
    return result;
  } finally { rmSync(root, {recursive:true, force:true}); }
}

test('the real offline CLI creates and supersedes a middling source fact, then reads it once per consumer', () => {
  const first = replay(fixture);
  assert.equal(first.status, 0, first.stderr);
  const result = JSON.parse(first.stdout);
  assert.equal(result.version, 'ccmem-lifecycle-replay-v1');
  assert.deepEqual(result.stages.map(stage => stage.ranked), [[2],[4],[4]]);
  assert.deepEqual(result.stages.map(stage => stage.interactive), [[2],[4],[4]]);
  assert.deepEqual(result.stages.map(stage => stage.foreign), [[],[],[]]);
  assert.deepEqual(result.stages.map(stage => stage.replayed), [false,false,true]);
  assert.deepEqual(result.stages.map(stage => stage.revisions), [1,2,2]);
  assert.equal(replay(fixture).stdout, first.stdout);
  assert.doesNotMatch(first.stdout, /amber bins|green bins|unrelated opening/);
});

test('lifecycle labels affect the verdict but cannot change the selected revisions', () => {
  const result = replay({...fixture, stages:[{through:3, expected:[4]}, {through:5, expected:[2]}]});
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, false);
  assert.deepEqual(report.stages.map(stage => stage.ranked), [[2],[4]]);
});

test('lifecycle input refuses broken Unicode keys, bodies and queries without rejecting scalar pairs', () => {
  for (const broken of [
    {...fixture, stream:{...stream,project:`${stream.project}\ud800`}},
    {...fixture, records:[records[0], {...records[1],content:`${records[1].content}\udc00`},...records.slice(2)]},
    {...fixture, query:`${fixture.query}\ud801`}
  ]) {
    const result = replay(broken);
    assert.equal(result.status,2,result.stderr);
    assert.equal(result.stdout,'');
  }
  const valid = replay({...fixture,stream:{...stream,project:'fixture/🧭'},
    records:[records[0], {...records[1],content:`🧭 ${records[1].content}`},...records.slice(2)]});
  assert.equal(valid.status,0,valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout).stages[0].ranked,[2]);
});
