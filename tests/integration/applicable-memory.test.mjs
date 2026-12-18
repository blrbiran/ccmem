import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { getContextFilePath, selectStableRows } from '../../scripts/lib/context-file.mjs';
import { selectTaskRecall } from '../../scripts/lib/recall-intent.mjs';

const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../../scripts/hook.mjs', import.meta.url));
const ranked = ['export','--json','--current-for-run','--query-stdin'];
const current = 'RIVER_WRITE_364 requires the current bounded writer';
const head = 'HAZEL_ROUTE_408 uses the existing lookup';
// Exact evidence whose indexed word text ("amber", "semaphore") is not a token: its bound exceeds its evidence, so
// with `saturated` below the selector must verify every such row before it can rank them.
const decoy = `${current} amberx semaphorex`;
const saturated = 'Investigate RIVER_WRITE_364 amber semaphore';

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

function replacementConfig(f, {limit = 6, enabled = true, inline = false, disableScopeIsolation = false} = {}) {
  writeFileSync(f.config, JSON.stringify({
    hook_service:{enabled:false}, embedding:{enabled:false},
    retrieval:{intent:{enabled:true}, applicable:{enabled,mode:'replace'},fts:{shadow_or:true}},
    inject:{max_per_prompt:limit}, injection:{inline_bounded:inline}, eval:{disable_scope_isolation:disableScopeIsolation}
  }), {mode:0o600});
}

