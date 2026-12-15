import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, truncateSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { acquireDaemonLock, releaseDaemonLock } from '../../scripts/daemon/lock.mjs';
import { cmdTaskMemoryExport } from '../../scripts/lib/cmd/export.mjs';
import { selectTaskRecall } from '../../scripts/lib/recall-intent.mjs';
import { encodeLifecycleRecords, openLifecycleReplica } from '../../scripts/analysis/lifecycle-replica.mjs';

const stream = {project:'fixture/project', session:'session-a', generation:'branch-a'};
const initial = {kind:'assert', fact:'sort-order', content:'Use amber bins for SHELF_ORDER_821.'};
const next = {kind:'replace', fact:'sort-order', previous:1, content:'Use gröna bins for SHELF_ORDER_821.'};
const asOf = 10_123;

function withReplica(events, run) {
  const [first,second,third] = encodeLifecycleRecords(events);
  const full = Buffer.concat([first,second,...(third ? [third] : [])]);
  const replica = openLifecycleReplica({stream,sourceBytes:full,asOf});
  const other = new DatabaseSync(replica.database);
  const begin = {stream,from:0,through:first.length};
  const advance = {stream,from:first.length,through:first.length + second.length};
  try {
    return run({replica,other,begin,advance,full,first,second});
  } finally { try { other.close(); } finally { replica.close(); } }
}

function state(db) {
  return {
    memories:db.prepare('SELECT content,status FROM memories ORDER BY id').all().map(row => [row.content,row.status]),
    audit:db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='memory_replaced'").get().n,
    receipts:db.prepare('SELECT count(*) AS n FROM lifecycle_receipt').get().n,
    revisions:db.prepare('SELECT count(*) AS n FROM lifecycle_identity').get().n,
    seq:db.prepare('SELECT seq FROM lifecycle_progress').get().seq
  };
}

const before = {memories:[[initial.content,'active']],audit:0,receipts:1,revisions:1,seq:1};
const after = {memories:[[initial.content,'superseded'],[next.content,'active']],audit:1,receipts:2,revisions:2,seq:2};

test('a foreign branch or late range cannot establish or advance the stream', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  assert.throws(() => replica.consume({...begin,stream:{...stream,generation:'foreign'}},replica.credential), /source identity mismatch/);
  assert.throws(() => replica.consume(advance,replica.credential), /source cursor mismatch/);
  assert.deepEqual(state(other),{memories:[],audit:0,receipts:0,revisions:0,seq:0});
  replica.consume(begin,replica.credential);
  replica.consume(advance,replica.credential);
  assert.deepEqual(state(other),after);
}));

test('a same-length rewrite of an already committed line refuses even a later intact range', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  replica.consume(begin,replica.credential);
  const changed = Buffer.from(full);
  changed[changed.indexOf('amber')] = 'x'.charCodeAt(0);
  writeFileSync(replica.source,changed);
  assert.throws(() => replica.consume(advance,replica.credential), /source bytes changed/);
  assert.throws(() => replica.consume(begin,replica.credential), /source bytes changed/);
  assert.deepEqual(state(other),before);
}));

test('a partial UTF-8 suffix leaves progress at the earlier LF until the full record arrives', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full,first,second} = fixture;
  const split = first.length + second.indexOf(Buffer.from('ö')) + 1;
  appendFileSync(replica.source,full.subarray(0,split));
  let result;
  assert.doesNotThrow(() => { result = replica.consume({...begin,through:split},replica.credential); });
  assert.deepEqual(result,{end:first.length,seq:1,replayed:false});
  assert.deepEqual(replica.consume({...advance,through:split},replica.credential),{end:first.length,seq:1,replayed:false});
  assert.deepEqual(state(other),before);
  appendFileSync(replica.source,full.subarray(split));
  replica.consume(advance,replica.credential);
  assert.deepEqual(state(other),after);
}));

test('complete malformed UTF-8 or a sequence gap never becomes committed evidence', () => {
  const initialLine = Buffer.from(`${JSON.stringify({seq:2,...initial})}\n`);
  for (const [sourceBytes, reason] of [[Buffer.from([0xc0,10]),/invalid complete UTF-8/],[initialLine,/source sequence mismatch/]]) {
    const replica = openLifecycleReplica({stream,sourceBytes,asOf});
    try {
      appendFileSync(replica.source,sourceBytes);
      assert.throws(() => replica.consume({stream,from:0,through:sourceBytes.length},replica.credential),reason);
      assert.deepEqual(state(replica.db),{memories:[],audit:0,receipts:0,revisions:0,seq:0});
    } finally { replica.close(); }
  }
});

