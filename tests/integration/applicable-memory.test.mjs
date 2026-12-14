import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { getContextFilePath } from '../../scripts/lib/context-file.mjs';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../../scripts/hook.mjs', import.meta.url));
const ranked = ['export','--json','--current-for-run','--query-stdin'];
const current = 'RIVER_WRITE_364 requires the current bounded writer';
const head = 'HAZEL_ROUTE_408 uses the existing lookup';

function isolated(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'applicable-memory-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd,'global.db');
  const config = join(cwd,'config.json');
  const db = new DatabaseSync(path);
  ensureSchema(db);
  const insert = db.prepare(`INSERT INTO memories(scope,project_key,type,content,source,created_at,updated_at,last_touched_at,status,pinned,expires_at,tags)
    VALUES (?,?,'rule',?,'user_explicit',?,1,1,?,1,?,?)`);
  return {
    cwd, db, path, config,
    seed: (text, { scope='global', key=null, created=1, status='active', expiry=null, tags=null } = {}) =>
      Number(insert.run(scope,key,text,created,status,expiry,tags).lastInsertRowid),
    configAs: enabled => writeFileSync(config,JSON.stringify({hook_service:{enabled:false},embedding:{enabled:false},retrieval:{applicable:{enabled}}}),{mode:0o600}),
    run: (file,args,input) => spawnSync(process.execPath,['--no-warnings',file,...args],{
      cwd, env:{...process.env, CCMEM_DATA_ROOT:cwd, CCMEM_CONFIG_PATH:config, CCMEM_DEBUG:'1'}, input, encoding:'utf8', timeout:8000
    })
  };
}