function runTurn(f, prompt, session_id = 'replacement-turn') {
  const reply = f.run(hook, ['prompt-submit','--agent','claude-code'], JSON.stringify({session_id,prompt,cwd:f.cwd}));
  const output = json(reply);
  let file = '';
  try { file = readFileSync(getContextFilePath(f.cwd,session_id),'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return {file, reply, output};
}

function stableMembers(f, ...ids) {
  f.db.prepare(`INSERT INTO injection_cache(scope,rendered_text,member_ids,rendered_at) VALUES ('global','',?,1)`)
    .run(JSON.stringify(ids));
}

test('replacement takes a current middle task without keeping the unrelated legacy head', t => {
  const f = isolated(t);
  f.seed(head);
  f.seed(current);
  f.db.close();
  // #699: retrieval reads head + tail of a long prompt, so the task sits in the unread middle.
  const prompt = `${'HAZEL_ROUTE_408 '.repeat(145)}\nPlease investigate RIVER_WRITE_364\n${'HAZEL_ROUTE_408 '.repeat(70)}\nEnd of report`;
  replacementConfig(f,{enabled:false});
  const legacy = runTurn(f,prompt,'replacement-control').file;
  assert.ok(legacy.includes(head));
  assert.ok(!legacy.includes(current));
  replacementConfig(f);
  const answer = runTurn(f,prompt);
  assert.ok(answer.file.includes(current));
  assert.ok(!answer.file.includes(head));
});

test('replacement shares a plain task decision with offline replay but excludes quoted commands and bare continuation', t => {
  const f = isolated(t);
  const memo = 'Amber semaphore requires a fixed read order';
  f.seed(memo);
  f.db.close();
  replacementConfig(f);
  const cases = [
    {id:'plain',prompt:'Amber semaphore read order',required:['rule']},
    // 2026-12-18 eval (hook-20261218, 60 cases): every multi-line prompt (15) returned nothing, because only a single
    // prose line was a cue. Mutation: back to `proseLines === 1` -> this case is empty, red.
    {id:'multiline',prompt:'We hit this again after the merge.\nAmber semaphore read order',required:['rule']},
    {id:'quoted',prompt:'"Inspect amber semaphore"',empty:true},
    {id:'continue',prompt:'继续',priorPrompt:'Inspect amber semaphore',empty:true}
  ];
  const bundle = join(f.cwd,'replacement.json');
  writeFileSync(bundle,JSON.stringify({version:'ccmem-lexical-fixture-v1',policy:'replacement-v1',asOf:20,
    memories:[{id:'rule',content:memo}],cases:cases.map(item=>({...item,projectKey:'demo'}))}),{mode:0o600});
  for (const item of cases) {
    assert.equal(runTurn(f,item.prompt).file.includes(memo),!item.empty,item.id);
  }
  const result = json(f.run(cli,['eval','replay','--bundle',bundle,'--json']));
  assert.deepEqual(result.cases.map(item=>item.returned),[['rule'],['rule'],[],[]]);
});

test('a saturated replacement drops the preceding dynamic selection and names unavailable', t => {
  const f = isolated(t);
  f.seed(current);
  f.db.close();
  replacementConfig(f);
  assert.ok(runTurn(f,saturated).file.includes(current));
  const writer = new DatabaseSync(f.path);
  writer.exec('BEGIN');
  const add = writer.prepare("INSERT INTO memories(scope,type,content,source,created_at,updated_at,last_touched_at) VALUES ('global','rule',?,'user_explicit',1,1,1)");
  for (let i=0;i<257;i++) add.run(`${decoy} ${i}`);
  writer.exec('COMMIT');
  writer.close();
  const answer = runTurn(f,saturated);
  assert.ok(!answer.file.includes(current));
  assert.match(answer.reply.stderr,/replacement recall unavailable/);
});

test('the replacement applies the budget after excluding delivered and foreign stable members', t => {
  const f = isolated(t);
  const stable = f.seed(current);
  const another = 'RIVER_WRITE_364 uses an independently applicable procedure';
  f.seed(another);
  const foreign = f.seed('FOREIGN_STABLE_299 must never be delivered',{scope:'project',key:'foreign'});
  stableMembers(f,stable,foreign);
  f.db.close();
  replacementConfig(f,{limit:1,disableScopeIsolation:true});
  const answer = runTurn(f,'Investigate RIVER_WRITE_364').file;
  assert.ok(answer.includes(current));
  assert.ok(answer.includes(another));
  assert.ok(!answer.includes('FOREIGN_STABLE_299'));
});

test('delivered exact evidence does not admit weaker terms in the same replacement clause', t => {
  const f = isolated(t);
  const stable = f.seed(current);
  const weak = 'Amber semaphore applies without the exact identifier';
  f.seed(weak);
  stableMembers(f,stable);
  f.db.close();
  replacementConfig(f);
  const answer = runTurn(f,'Investigate RIVER_WRITE_364 amber semaphore').file;
  assert.ok(answer.includes(current));
  assert.ok(!answer.includes(weak));
  assert.ok(!answer.includes('retrieved for current prompt'));
});

test('replacement rejects a foreign cached member at session start as well as at each turn', t => {
  const f = isolated(t);
  const global = f.seed('Genuine global stable convention');
  const foreign = f.seed('FOREIGN_STABLE_299 must never be delivered',{scope:'project',key:'foreign'});
  const future = f.seed('FUTURE_STABLE_415 is not effective yet',{created:8_000_000_000_000});
  stableMembers(f,global,foreign,future);
  f.db.close();
  replacementConfig(f,{inline:true,disableScopeIsolation:true});
  const output = json(f.run(hook,['session-start','--agent','claude-code'],JSON.stringify({session_id:'replacement-start',cwd:f.cwd})));
  const context = output.hookSpecificOutput.additionalContext;
  assert.match(context,/Genuine global stable convention/);
  assert.doesNotMatch(context,/FOREIGN_STABLE_299/);
  assert.doesNotMatch(context,/FUTURE_STABLE_415/);
});

test('a zero replacement budget disables dynamic delivery, not stable delivery', t => {
  const f = isolated(t);
  f.seed(current);
  stableMembers(f,f.seed('Stable fixture convention survives zero dynamic budget'));
  f.db.close();
  replacementConfig(f,{limit:0});
  const answer = runTurn(f,'Investigate RIVER_WRITE_364').file;
  assert.ok(answer.includes('Stable fixture convention survives zero dynamic budget'));
  assert.ok(!answer.includes(current));
});

function startReplacement(f, session_id = 'replacement-turn') {
  return json(f.run(hook,['session-start','--agent','claude-code'],JSON.stringify({session_id,cwd:f.cwd})));
}

test('review replacement: failed feedback rolls back the receipt but does not swallow inline recall', t => {
  const f = isolated(t);
  f.seed(current);
  f.db.exec(`CREATE TRIGGER no_feedback BEFORE INSERT ON memory_feedback BEGIN SELECT RAISE(ABORT, 'fixture feedback refusal'); END`);
  f.db.close();
  replacementConfig(f,{inline:true});
  const {output,reply} = runTurn(f,'Inspect RIVER_WRITE_364');
  const db=new DatabaseSync(f.path);
  try {
    assert.match(output.hookSpecificOutput.additionalContext,/RIVER_WRITE_364/);
    assert.match(reply.stderr,/replacement recall bookkeeping unavailable/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM recent_injections').get().n,0);
  } finally { db.close(); }
});

test('review replacement: a refused session observation cannot retain dynamic content from the previous turn', t => {
  const f = isolated(t);
  f.seed(current);
  f.db.close();
  replacementConfig(f);
  assert.ok(runTurn(f,'Inspect RIVER_WRITE_364').file.includes(current));
  const db=new DatabaseSync(f.path);
  db.exec(`CREATE TRIGGER no_session BEFORE UPDATE ON session_context BEGIN SELECT RAISE(ABORT, 'fixture session refusal'); END`);
  db.close();
  startReplacement(f);
  assert.doesNotMatch(readFileSync(getContextFilePath(f.cwd,'replacement-turn'),'utf8'),/RIVER_WRITE_364/);
});

test('review replacement: an empty repeated inline start replaces the preceding stable receipt', t => {
  const f = isolated(t);
  const id=f.seed(current);
  stableMembers(f,id);
  f.db.close();
  replacementConfig(f,{inline:true});
  assert.match(startReplacement(f).hookSpecificOutput.additionalContext,/RIVER_WRITE_364/);
  const db=new DatabaseSync(f.path);
  const update=db.prepare("UPDATE injection_cache SET member_ids=? WHERE scope='global'");
  update.run('[]');
  assert.doesNotMatch(startReplacement(f).hookSpecificOutput.additionalContext,/RIVER_WRITE_364/);
  update.run(JSON.stringify([id]));
  db.close();
  assert.match(runTurn(f,'Inspect RIVER_WRITE_364').output.hookSpecificOutput.additionalContext,/RIVER_WRITE_364/);
});

test('review replacement: stable and dynamic validity use the same supplied instant', t => {
  const f = isolated(t);
  const id=f.seed(current,{expiry:21});
  stableMembers(f,id);
  try {
    assert.deepEqual(selectStableRows(f.db,'fixture',{strictScope:true,asOf:20}).map(row=>row.id),[id]);
    assert.deepEqual(selectStableRows(f.db,'fixture',{strictScope:true,asOf:21}).map(row=>row.id),[]);
  } finally { f.db.close(); }
});

test('review replacement: an indented code fence cannot hide a subsequent real task', t => {
  const f = isolated(t);
  f.seed(current); f.db.close(); replacementConfig(f);
  assert.match(runTurn(f,'    ```\n\nInspect RIVER_WRITE_364').file,/RIVER_WRITE_364/);
});

test('review replacement: tabs advance indentation to a code block, not a user task', t => {
  const f = isolated(t);
  f.seed(current); f.db.close(); replacementConfig(f);
  const answer=runTurn(f,'   \tInspect RIVER_WRITE_364');
  assert.doesNotMatch(answer.file,/RIVER_WRITE_364/);
  assert.match(runTurn(f,'Inspect RIVER_WRITE_364').file,/RIVER_WRITE_364/);
});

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
  // #699: retrieval reads head + tail of a long prompt, so the cue sits in the unread middle.
  const prompt=`${'HAZEL_ROUTE_408 '.repeat(145)}\nPlease investigate RIVER_WRITE_364\n${'HAZEL_ROUTE_408 '.repeat(70)}`;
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
  for(let i=0;i<257;i++) f.seed(`${decoy} ${i}`);
  f.db.close();
  const busy=f.run(cli,ranked,saturated);
  assert.equal(busy.status,1);
  assert.equal(busy.stdout,'');
  assert.match(busy.stderr,/ccmem-task-memory-unavailable/);
});

test('short Han cues cannot suppress a qualified exact hit in an oversized store', t => {
  const f = isolated(t);
  const wanted = f.seed(current);
  f.db.exec('BEGIN');
  for (let i = 0; i < 4096; i += 1) {
    f.seed(`Foreign ${i < 257 ? 'amber semaphore' : 'history'} ${i}`, {scope: 'project', key: 'foreign'});
  }
  f.db.exec('COMMIT');
  f.db.close();
  for (const prompt of ['Investigate RIVER_WRITE_364 部署 回滚', 'RIVER_WRITE_364 amber semaphore']) {
    assert.deepEqual(json(f.run(cli, ranked, prompt)).memories.map(row => row.id), [wanted]);
  }
});

test('ordinary evidence is a fallback only after a qualified exact miss', t => {
  const f = isolated(t);
  const wanted = f.seed(current);
  const ordinary = f.seed('Amber semaphore inspection uses a separate procedure');
  f.seed('LARCH_WRITE_461_SUFFIX is a distinct identifier');
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, 'RIVER_WRITE_364 amber semaphore')).memories.map(row => row.id), [wanted]);
  assert.deepEqual(json(f.run(cli, ranked, 'LARCH_WRITE_461 amber semaphore')).memories.map(row => row.id), [ordinary]);
});