test('a receipt failure rolls back the old state, new row, audit and cursor together', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  replica.consume(begin,replica.credential);
  other.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON lifecycle_receipt BEGIN
    SELECT RAISE(ABORT,'fixture receipt rejected'); END`);
  assert.throws(() => replica.consume(advance,replica.credential), /fixture receipt rejected/);
  assert.deepEqual(state(other),before);
  const query = 'Inspect SHELF_ORDER_821';
  assert.deepEqual(cmdTaskMemoryExport(other,{projectKey:stream.project,query,asOf}).memories.map(row => row.content),[initial.content]);
  assert.deepEqual(selectTaskRecall(other,query,stream.project,{asOf,replacement:true}).map(row => row.content),[initial.content]);
  assert.equal(other.prepare('SELECT at_byte FROM lifecycle_progress').get().at_byte,begin.through);
  assert.equal(other.prepare('SELECT superseded_by FROM memories').get().superseded_by,null);
  other.exec('DROP TRIGGER reject_receipt');
  replica.consume(advance,replica.credential);
  assert.deepEqual(state(other),after);
  const links = other.prepare('SELECT id,superseded_by FROM memories ORDER BY id').all();
  assert.equal(links[0].superseded_by,links[1].id);
}));

test('an active competing writer and an old credential cannot consume a valid next window', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  replica.consume(begin,replica.credential);
  other.exec('BEGIN IMMEDIATE');
  try { assert.throws(() => replica.consume(advance,replica.credential), /locked|busy/); }
  finally { other.exec('ROLLBACK'); }
  assert.deepEqual(state(other),before);
  releaseDaemonLock(other,replica.credential);
  const {credential} = acquireDaemonLock(other);
  assert.throws(() => replica.consume(advance,replica.credential), /owner credential lost/);
  assert.throws(() => replica.consume(begin,replica.credential), /owner credential lost/);
  replica.consume(advance,credential);
  assert.equal(replica.consume(advance,credential).replayed,true);
  assert.equal(replica.consume(begin,credential).seq,1);
  assert.deepEqual(state(other),after);
}));

test('an already superseded predecessor cannot be replaced by another later record', () => withReplica([initial,next,
  {...next,content:'Use red bins for SHELF_ORDER_821.'}], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  replica.consume(begin,replica.credential);
  replica.consume(advance,replica.credential);
  assert.throws(() => replica.consume({stream,from:advance.through,through:full.length},replica.credential), /unexpected current revision/);
  assert.deepEqual(state(other),after);
}));

test('a correction to one fact does not compete with another fact in the same project', () => withReplica([initial,
  {kind:'assert',fact:'access-hours',content:'Use morning hours for SHELF_HOURS_822.'},next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  assert.doesNotThrow(() => replica.consume({...begin,through:advance.through},replica.credential));
  replica.consume({stream,from:advance.through,through:full.length},replica.credential);
  assert.deepEqual(cmdTaskMemoryExport(other,{projectKey:stream.project,query:'Inspect SHELF_ORDER_821',asOf}).memories.map(row => row.content),[next.content]);
  assert.deepEqual(cmdTaskMemoryExport(other,{projectKey:stream.project,query:'Inspect SHELF_HOURS_822',asOf}).memories.map(row => row.content),['Use morning hours for SHELF_HOURS_822.']);
}));

test('receipt mismatch or loss of a committed suffix refuses an earlier replay', () => withReplica([initial,next], fixture => {
  const {replica,other,begin,advance,full} = fixture;
  appendFileSync(replica.source,full);
  replica.consume(begin,replica.credential);
  replica.consume(advance,replica.credential);
  other.exec("UPDATE lifecycle_receipt SET digest='changed' WHERE start_byte=0");
  assert.throws(() => replica.consume(begin,replica.credential), /receipt digest mismatch/);
  truncateSync(replica.source,begin.through);
  assert.throws(() => replica.consume(begin,replica.credential), /committed source suffix is missing/);
  assert.deepEqual(state(other),after);
}));
