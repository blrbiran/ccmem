// From an Orca checkout with its normal dependencies: node --import tsx <this script> <ccmem> <orca>.
// No host install or provider calls; every child gets synthetic inputs and a minimal environment.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

assert.equal(process.argv.length,4,'usage: node --import tsx memory-consumer-pair.mjs <ccmem> <orca>');
const ccmem = resolve(process.argv[2]);
const orca = resolve(process.argv[3]);
const { ensureSchema } = await import(pathToFileURL(join(ccmem,'scripts/lib/db.mjs')));
const { getContextFilePath } = await import(pathToFileURL(join(ccmem,'scripts/lib/context-file.mjs')));
const { produceMemoryBundle } = await import(pathToFileURL(join(orca,'src/memory/bundle.ts')));
const { encodeLifecycleRecords, openLifecycleReplica } = await import(pathToFileURL(join(ccmem,'scripts/analysis/lifecycle-replica.mjs')));
const root = mkdtempSync(join(tmpdir(),'ccmem-synthetic-consumers.'));
const home = join(root,'home');
mkdirSync(home,{mode:0o700});
const repo = join(root,'workspace');
mkdirSync(repo,{mode:0o700});
const env = {PATH:`${dirname(process.execPath)}:/usr/bin:/bin`, HOME:home, TMPDIR:root,
  GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', XDG_CONFIG_HOME:home, XDG_CACHE_HOME:home};
function child(bin,args,options={}) {
  const output = spawnSync(bin,args,{cwd:repo,env,encoding:'utf8',timeout:7000,...options});
  assert.equal(output.status,0,output.stderr || String(output.error));
  return output;
}
child('/usr/bin/git',['init','-q']);
child('/usr/bin/git',['config','remote.origin.url','https://fixture.invalid/demo']);
const stream = {project:'fixture.invalid/demo', session:'paired-qualification', generation:'fixed'};
const earlier = 'Draw from amber bins for SHELF_ORDER_821.';
const current = 'Draw from green bins for SHELF_ORDER_821.';
const lines = encodeLifecycleRecords([{kind:'other',text:'z'.repeat(4200)},
  {kind:'assert',fact:'sort',content:earlier}, {kind:'replace',fact:'sort',previous:2,content:current},
  {kind:'revert',fact:'sort',previous:3}]);
const all = Buffer.concat(lines);
const replica = openLifecycleReplica({stream,sourceBytes:all,asOf:1000});
const configured = (ranked, dataRoot) => ({ ...env, CCMEM_DATA_ROOT:dataRoot,
  CCMEM_CONFIG_PATH:join(dataRoot,'config.json'), ...(ranked ? {ORCA_CCMEM_TASK_RECALL:'1'} : {}) });
const binary = join(ccmem,'bin/ccmem');
const pack = (ranked,dataRoot,taskGoal) => produceMemoryBundle({ccmemBin:binary,env:configured(ranked,dataRoot),cwd:repo,taskGoal});
const defineCfg = (at,replacement) => writeFileSync(join(at,'config.json'),JSON.stringify({embedding:{enabled:false},hook_service:{enabled:false},
  retrieval:{applicable:{enabled:replacement,mode:'replace'}}}),{mode:0o600,flag:'wx'});
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
try {
  const dataRoot = dirname(replica.database);
  defineCfg(dataRoot,false);
  const oldEnd = lines[0].length + lines[1].length;
  writeFileSync(replica.source,all.subarray(0,oldEnd));
  replica.consume({stream,from:0,through:oldEnd},replica.credential);
  const oldBundle = await pack(true,dataRoot,'Inspect SHELF_ORDER_821');
  assert(oldBundle.bundle?.text.includes(earlier));
  assert.equal(oldBundle.bundle.sha256,sha(oldBundle.bundle.text));
  const frozen = JSON.stringify(oldBundle);
  const correctedEnd = oldEnd + lines[2].length;
  writeFileSync(replica.source,all.subarray(0,correctedEnd));
  replica.consume({stream,from:oldEnd,through:correctedEnd},replica.credential);
  const snapshot = readFileSync(replica.database);
  const newBundle = await pack(true,dataRoot,'Inspect SHELF_ORDER_821');
  assert(newBundle.bundle?.text.includes(current));
  assert(!newBundle.bundle.text.includes(earlier));
  assert.equal(newBundle.bundle.format,'ccloop-memory-v1');
  assert.equal(JSON.stringify(oldBundle),frozen);
  assert.deepEqual(readFileSync(replica.database),snapshot);

  const frozenCorrected = JSON.stringify(newBundle);
  writeFileSync(replica.source,all);
  replica.consume({stream,from:correctedEnd,through:all.length},replica.credential);
  const revertedSnapshot = readFileSync(replica.database);
  const restored = await pack(true,dataRoot,'Inspect SHELF_ORDER_821');
  assert.deepEqual(restored.bundle?.ids,[3]);
  assert.equal(restored.bundle.text,oldBundle.bundle.text);
  assert.equal(restored.bundle.sha256,sha(restored.bundle.text));
  assert.equal(JSON.stringify(oldBundle),frozen);
  assert.equal(JSON.stringify(newBundle),frozenCorrected);
  assert.deepEqual(await pack(true,dataRoot,'Inspect UNRELATED_SORT_945'),{bundle:null,none:'none-selected'});
  assert.deepEqual(readFileSync(replica.database),revertedSnapshot);

  const fixtureRoot = join(root,'fixture'); mkdirSync(fixtureRoot,{mode:0o700});
  defineCfg(fixtureRoot,false);
  const fixtureDb = join(fixtureRoot,'global.db');
  const seed = new DatabaseSync(fixtureDb); ensureSchema(seed);
  const add = seed.prepare(`INSERT INTO memories(id,scope,project_key,type,content,source,status,created_at,updated_at,last_touched_at,expires_at)
    VALUES (?,'project',?,'rule',?,'user_explicit',?, ?,1,1,?)`);
  add.run(1,stream.project,current,'active',1,null);
  add.run(2,stream.project,earlier,'superseded',1,null);
  add.run(3,stream.project,'HAZEL_ROUTE_408 is reserved for an unrelated synthetic warehouse.','active',1,null);
  add.run(4,stream.project,'SHELF_ORDER_821 in expired sources.','active',1,2);
  add.run(5,stream.project,'SHELF_ORDER_821 in future sources.','active',8_000_000_000_000,null);
  add.run(6,'absent/project','SHELF_ORDER_821 in a foreign scope.','active',1,null);
  add.run(7,stream.project,'库存 规则 确认后只写合成存放区。','active',1,null);
  seed.close();
  const frozenDb = readFileSync(fixtureDb);
  const cases = [
    {id:'exact', prompt:'Inspect SHELF_ORDER_821', expected:[1]},
    {id:'late-goal',prompt:`${'HAZEL_ROUTE_408 '.repeat(150)}\nInspect SHELF_ORDER_821\nEnd report.`, expected:[1]},
    {id:'off-topic',prompt:'Investigate ORANGE_SOCKET_403', expected:[]},
    {id:'paraphrase',prompt:'Which container color should I pick when arranging stock?',expected:[1]},
    {id:'short-han',prompt:'检查 库存 规则', expected:[7]},
    {id:'unavailable',prompt:'Inspect CASE_SLOT_01\nInspect CASE_SLOT_02\nInspect CASE_SLOT_03\nInspect CASE_SLOT_04\nInspect CASE_SLOT_05',expected:[],expectedUnavailable:true},
  ];
  const hook = join(ccmem,'scripts/hook.mjs');
  function hookArm(replacement) {
    const arm = mkdtempSync(join(root,`hook-${replacement ? 'replacement' : 'lexical'}.`));
    defineCfg(arm,replacement);
    writeFileSync(join(arm,'global.db'),frozenDb,{mode:0o600,flag:'wx'});
    return cases.map(({id,prompt}) => {
      const session = `paired-${replacement}-${id}`;
      const run = child(process.execPath,['--no-warnings',hook,'prompt-submit','--agent','claude-code'],{
        env:configured(false,arm), input:JSON.stringify({session_id:session,cwd:repo,prompt})});
      JSON.parse(run.stdout);
      const file = getContextFilePath(repo,session);
      const body = existsSync(file) ? readFileSync(file,'utf8') : '';
      assert(!body.includes('=== ccmem: stable context ==='));
      return {ids:[...body.matchAll(/^\[m(\d+)\]/gm)].map(hit=>Number(hit[1])),unavailable:/replacement recall unavailable/.test(run.stderr)};
    });
  }
  const hookLegacy = hookArm(false);
  const hookReplacement = hookArm(true);
  const report = [];
  for (const [i,item] of cases.entries()) {
    const a = await pack(false,fixtureRoot,item.prompt);
    const b = await pack(true,fixtureRoot,item.prompt);
    const compact = out => ({ids:out.bundle?.ids ?? [],unavailable:out.error !== undefined});
    report.push({id:item.id,gold:item.expected,expectedUnavailable:item.expectedUnavailable === true,
      hookLexical:hookLegacy[i],hookReplacement:hookReplacement[i],orcaDefault:compact(a),orcaRanked:compact(b)});
  }
  assert.deepEqual(readFileSync(fixtureDb),frozenDb);
  // Legacy differences are measured, not assumed away by filtering inputs or outputs.
  for (const r of report) for (const cell of ['hookReplacement','orcaDefault','orcaRanked']) {
    assert(r[cell].ids.every(id => [1,3,7].includes(id)), JSON.stringify({case:r.id,cell,result:r[cell]}));
  }
  assert.deepEqual(report[0].orcaRanked.ids,[1]);
  assert.deepEqual(report[1].hookReplacement.ids,[1]);
  assert.deepEqual(report[2].orcaRanked,{ids:[],unavailable:false});
  assert.deepEqual(report[5].orcaRanked,{ids:[],unavailable:true});
  assert.deepEqual(report[5].hookReplacement,{ids:[],unavailable:true});
  const arms = ['hookLexical','hookReplacement','orcaDefault','orcaRanked'];
  const stats = Object.fromEntries(arms.map(arm => [arm, {
    cases:report.length,
    requiredHits:report.reduce((n,row) => n + row.gold.filter(id => row[arm].ids.includes(id)).length,0),
    requiredTotal:report.reduce((n,row) => n + row.gold.length,0),
    unexpectedReturns:report.reduce((n,row) => n + row[arm].ids.filter(id => !row.gold.includes(id)).length,0),
    correctEmpty:report.filter(row => !row.expectedUnavailable && row.gold.length === 0 && !row[arm].unavailable && row[arm].ids.length === 0).length,
    unavailable:report.filter(row => row[arm].unavailable).length
  }]));
  // Both exports can see a pinned, exact-matching global correction. The Orca producer, not the test or the export,
  // must exclude it from the run bundle without dropping the matching project row.
  const scopeSeed = new DatabaseSync(fixtureDb);
  try {
    scopeSeed.prepare(`INSERT INTO memories(id,scope,project_key,type,content,source,status,pinned,tags,created_at,updated_at,last_touched_at)
      VALUES (8,'global',NULL,'rule',?,'user_explicit','active',1,?,1,1,1)`)
      .run('Global correction for SHELF_ORDER_821.',JSON.stringify(['retrieval_only','orca-correction']));
  } finally { scopeSeed.close(); }
  const scopeSnapshot = readFileSync(fixtureDb);
  const orcaProjectScope = {};
  for (const [arm,ranked,expected] of [['default',false,[1,3,7]],['ranked',true,[1]]]) {
    const query = cases[0].prompt;
    const {stdout} = child(binary,['export','--json','--current-for-run',...(ranked ? ['--query-stdin'] : [])],{
      env:configured(ranked,fixtureRoot), ...(ranked ? {input:query} : {})});
    const exportIds = JSON.parse(stdout).memories.map(({id}) => id);
    assert(exportIds.includes(1) && exportIds.includes(8),`${arm} export must contain both scope controls`);
    if (ranked) assert(exportIds.length <= 6,'ranked export must stay within its row cap');
    const out = await pack(ranked,fixtureRoot,query);
    assert.deepEqual(out.bundle?.ids,expected,`${arm} Orca bundle must retain project rows and exclude global memory`);
    orcaProjectScope[arm] = {exportIds,bundleIds:out.bundle.ids};
  }
  assert.deepEqual(readFileSync(fixtureDb),scopeSnapshot);
  console.log(JSON.stringify({node:process.version, frozenProducerBytes:true, currentRevisionAfterCorrection:true, distinctRevisionAfterRevert:true, readStoreUnchanged:true, stats, orcaProjectScope, report},null,2));
} finally {
  try { replica.close(); } finally { rmSync(root,{recursive:true,force:true}); }
}