test('an undecidable exact tier does not silently fall through to an ordinary candidate', t => {
  const f = isolated(t);
  for (let i = 0; i < 257; i += 1) f.seed(`${decoy} ${i}`);
  f.seed('Amber semaphore inspection uses a separate procedure');
  f.db.close();
  const reply = f.run(cli, ranked, 'RIVER_WRITE_364 amber semaphore');
  assert.equal(reply.status, 1);
  assert.equal(reply.stdout, '');
  assert.match(reply.stderr, /ccmem-task-memory-unavailable/);
});

test('a readable FTS index with insert maintenance drift cannot prove an exact miss', t => {
  for (const wrongDefinition of [false, true]) {
    const f = isolated(t);
    f.seed('Amber semaphore inspection uses a separate procedure');
    f.db.exec('DROP TRIGGER memories_ai');
    if (wrongDefinition) f.db.exec('CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN SELECT 1; END');
    f.seed(current);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM memories_fts WHERE memories_fts MATCH ?').get('"amber"').n, 1);
    f.db.close();
    const reply = f.run(cli, ranked, 'RIVER_WRITE_364 amber semaphore');
    assert.equal(reply.status, 1, wrongDefinition ? 'wrong insert trigger' : 'missing insert trigger');
    assert.equal(reply.stdout, '');
    assert.match(reply.stderr, /ccmem-task-memory-unavailable/);
  }
});