function json(result) {
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

test('ranked export limits only current, scoped, literally evidenced rows and never reads config', t => {
  const f = isolated(t);
  const right = f.seed(current);
  const correction = f.seed('The RIVER_WRITE_364 reader correction', {tags:'["retrieval_only","orca-correction"]'});
  for (let i=0;i<24;i++) {
    f.seed(`Wrong project RIVER_WRITE_364 ${i}`,{scope:'project',key:'foreign'});
    f.seed(`Suffix RIVER_WRITE_364_EXTRA_${i}`);
    f.seed(`Expired RIVER_WRITE_364 ${i}`,{expiry:1});
    f.seed(`Future RIVER_WRITE_364 ${i}`,{created:8_000_000_000_000});
    f.seed(`Superseded RIVER_WRITE_364 ${i}`,{status:'superseded'});
    f.seed(`Unrelated retrieval-only RIVER_WRITE_364 ${i}`,{tags:'["retrieval_only"]'});
  }
  const ordinary = f.seed('Amber semaphore inspection uses a separate read-only observation');
  f.db.close();
  writeFileSync(f.config,'not JSON; this branch must not load it',{mode:0o600});
  const before = readFileSync(f.path);
  const result = json(f.run(cli,ranked,'Investigate RIVER_WRITE_364'));
  assert.equal(result.version,'orca-task-memory-v1');
  assert.deepEqual(result.memories.map(row=>row.id).sort((a,b)=>a-b),[right,correction]);
  assert.deepEqual(json(f.run(cli,ranked,'Find amber semaphore')).memories.map(row=>row.id),[ordinary]);
  assert.deepEqual(json(f.run(cli,ranked,'Investigate a dancing octopus')).memories,[]);
  assert.deepEqual(readFileSync(f.path),before);
});

test('invalid stdin is refused before opening the store and never echoed in debug mode', t => {
  const f=isolated(t);
  f.db.close();
  for (const input of ['   ',Buffer.from([0xc0,0xaf]),'PRIVATE_GOAL_MARKER\0suffix','PRIVATE_GOAL_MARKER'.repeat(1025)]) {
    const reply=f.run(cli,ranked,input);
    assert.equal(reply.status,2,reply.stderr);
    assert.equal(reply.stdout,'');
    assert.match(reply.stderr,/ccmem-task-query-invalid/);
    assert.doesNotMatch(reply.stderr,/PRIVATE_GOAL_MARKER|at file:/);
  }
});

test('all four shared prompt-hook inputs acquire one exact cue without dropping baseline head context', t => {
  const f=isolated(t);
  f.seed(current); f.seed(head); f.db.close();
  const prompt=`${'HAZEL_ROUTE_408 '.repeat(145)}\nPlease investigate RIVER_WRITE_364`;
  const run=(agent, enabled, promptText, idx)=> {
    f.configAs(enabled);
    const session_id=`applicable-${agent}-${idx}`;
    json(f.run(hook,['prompt-submit','--agent',agent],JSON.stringify({session_id,prompt:promptText,cwd:f.cwd})));
    return readFileSync(getContextFilePath(f.cwd,session_id),'utf8');
  };
  for (const agent of ['claude-code','codex','pi','omp']) {
    const old=run(agent,false,prompt,1);
    assert.ok(old.includes(head)); assert.ok(!old.includes(current));
    const next=run(agent,true,prompt,2);
    assert.ok(next.includes(current),agent);
    assert.ok(next.includes(head),agent);
    assert.ok(next.indexOf(current)<next.indexOf(head),agent);
    const miss=prompt.replace('RIVER_WRITE_364','GARDEN_READ_441');
    assert.equal(run(agent,true,miss,3),run(agent,false,miss,4));
  }
});

test('a saturated FTS query refuses to report a truncated decision', t => {
  const f=isolated(t);
  for(let i=0;i<257;i++) f.seed(`${current} ${i}`);
  f.db.close();
  const busy=f.run(cli,ranked,'Investigate RIVER_WRITE_364');
  assert.equal(busy.status,1);
  assert.equal(busy.stdout,'');
  assert.match(busy.stderr,/ccmem-task-memory-unavailable/);
});

test('a cue already present in the stable section does not spend a retrieved slot', t => {
  const f=isolated(t);
  const stable=f.seed(current);
  f.db.prepare(`INSERT INTO injection_cache(scope,rendered_text,member_ids,rendered_at) VALUES ('global','',?,1)`).run(JSON.stringify([stable]));
  for (let i=0;i<6;i++) f.seed(`HAZEL_ROUTE_408 candidate ${i}`);
  f.db.close();
  const run=enabled=>{
    f.configAs(enabled);
    const session_id=`stable-applicable-${enabled}`;
    const prompt=`${'HAZEL_ROUTE_408 '.repeat(145)}\nPlease investigate RIVER_WRITE_364`;
    json(f.run(hook,['prompt-submit'],JSON.stringify({session_id,prompt,cwd:f.cwd})));
    return readFileSync(getContextFilePath(f.cwd,session_id),'utf8');
  };
  const baseline=run(false);
  assert.equal((baseline.match(/HAZEL_ROUTE_408 candidate/g)??[]).length,6);
  assert.ok(baseline.includes(current));
  assert.equal(run(true),baseline);
});

test('new replay applies the fixed clock before candidate limit, not an evaluation-only prefilter', t => {
  const f=isolated(t); f.db.close();
  const bundle=join(f.cwd,'frozen.json');
  writeFileSync(bundle,JSON.stringify({version:'ccmem-lexical-fixture-v1',policy:'applicable-v1',asOf:20,
    memories:[{id:'current',content:current,createdAt:19},
      ...Array.from({length:32},(_,i)=>({id:`future-${i}`,content:`${current} ${i}`,createdAt:21})),
      {id:'old',content:current,expiresAt:20}, {id:'superseded',content:current,status:'superseded'}],
    cases:[{id:'query',projectKey:'project',prompt:'Investigate RIVER_WRITE_364',required:['current'],
      forbidden:['old','superseded',...Array.from({length:32},(_,i)=>`future-${i}`)]}]}));
  const report=json(f.run(cli,['eval','replay','--bundle',bundle,'--json']));
  assert.deepEqual(report.cases[0].returned,['current']);
  assert.equal(report.cases[0].path,'applicable-v1');
});
