import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {acquireDaemonLock, releaseDaemonLock} from '../../scripts/daemon/lock.mjs';
import {replayLifecycleFixture} from '../../scripts/analysis/lifecycle-fixture.mjs';
import {encodeLifecycleRecords, openLifecycleReplica} from '../../scripts/analysis/lifecycle-replica.mjs';

const stream = {project:'fixture/project',session:'origin',generation:'main'};
const asOf = 1234;
const query = 'Inspect SHELF_ORDER_821';
const a = {kind:'assert',fact:'sort',content:'Use amber bins for SHELF_ORDER_821.'};
const b = {kind:'replace',fact:'sort',previous:1,content:'Use green bins for SHELF_ORDER_821.'};
const x = {kind:'assert',fact:'hours',content:'Open at midday for HOURS_830.'};
const c = {kind:'replace',fact:'sort',previous:2,content:'Use red bins for SHELF_ORDER_821.'};
const revert = previous => ({kind:'revert',fact:'sort',previous});

function state(db) {
  return {rows:db.prepare('SELECT id,content,status,superseded_by FROM memories ORDER BY id').all(),
    ledger:db.prepare('SELECT seq,fact,memory_id FROM lifecycle_identity ORDER BY seq').all(),
    progress:db.prepare('SELECT * FROM lifecycle_progress').get(),
    receipts:db.prepare('SELECT * FROM lifecycle_receipt ORDER BY start_byte,end_byte').all(),
    audit:db.prepare("SELECT * FROM audit_log WHERE action='memory_replaced' ORDER BY id").all()};
}

function withSource(lines, run) {
  const sourceBytes = Buffer.concat(lines);
  const replica = openLifecycleReplica({stream,sourceBytes,asOf});
  const other = new DatabaseSync(replica.database);
  const end = lines.slice(0,-1).reduce((size,line) => size + line.length,0);
  const last = {stream,from:end,through:sourceBytes.length};
  try {
    writeFileSync(replica.source,sourceBytes);
    replica.consume({stream,from:0,through:end},replica.credential);
    return run(replica,other,last);
  } finally { try { other.close(); } finally { replica.close(); } }
}

const withRecords = (events,run) => withSource(encodeLifecycleRecords(events),run);

test('the first reversal creates a new row with the exact previous value and replay cannot create another', () => {
  withRecords([a,b,x,c,revert(4)], (replica,other,last) => {
    const out = replica.consume(last,replica.credential);
    assert.deepEqual(out,{end:last.through,seq:5,replayed:false});
    const after = state(other);
    assert.deepEqual(after.rows.map(row => [row.id,row.content,row.status,row.superseded_by]),[
      [1,a.content,'superseded',2],[2,b.content,'superseded',4],[3,x.content,'active',null],
      [4,c.content,'superseded',5],[5,b.content,'active',null]]);
    assert.equal(after.audit.length,3);
    assert.equal(after.receipts.length,2);
    assert.deepEqual({...after.progress},{at_byte:last.through,seq:5});
    assert.deepEqual(replica.consume(last,replica.credential),{...out,replayed:true});
    assert.deepEqual(state(other),after);
  });
});

test('lifecycle replay returns just the new revision under both recall ports', () => {
  const result = replayLifecycleFixture({version:'ccmem-lifecycle-fixture-v1',asOf,stream,query,
    records:[a,b,x,c,revert(4)],stages:[{through:4,expected:[4]},{through:5,expected:[5]},{through:5,expected:[5]}]});
  assert.equal(result.passed,true);
  assert.deepEqual(result.stages.map(({ranked,interactive,foreign,replayed}) => [ranked,interactive,foreign,replayed]),[
    [[4],[4],[],false],[[5],[5],[],false],[[5],[5],[],true]]);
});

for (const [label,events,reason] of [
  ['stale target', [a,b,x,c,revert(2)], /unexpected current revision/],
  ['other fact target', [a,b,x,{kind:'revert',fact:'hours',previous:2}], /unexpected current revision/],
  ['assert target', [a,revert(1)], /revert target is not a replacement/],
  ['revert target', [a,b,revert(2),revert(3)], /revert target is not a replacement/],
]) test(`${label} cannot alter rows, progress, audit or receipts`, () => withRecords(events,(replica,other,last) => {
  const before = state(other);
  assert.throws(() => replica.consume(last,replica.credential),reason);
  assert.deepEqual(state(other),before);
}));

for (const [label,event] of [['caller content',{...revert(2),content:'Untrusted'}],['future sequence',revert(4)]]) {
  test(`a revert with ${label} is refused by both encoder and sealed decoder`, () => {
    assert.throws(() => encodeLifecycleRecords([a,b,event]),/invalid fact event/);
    const suffix = Buffer.from(`${JSON.stringify({seq:3,...event})}\n`);
    withSource([...encodeLifecycleRecords([a,b]),suffix],(replica,other,last) => {
      const before = state(other);
      assert.throws(() => replica.consume(last,replica.credential),/invalid fact event/);
      assert.deepEqual(state(other),before);
    });
  });
}

test('a failed revert receipt rolls back the retirement, restored row and cursor', () => withRecords([a,b,revert(2)], (replica,other,last) => {
  const before = state(other);
  other.exec("CREATE TRIGGER refuse_receipt BEFORE INSERT ON lifecycle_receipt BEGIN SELECT RAISE(ABORT,'fixture refused receipt'); END");
  assert.throws(() => replica.consume(last,replica.credential), /fixture refused receipt/);
  assert.deepEqual(state(other),before);
}));

test('both revert and replay require the bound stream and current writer', () => withRecords([a,b,revert(2)], (replica,other,last) => {
  const foreign = {...last,stream:{...stream,generation:'side'}};
  const before = state(other);
  releaseDaemonLock(other,replica.credential);
  const {credential} = acquireDaemonLock(other);
  assert.throws(() => replica.consume(foreign,credential),/source identity mismatch/);
  assert.throws(() => replica.consume(last,replica.credential),/owner credential lost/);
  assert.deepEqual(state(other),before);
  assert.equal(replica.consume(last,credential).replayed,false);
  const after = state(other);
  assert.throws(() => replica.consume(foreign,credential),/source identity mismatch/);
  assert.throws(() => replica.consume(last,replica.credential),/owner credential lost/);
  assert.equal(replica.consume(last,credential).replayed,true);
  assert.deepEqual(state(other),after);
}));