test('foreign and expired FTS hits cannot exhaust the current project’s eligible pool', t => {
  const f = isolated(t);
  for (let i = 0; i < 128; i += 1) {
    f.seed(`Foreign RIVER_WRITE_364 ${i}`, {scope: 'project', key: 'foreign'});
    f.seed(`Expired RIVER_WRITE_364 ${i}`, {expiry: 1});
  }
  const expected = f.seed(current);
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, 'Investigate RIVER_WRITE_364')).memories.map(row => row.id), [expected]);
});

test('ranked recall admits distinct complete short Han words with and without a long FTS cue', t => {
  const f = isolated(t);
  const expected = f.seed('部署 回滚 前检查上一个制品');
  f.seed('artifact history serves a separate purpose');
  f.seed('部署 records a separate convention');
  f.seed('部署 回滚 in another project', {scope: 'project', key: 'foreign'});
  f.seed('部署 回滚 historically differed', {expiry: 1});
  f.seed('部署 回滚 future evidence', {created: 8_000_000_000_000});
  f.seed('部署 回滚 is omitted here', {tags: '["retrieval_only"]'});
  f.seed('AA BB are unrelated short ASCII tokens');
  f.db.close();
  for (const query of ['部署 回滚', '部署 回滚 artifact']) {
    assert.deepEqual(json(f.run(cli, ranked, query)).memories.map(row => row.id), [expected]);
  }
  for (const query of ['部署', 'AA BB']) {
    assert.deepEqual(json(f.run(cli, ranked, query)).memories, []);
  }
});

test('short word recall ranks the whole visible store rather than its first rows', t => {
  const f = isolated(t);
  f.db.exec('BEGIN');
  for (let i = 0; i < 4096; i += 1) f.seed(`Foreign row ${i}`, {scope: 'project', key: 'foreign'});
  for (let i = 0; i < 300; i += 1) f.seed(`部署 记录 ${i}`);
  f.db.exec('COMMIT');
  const wanted = f.seed('部署 回滚 前检查上一个制品');
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, '部署 回滚')).memories.map(row => row.id), [wanted]);
});

