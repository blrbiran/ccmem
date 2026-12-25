// From an Orca checkout with its normal dependencies: node --import tsx <this script> <ccmem> <orca>.
// No host install or provider calls; every child gets synthetic inputs and a minimal environment.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

assert.equal(process.argv.length,4,'usage: node --import tsx memory-consumer-pair.mjs <ccmem> <orca>');
const ccmem = resolve(process.argv[2]);
const orca = resolve(process.argv[3]);
const { ensureSchema } = await import(pathToFileURL(join(ccmem,'scripts/lib/db.mjs')));
const { rebuildInjectionCache } = await import(pathToFileURL(join(ccmem,'scripts/lib/injection-cache.mjs')));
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
const pack = (dataRoot,taskGoal) => produceMemoryBundle({ccmemBin:join(ccmem,'bin/ccmem'),cwd:repo,taskGoal,
  env:{...env, CCMEM_DATA_ROOT:dataRoot, CCMEM_CONFIG_PATH:join(dataRoot,'config.json')}});
const defineCfg = (at) => writeFileSync(join(at,'config.json'),JSON.stringify({embedding:{enabled:false},hook_service:{enabled:false}}),{mode:0o600,flag:'wx'});
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
try {
  const dataRoot = dirname(replica.database);
  defineCfg(dataRoot);
  const oldEnd = lines[0].length + lines[1].length;
  writeFileSync(replica.source,all.subarray(0,oldEnd));
  replica.consume({stream,from:0,through:oldEnd},replica.credential);
  const oldBundle = await pack(dataRoot,'Inspect SHELF_ORDER_821');
  assert(oldBundle.bundle?.text.includes(earlier));
  assert.equal(oldBundle.bundle.sha256,sha(oldBundle.bundle.text));
  const frozen = JSON.stringify(oldBundle);
  const correctedEnd = oldEnd + lines[2].length;
  writeFileSync(replica.source,all.subarray(0,correctedEnd));
  replica.consume({stream,from:oldEnd,through:correctedEnd},replica.credential);
  const newBundle = await pack(dataRoot,'Inspect SHELF_ORDER_821');
  assert(newBundle.bundle?.text.includes(current));
  assert(!newBundle.bundle.text.includes(earlier));
  assert.equal(newBundle.bundle.format,'ccloop-memory-v1');
  assert.equal(JSON.stringify(oldBundle),frozen);

  const frozenCorrected = JSON.stringify(newBundle);
  writeFileSync(replica.source,all);
  replica.consume({stream,from:correctedEnd,through:all.length},replica.credential);
  const restored = await pack(dataRoot,'Inspect SHELF_ORDER_821');
  assert.deepEqual(restored.bundle?.ids,[3]);
  assert.equal(restored.bundle.text,oldBundle.bundle.text);
  assert.equal(restored.bundle.sha256,sha(restored.bundle.text));
  assert.equal(JSON.stringify(oldBundle),frozen);
  assert.equal(JSON.stringify(newBundle),frozenCorrected);
  assert.deepEqual(await pack(dataRoot,'Inspect UNRELATED_SORT_945'),{bundle:null,none:'none-selected'});

  const fixtureRoot = join(root,'fixture'); mkdirSync(fixtureRoot,{mode:0o700});
  defineCfg(fixtureRoot);
  const fixtureDb = join(fixtureRoot,'global.db');
  const seed = new DatabaseSync(fixtureDb); ensureSchema(seed);
  const add = seed.prepare(`INSERT INTO memories(id,scope,project_key,type,content,source,status,created_at,updated_at,last_touched_at,expires_at)
    VALUES (?,'project',?,'rule',?,'user_explicit',?, ?,1,1,?)`);
  add.run(1,stream.project,current,'active',1,null);
  add.run(2,stream.project,earlier,'superseded',1,null);
  add.run(3,stream.project,'HAZEL_ROUTE_408 is reserved for an unrelated synthetic warehouse.','active',1,null);
  add.run(4,stream.project,'SHELF_ORDER_821 in expired sources.','active',1,2);
  add.run(6,'absent/project','SHELF_ORDER_821 in a foreign scope.','active',1,null);
  add.run(7,stream.project,'库存 规则 确认后只写合成存放区。','active',1,null);
  const cases = [
    {id:'exact', goal:'Inspect SHELF_ORDER_821', ids:[1]},
    {id:'long goal', goal:`${'x'.repeat(20_000)}\nInspect SHELF_ORDER_821`, ids:[1]},
    {id:'off topic', goal:'Investigate ORANGE_SOCKET_403', ids:null},
    {id:'Chinese', goal:'检查 库存 规则', ids:[7]},
  ];
  const report = [];
  for (const {id,goal,ids} of cases) {
    const out = await pack(fixtureRoot,goal);
    assert.deepEqual(out.bundle?.ids ?? null,ids,`${id}: ${JSON.stringify(out)}`);
    if (ids === null) assert.deepEqual(out,{bundle:null,none:'none-selected'});
    report.push({id,ids});
  }
  // The standing rows, once the cache names them: after the match, and alone when nothing matches.
  rebuildInjectionCache(seed,stream.project);
  assert.deepEqual((await pack(fixtureRoot,'Inspect SHELF_ORDER_821')).bundle?.ids,[1,3,7]);
  assert.deepEqual((await pack(fixtureRoot,'Investigate ORANGE_SOCKET_403')).bundle?.ids,[1,3,7]);
  seed.close();
  const emptyRoot = join(root,'empty'); mkdirSync(emptyRoot,{mode:0o700});
  defineCfg(emptyRoot);
  assert.deepEqual(await pack(emptyRoot,'Inspect SHELF_ORDER_821'),{bundle:null,none:'no-project-memory'});
  console.log(JSON.stringify({node:process.version, frozenProducerBytes:true, currentRevisionAfterCorrection:true, distinctRevisionAfterRevert:true, report},null,2));
} finally {
  try { replica.close(); } finally { rmSync(root,{recursive:true,force:true}); }
}
