import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { cmdRevert } from '../../scripts/lib/cmd/revert.mjs';
import { selectTaskRecall } from '../../scripts/lib/recall-intent.mjs';
import { supersedeInTxn } from '../../scripts/lib/supersede.mjs';
import { runSummarizePending } from '../../scripts/daemon/tasks/summarize-pending.mjs';

const oldRule='BIRCH_LEDGER_187: use the blue ledger';
const newRule='BIRCH_LEDGER_187: use the amber ledger instead';
const scope='demo/project';

// Transcript cursor (#743): extraction reads the unread prefix in 16,000-character chunks, not the last 4,000 characters,
// so the middle rule the tail window used to drop now reaches the model.
test('summarization keeps an explicit middle rule the old tail window dropped', async t=>{
  const root=mkdtempSync(join(tmpdir(),'memory-middle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  process.env.CCMEM_DATA_ROOT=root;
  process.env.CCMEM_TEST_MODE='1';
  writeFileSync(join(root,'config.json'),JSON.stringify({embedding:{enabled:false},summarize:{min_transcript_after_clean:1}}),{mode:0o600});
  const transcript=join(root,'session.jsonl');
  const entries=['A synthetic session starts.',oldRule,'Ordinary progress without a durable observation. '.repeat(160),'Final synthetic acknowledgment.'];
  writeFileSync(transcript,entries.map((text,i)=>JSON.stringify({type:i===3?'assistant':'user',message:{role:i===3?'assistant':'user',content:[{type:'text',text}]}})).join('\n')+'\n',{mode:0o600});
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close()); ensureSchema(db);
  db.prepare('INSERT INTO session_context(session_id,project_key,tool_calls,message_count,duration_ms,last_seq,updated_at) VALUES (?,?,0,4,0,4,1)').run('synthetic-middle',scope);
  const payload=JSON.stringify({session_id:'synthetic-middle',transcript_path:transcript,last_message_seq:4,llm_output:'{"synthesized":[]}'});
  const result=db.prepare("INSERT INTO tasks(type,payload,scheduled_for,enqueued_at,status) VALUES ('summarize_pending',?,1,1,'queued')").run(payload);
  await runSummarizePending(db,db.prepare('SELECT * FROM tasks WHERE id=?').get(result.lastInsertRowid));
  const {details}=db.prepare("SELECT details FROM audit_log WHERE action='summarize_pending_applied'").get();
  const {transcript_excerpt:excerpt}=JSON.parse(details);
  assert.ok(excerpt.includes(entries[3]));
  assert.ok(excerpt.includes(oldRule));
});

test('a fixture-only coverage receipt can commit with a replacement, but legacy revert exposes both values', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close()); ensureSchema(db);
  db.exec(`CREATE TEMP TABLE receipt(scope TEXT,source TEXT,lo INTEGER,hi INTEGER,digest TEXT, PRIMARY KEY(scope,source,lo,hi))`);
  const insert=db.prepare(`INSERT INTO memories(scope,project_key,type,content,source,created_at,updated_at,last_touched_at)
    VALUES ('project',?,'rule',?,'user_explicit',1,1,1)`);
  const oldId=Number(insert.run(scope,oldRule).lastInsertRowid);
  const current=()=>selectTaskRecall(db,'Investigate BIRCH_LEDGER_187',scope,{forRun:true}).map(row=>row.content);
  const source='synthetic-host:branch-1';
  const count=table=>db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  function consume(lo,bytes,fail=false) {
    const hi=lo+Buffer.byteLength(bytes);
    const digest=createHash('sha256').update(bytes).digest('hex');
    db.exec('BEGIN');
    try {
      const prior=db.prepare('SELECT digest FROM receipt WHERE scope=? AND source=? AND lo=? AND hi=?').get(scope,source,lo,hi);
      if (prior && prior.digest!==digest) throw new Error('window changed');
      if (!prior) {
        if (lo===0) supersedeInTxn(db,{oldId,newId:Number(insert.run(scope,newRule).lastInsertRowid),by:'fixture'});
        db.prepare('INSERT INTO receipt VALUES (?,?,?,?,?)').run(scope,source,lo,hi,digest);
      }
      if (fail) throw new Error('interrupted before commit');
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
  }
  assert.deepEqual(current(),[oldRule]);
  assert.throws(()=>consume(0,newRule,true),/interrupted/);
  assert.deepEqual(current(),[oldRule]);
  assert.deepEqual([count('memories'),count('receipt'),count('audit_log')],[1,0,0]);
  consume(0,newRule);
  assert.deepEqual(current(),[newRule]);
  consume(0,newRule);
  assert.deepEqual([count('memories'),count('receipt'),count('audit_log')],[2,1,1]);
  assert.throws(()=>consume(0,newRule.replace('amber','white')),/window changed/);
  consume(Buffer.byteLength(newRule),'later unprocessed suffix');
  assert.equal(count('receipt'),2);
  assert.equal(cmdRevert(db,{id:String(oldId)}).status,'restored');
  assert.deepEqual(current().sort(),[newRule,oldRule].sort());
});