// #696/#700: on the owner's ~23,000-row store both candidates returned "unavailable" for almost every prompt, because a
// 256-hit union cap and a 4,096-row store cap were calibrated on small fixtures. This store has the same shape: common
// words hit thousands of rows, two-character Han terms need the substring scan, and the best rows come last.
test('a realistic 20,000-row store still decides task recall in both consumers', t => {
  const f = isolated(t);
  f.db.exec('BEGIN');
  for (let i = 0; i < 9000; i += 1) f.seed(`Deployment pipeline note ${i} 部署 记录`);
  for (let i = 0; i < 8000; i += 1) f.seed(`Deployment pipeline history ${i}`, {scope: 'project', key: 'foreign'});
  for (let i = 0; i < 3000; i += 1) f.seed(`River gauge reading ${i} RIVER_WRITE_364X`, {scope: 'project', key: 'demo'});
  const exact = [];
  for (let i = 0; i < 8; i += 1) exact.push(f.seed(`${current} step ${i}`, {scope: 'project', key: 'demo'}));
  f.db.exec('COMMIT');
  const rollback = f.seed('Deployment pipeline rollback requires the previous artifact 部署 回滚');
  const pick = (text, options) => selectTaskRecall(f.db, text, 'demo', {asOf: 20, ...options})?.map(row => row.id) ?? null;
  assert.ok(f.db.prepare('SELECT count(*) n FROM memories').get().n >= 20000);
  // Ordinary evidence: the strongest row is the newest; the rest of the budget is the strongest older rows.
  const ordinary = pick('Inspect deployment pipeline rollback 部署 回滚', {forRun: true});
  assert.equal(ordinary?.[0], rollback);
  assert.equal(ordinary.length, 6);
  // Two-character Han terms alone: only the row holding both terms has evidence.
  assert.deepEqual(pick('部署 回滚', {replacement: true, limit: 6}), [rollback]);
  // Exact evidence beside 3,000 rows that share the identifier's indexed text but not its boundary.
  assert.deepEqual(pick('Investigate RIVER_WRITE_364', {forRun: true}), exact.slice(0, 6));
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, '部署 回滚')).memories.map(row => row.id), [rollback]);
});

test('a same-named plain table does not qualify the short-word lane', t => {
  const f = isolated(t);
  f.seed('部署 回滚 前检查上一个制品');
  f.db.exec('DROP TABLE memories_fts; CREATE TABLE memories_fts (id INTEGER, content TEXT)');
  f.db.close();
  const result = f.run(cli, ranked, '部署 回滚');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ccmem-task-memory-unavailable/);
});

test('a working non-trigram index does not qualify the short-word lane', t => {
  const f = isolated(t);
  f.seed('部署 回滚 前检查上一个制品');
  f.db.exec("DROP TABLE memories_fts; CREATE VIRTUAL TABLE memories_fts USING fts5(content, tokenize='unicode61')");
  f.db.close();
  const result = f.run(cli, ranked, '部署 回滚');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ccmem-task-memory-unavailable/);
});

test('a short Han word does not evict the eighth ordinary word', t => {
  const f = isolated(t);
  const expected = f.seed('topaz zircon is the sought detail');
  f.db.close();
  const goal = 'amber beacon cobalt delta ember flint topaz 部署 zircon';
  assert.deepEqual(json(f.run(cli, ranked, goal)).memories.map(row => row.id), [expected]);
});

test('oversize tags do not displace a bounded, evidenced result', t => {
  const f = isolated(t);
  for (let i = 0; i < 6; i += 1) {
    f.seed(current, {tags: JSON.stringify(['界'.repeat(4000)])});
  }
  const expected = f.seed(current, {tags: '["small"]'});
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, 'Investigate RIVER_WRITE_364')).memories.map(row => row.id), [expected]);
});

test('short-word recall refuses an FTS definition whose index is unreadable', t => {
  const f = isolated(t);
  f.seed('部署 回滚 前检查上一个制品');
  f.db.enableDefensive?.(false); // Deliberately construct a broken index in this private fixture.
  f.db.exec('DROP TABLE memories_fts_data');
  f.db.close();
  const result = f.run(cli, ranked, '部署 回滚');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ccmem-task-memory-unavailable/);
});

test('applicable replay distinguishes a qualified empty result from saturation', t => {
  const f = isolated(t);
  f.db.close();
  const bundle = join(f.cwd, 'refusal.json');
  const base = {version:'ccmem-lexical-fixture-v1', policy:'applicable-v1', asOf:20,
    memories:Array.from({length:257}, (_, i) => ({id:`row-${i}`, content:`${decoy} ${i}`}))};
  const query = {id:'query', projectKey:'project', prompt:saturated};
  for (const [label, status] of [['unavailable', 0], ['empty', 1]]) {
    writeFileSync(bundle, JSON.stringify({...base, cases:[{...query, [label]:true}]}), {mode:0o600});
    const result = f.run(cli, ['eval', 'replay', '--bundle', bundle, '--json']);
    assert.equal(result.status, status, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.cases[0].path, 'applicable-unavailable');
    assert.equal(output.cases[0].availabilityMismatch === true, label === 'empty');
  }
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

test('a confirmed task finds an explicit middle goal and normalizes sentence periods on both sides', t => {
  const f = isolated(t);
  const plain = f.seed('Amber semaphore requires inspection');
  const dotted = f.seed('Observe the quartz dial.');
  f.seed('Inspect the semaphore only'); // A generic verb is not a second evidence term.
  const filename = f.seed('The runtime has a schema.json configuration');
  f.seed('The runtime has a schema configuration');
  f.db.close();
  const select = goal => json(f.run(cli, ranked, goal)).memories.map(row => row.id);
  assert.deepEqual(select('Inspect amber semaphore'), [plain]);
  assert.deepEqual(select('Inspect amber semaphore.'), [plain]);
  assert.deepEqual(select('Background follows\nInspect amber semaphore\nCarry out the request'), [plain]);
  assert.deepEqual(select('Inspect quartz dial'), [dotted]);
  assert.deepEqual(select('Inspect schema.json runtime'), [filename]);
});

test('literal evidence for one clause does not suppress a separately actionable lexical goal', t => {
  const f = isolated(t);
  const exact = f.seed(current);
  const ordinary = f.seed('Amber semaphore requires inspection');
  f.seed('Amber semaphore historically differed', {expiry:1});
  f.seed('Amber semaphore is for a different project', {scope:'project',key:'foreign'});
  f.db.close();
  const goal = 'Investigate RIVER_WRITE_364\n- Inspect amber semaphore';
  assert.deepEqual(json(f.run(cli, ranked, goal)).memories.map(row => row.id), [exact, ordinary]);
});

test('a compound result rotates distinct lanes before spending a second slot on either lane', t => {
  const f = isolated(t);
  const shared = f.seed('FROST_CHECK_715 and PLUM_BAND_518 share the intake test');
  const left = f.seed('FROST_CHECK_715 reads its own persisted rollup');
  const right = f.seed('PLUM_BAND_518 closes its own audit stage');
  f.db.close();
  const goal = 'Investigate FROST_CHECK_715\nInvestigate PLUM_BAND_518';
  assert.deepEqual(json(f.run(cli, ranked, goal)).memories.map(row => row.id), [shared, right, left]);
});

test('the shared input owns the UTF-8 and distinct-clause limits, not a cutoff by code unit', t => {
  const f = isolated(t);
  const exact = f.seed(current);
  f.db.close();
  const goal = 'Investigate RIVER_WRITE_364';
  const bytes = `${goal} ${'界'.repeat(5452)}`;
  assert.equal(Buffer.byteLength(bytes), 16384);
  assert.deepEqual(json(f.run(cli, ranked, bytes)).memories.map(row => row.id), [exact]);
  const tooLong = f.run(cli, ranked, `${bytes}x`);
  assert.equal(tooLong.status, 2);
  assert.match(tooLong.stderr, /ccmem-task-query-invalid/);
  assert.deepEqual(json(f.run(cli, ranked, Array(5).fill(goal).join('\n'))).memories.map(row => row.id), [exact]);
  const refused = f.run(cli, ranked, [goal, ...Array.from({length:4}, (_,i) => `Review GUARD_REV_${100+i}`)].join('\n'));
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /ccmem-task-memory-unavailable/);
});

test('quoted and fenced actions are not confirmed tasks, including under a list prefix', t => {
  const f = isolated(t);
  const exact = f.seed(current);
  const action = 'Investigate RIVER_WRITE_364';
  f.db.close();
  assert.deepEqual(json(f.run(cli, ranked, action)).memories.map(row => row.id), [exact]);
  for (const goal of [`> ${action}`, `- > ${action}`, `1. > ${action}`, `\`\`\`\n${action}`,
    `- \`\`\`\`log\n\`\`\`\n${action}`, `- \`\`\`\`log\n~~~~\n${action}`,
    `- \`\`\`\`log\n\`\`\`\`text\n${action}`, '继续。']) {
    assert.deepEqual(json(f.run(cli, ranked, goal)).memories, [], goal);
  }
  const resumed = `\`\`\`\`log\n~~~\n\`\`\`\`\`\n${action}`;
  assert.deepEqual(json(f.run(cli, ranked, resumed)).memories.map(row => row.id), [exact]);
});

test('interactive augmentation uses the same clause order and keeps interactive-only candidates out of run packs', t => {
  const f = isolated(t);
  f.seed(current);
  const ordinary = 'Amber semaphore for interactive repair';
  f.seed(ordinary, {tags:'["retrieval_only"]'});
  f.db.close();
  // #699: retrieval reads head + tail of a long prompt, so both clauses sit in the unread middle.
  const body = `${'puddle '.repeat(350)}\nInspect amber semaphore.\nInvestigate RIVER_WRITE_364\n${'puddle '.repeat(160)}`;
  let seq = 0;
  const run = (text, enabled) => {
    f.configAs(enabled);
    const session_id = `multi-clause-${++seq}`;
    json(f.run(hook, ['prompt-submit'], JSON.stringify({session_id,prompt:text,cwd:f.cwd})));
    try { return readFileSync(getContextFilePath(f.cwd,session_id),'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  };
  assert.ok(!run(body, false).includes(ordinary));
  const enabled = run(body, true);
  assert.ok(enabled.includes(ordinary));
  assert.ok(!enabled.includes(current));
  for (const text of [`${'puddle '.repeat(350)}\n- > Inspect amber semaphore`, `${'puddle '.repeat(350)}\n\`\`\`\nInspect amber semaphore`]) {
    assert.equal(run(text, true), run(text, false));
  }
  assert.deepEqual(json(f.run(cli, ranked, 'Inspect amber semaphore')).memories, []);
});

test('real applicable replay records compound hits, protected excerpts, and a refusal as distinct outcomes', t => {
  const f = isolated(t); f.db.close();
  const bundle = join(f.cwd, 'compound.json');
  const action = 'Investigate RIVER_WRITE_364';
  writeFileSync(bundle, JSON.stringify({version:'ccmem-lexical-fixture-v1', policy:'applicable-v1', asOf:20,
    memories:[{id:'exact',content:current},{id:'ordinary',content:'Amber semaphore requires inspection'}],
    cases:[{id:'compound', projectKey:'wanted', prompt:`${action}\nInspect amber semaphore.`, required:['exact','ordinary']},
      {id:'quote', projectKey:'wanted', prompt:`> ${action}`, empty:true},
      {id:'bare-continue', projectKey:'wanted', prompt:'继续', priorPrompt:action, empty:true},
      {id:'clauses', projectKey:'wanted', prompt:`${action}\nReview MOSS_QUAD_101\nReview MOSS_QUAD_102\nReview MOSS_QUAD_103\nReview MOSS_QUAD_104`, unavailable:true},
      {id:'bytes', projectKey:'wanted', prompt:`${action} ${'界'.repeat(5462)}`, unavailable:true}]}));
  const report = json(f.run(cli, ['eval','replay','--bundle',bundle,'--json']));
  assert.deepEqual(report.cases.map(row => row.returned), [['exact','ordinary'],[],[],[],[]]);
  assert.deepEqual(report.cases.slice(3).map(row => row.path), ['applicable-unavailable','applicable-unavailable']);
});

test('a saturated independent clause is not silently dropped after a proved exact hit', t => {
  const f = isolated(t);
  f.seed(current);
  for (let i = 0; i < 257; i++) f.seed(`Amberx semaphorex ${i}`); // indexed text, never the tokens
  f.db.close();
  const reply = f.run(cli, ranked, 'Investigate RIVER_WRITE_364\nInspect amber semaphore');
  assert.equal(reply.status, 1, reply.stdout);
  assert.equal(reply.stdout, '');
  assert.match(reply.stderr, /ccmem-task-memory-unavailable/);
});

test('a lone ordinary cue cannot spend the complete-store budget of a separate exact result', t => {
  const f = isolated(t);
  const exact = f.seed(current);
  f.db.exec('BEGIN');
  for (let i = 0; i < 4096; i++) f.seed(`humming ${i}`, {scope:'project',key:'foreign'});
  f.db.exec('COMMIT');
  f.db.close();
  const goal = 'Investigate RIVER_WRITE_364\nInspect humming';
  assert.deepEqual(json(f.run(cli, ranked, goal)).memories.map(row => row.id), [exact]);
});

test('the selector owns a single read snapshot while another connection commits between clauses', t => {
  const f = isolated(t);
  f.db.exec('PRAGMA journal_mode=WAL');
  const exact = f.seed(current);
  const ordinary = f.seed('Amber semaphore uses the read-only inspection');
  const writer = new DatabaseSync(f.path);
  t.after(() => { writer.close(); f.db.close(); });
  let searches = 0;
  // Both candidate statements really run in SQLite. Only the moment of the writer's commit is controlled here.
  const reader = { exec: sql => f.db.exec(sql), prepare(sql) {
    const statement = f.db.prepare(sql);
    if (!sql.includes('JOIN main.memories_fts f ON f.memories_fts MATCH term.value')) return statement;
    return {all(...params) {
      if (++searches === 2) writer.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(ordinary);
      return statement.all(...params);
    }};
  }};
  const goal = 'Investigate RIVER_WRITE_364\nInspect amber semaphore';
  const pick = db => selectTaskRecall(db, goal, 'synthetic', {forRun:true,asOf:20}).map(row => row.id);
  assert.deepEqual(pick(reader), [exact, ordinary]);
  assert.equal(searches, 2);
  assert.deepEqual(pick(f.db), [exact]);
});

test('multiple short-Han clauses share one substring scan of the visible store', t => {
  const f = isolated(t);
  t.after(() => f.db.close());
  const release = f.seed('部署 回滚 前检查上一个制品');
  const cache = f.seed('缓存 清理 前检查服务落盘');
  let probes = 0;
  const reader = { exec: sql => f.db.exec(sql), prepare(sql) {
    if (sql.includes('instr(m.content, ?)')) probes++;
    return f.db.prepare(sql);
  }};
  const rows = selectTaskRecall(reader, '排查 部署 回滚\n检查 缓存 清理', 'synthetic', {forRun:true,asOf:20});
  assert.deepEqual(rows.map(row => row.id), [release, cache]);
  assert.equal(probes, 1);
});

test('action recognition never consumes a filename that begins with an English verb', t => {
  const f = isolated(t);
  const filename = 'The runtime reads review.md';
  const right = f.seed(filename);
  f.seed('The runtime stores .md attachments');
  f.db.close();
  for (const goal of ['review.md runtime', 'Inspect review.md runtime', 'Review: review.md runtime']) {
    assert.deepEqual(json(f.run(cli, ranked, goal)).memories.map(row => row.id), [right], goal);
  }
  const run = (goal, enabled) => {
    const session_id = `filename-${enabled}-${goal.length}`;
    const prompt = `${'mangrove '.repeat(260)}\n${goal}`;
    f.configAs(enabled);
    json(f.run(hook, ['prompt-submit'], JSON.stringify({session_id,prompt,cwd:f.cwd})));
    try { return readFileSync(getContextFilePath(f.cwd,session_id),'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  };
  assert.equal(run('review.md runtime', true), run('review.md runtime', false));
  assert.ok(run('Inspect review.md runtime', true).includes(filename));
});

test('line endings cannot open up a fenced excerpt of a request', t => {
  const f = isolated(t);
  const exact = f.seed(current);
  const action = 'Investigate RIVER_WRITE_364';
  f.db.close();
  for (const ending of ['\n','\r\n','\r',' ',' ']) {
    const snippet = `\`\`\`\`log${ending}Copied log\n${action}\n\`\`\`\``;
    assert.deepEqual(json(f.run(cli, ranked, snippet)).memories, [], JSON.stringify(ending));
  }
  assert.deepEqual(json(f.run(cli, ranked, `${'`'.repeat(3)}npm test${'`'.repeat(3)}\n${action}`)).memories.map(row => row.id), [exact]);
});

test('standalone headings do not provide evidence for a bare continuation', t => {
  const f = isolated(t);
  f.seed(current);
  f.db.close();
  for (const header of ['# RIVER_WRITE_364', 'RIVER_WRITE_364\n==============', 'Investigate RIVER_WRITE_364\n--------------']) {
    assert.deepEqual(json(f.run(cli, ranked, `${header}\n\n继续。`)).memories, [], header);
  }
});
