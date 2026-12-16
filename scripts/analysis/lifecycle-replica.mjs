import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireDaemonLock } from '../daemon/lock.mjs';
import { consumeOwnedWrite } from '../daemon/owned-write.mjs';
import { ensureSchema, hasUsableFts } from '../lib/db.mjs';
import { supersedeInTxn } from '../lib/supersede.mjs';
import { writeMemoryRow } from '../lib/memory-row.mjs';

const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_RECORDS = 128;
const FACT_KEY = /^[a-zA-Z0-9_.-]{1,64}$/u;
const STREAM_KEYS = ['project', 'session', 'generation'];

export class LifecycleFixtureError extends Error {}

function requireFixture(condition, reason) {
  if (!condition) throw new LifecycleFixtureError(reason);
}

function objectWith(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
}

function text(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max && value.isWellFormed() && !value.includes('\0');
}

function validateEvent(event, seq) {
  if (event?.kind === 'other') {
    requireFixture(objectWith(event,['kind','text']) && text(event.text,8192), 'invalid other event');
    return;
  }
  const kind = event?.kind;
  const revert = kind === 'revert';
  const hasPrevious = revert || kind === 'replace';
  const keys = ['kind','fact',...(revert ? [] : ['content']),...(hasPrevious ? ['previous'] : [])];
  requireFixture((hasPrevious || kind === 'assert') && objectWith(event,keys) &&
    typeof event.fact === 'string' && FACT_KEY.test(event.fact) && (revert || text(event.content,500)) &&
    (!hasPrevious || (Number.isSafeInteger(event.previous) && event.previous > 0 && event.previous < seq)), 'invalid fact event');
}

export function encodeLifecycleRecords(records) {
  requireFixture(Array.isArray(records) && records.length > 0 && records.length <= MAX_RECORDS, 'invalid record count');
  return records.map((event,index) => {
    const seq = index + 1;
    validateEvent(event,seq);
    return Buffer.from(`${JSON.stringify({seq,...event})}\n`);
  });
}

function readWindow(path, initially, sealed, from, through) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireFixture(stat.isFile() && stat.dev === initially.dev && stat.ino === initially.ino &&
      stat.size <= sealed.length && stat.size >= through, 'source identity or size changed');
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const length = readSync(fd, bytes, read, bytes.length - read, read);
      requireFixture(length > 0,'source ended during read');
      read += length;
    }
    // Verify the entire observed prefix, including already consumed ranges.
    requireFixture(bytes.equals(sealed.subarray(0,bytes.length)), 'source bytes changed');
    requireFixture(from === 0 || bytes[from - 1] === 10, 'window starts inside a record');
    const end = through === from ? from : Math.max(from, bytes.subarray(0,through).lastIndexOf(10) + 1);
    return {end, observedSize:bytes.length, bytes:bytes.subarray(from,end)};
  } finally {
    closeSync(fd);
  }
}

function decodeWindow(bytes) {
  if (bytes.length === 0) return [];
  try {
    const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes);
    return text.slice(0,-1).split('\n').map(line => {
      const row = JSON.parse(line);
      requireFixture(row !== null && typeof row === 'object' && !Array.isArray(row) &&
        Object.hasOwn(row,'seq'), 'record lacks sequence');
      const {seq, ...event} = row;
      requireFixture(Number.isSafeInteger(seq) && seq > 0, 'invalid record sequence');
      validateEvent(event,seq);
      return {seq,event};
    });
  } catch (error) {
    if (error instanceof LifecycleFixtureError) throw error;
    throw new LifecycleFixtureError('invalid complete UTF-8 JSON record');
  }
}

function applyFact(db, {seq,event}, stream, asOf) {
  if (event.kind === 'other') return;
  const current = db.prepare(`SELECT i.seq, i.memory_id, i.kind, i.previous FROM lifecycle_identity i
    JOIN memories m ON m.id = i.memory_id WHERE i.fact = ? AND m.scope = 'project'
    AND m.project_key = ? AND m.status = 'active' LIMIT 2`).all(event.fact,stream.project);
  requireFixture(event.kind === 'assert' ? current.length === 0 :
    current.length === 1 && current[0].seq === event.previous, 'unexpected current revision');

  let content = event.content;
  if (event.kind === 'revert') {
    requireFixture(current[0].kind === 'replace', 'revert target is not a replacement');
    const original = db.prepare(`SELECT m.content FROM lifecycle_identity i JOIN memories m ON m.id = i.memory_id
      WHERE i.seq = ? AND i.fact = ? AND m.scope = 'project' AND m.project_key = ?
      AND m.status = 'superseded' AND m.superseded_by = ?`).get(current[0].previous,event.fact,stream.project,current[0].memory_id);
    requireFixture(original, 'replacement predecessor unavailable');
    content = original.content;
  }
  const id = writeMemoryRow(db, {
    scope:'project', project_key:stream.project, type:'rule', content,
    temporal_type:null, expires_at:null, expire_reason:null, summary_meta:null, embedding:null, embedding_sig:null,
    pinned:0, source:'user_explicit', trust_score:1, consolidation_depth:0, parent_ids:null, status:'active', tags:'[]',
    decay_status:'active', quarantined_at:null, last_touched_at:asOf, origin_agent:null, session_id:stream.session,
    transcript_path:null, created_at:asOf, updated_at:asOf
  });
  if (current.length) supersedeInTxn(db,{oldId:current[0].memory_id,newId:id,by:'lifecycle-fixture'});
  db.prepare('INSERT INTO lifecycle_identity (seq,fact,memory_id,kind,previous) VALUES (?,?,?,?,?)')
    .run(seq,event.fact,id,event.kind,event.previous ?? null);
}

/** Isolated evaluator store. The controller owns the seal, never the consume request. */
export function openLifecycleReplica({stream, sourceBytes, asOf}) {
  requireFixture(objectWith(stream,STREAM_KEYS) && STREAM_KEYS.every(key => text(stream[key],256)), 'invalid stream identity');
  requireFixture(Number.isSafeInteger(asOf) && asOf >= 0, 'invalid observation time');
  requireFixture(Buffer.isBuffer(sourceBytes) && sourceBytes.length <= MAX_SOURCE_BYTES, 'source exceeds 64 KiB');
  const boundStream = {...stream};
  const sealed = Buffer.from(sourceBytes);
  const root = mkdtempSync(join(tmpdir(),'ccmem-lifecycle-'));
  let db;
  try {
    const source = join(root,'source.jsonl');
    const database = join(root,'global.db');
    writeFileSync(source,'',{flag:'wx',mode:0o600});
    writeFileSync(database,'',{flag:'wx',mode:0o600});
    const inode = statSync(source);
    db = new DatabaseSync(database);
    ensureSchema(db);
    requireFixture(hasUsableFts(db),'lifecycle replay requires SQLite FTS5');
    db.exec(`CREATE TABLE lifecycle_progress (at_byte INTEGER NOT NULL, seq INTEGER NOT NULL);
      INSERT INTO lifecycle_progress VALUES (0,0);
      CREATE TABLE lifecycle_identity (
        seq INTEGER PRIMARY KEY, fact TEXT NOT NULL, memory_id INTEGER UNIQUE NOT NULL REFERENCES memories(id),
        kind TEXT NOT NULL, previous INTEGER REFERENCES lifecycle_identity(seq));
      CREATE TABLE lifecycle_receipt (
        start_byte INTEGER NOT NULL, end_byte INTEGER NOT NULL, digest TEXT NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY(start_byte,end_byte));`);
    const {credential} = acquireDaemonLock(db);
    return {
      db, source, database, credential,
      consume({stream:claimed, from, through}, owner) {
        requireFixture(objectWith(claimed,STREAM_KEYS) && STREAM_KEYS.every(key => claimed[key] === boundStream[key]), 'source identity mismatch');
        requireFixture(Number.isSafeInteger(from) && Number.isSafeInteger(through) &&
          from >= 0 && through >= from && through <= sealed.length, 'invalid source offsets');
        const window = readWindow(source,inode,sealed,from,through);
        const records = decodeWindow(window.bytes);
        const digest = createHash('sha256').update(window.bytes).digest('hex');
        return consumeOwnedWrite(db,{root,credential:owner},conn => {
          const progress = conn.prepare('SELECT at_byte,seq FROM lifecycle_progress').get();
          requireFixture(progress.at_byte <= window.observedSize, 'committed source suffix is missing');
          const receipt = conn.prepare('SELECT digest,seq FROM lifecycle_receipt WHERE start_byte = ? AND end_byte = ?').get(from,window.end);
          if (receipt) {
            requireFixture(receipt.digest === digest, 'receipt digest mismatch');
            return {end:window.end,seq:receipt.seq,replayed:true};
          }
          requireFixture(progress.at_byte === from, 'source cursor mismatch');
          let seq = progress.seq;
          for (const record of records) {
            requireFixture(record.seq === seq + 1, 'source sequence mismatch');
            applyFact(conn,record,boundStream,asOf);
            seq = record.seq;
          }
          if (records.length) {
            conn.prepare('UPDATE lifecycle_progress SET at_byte = ?, seq = ?').run(window.end,seq);
            conn.prepare('INSERT INTO lifecycle_receipt VALUES (?,?,?,?)').run(from,window.end,digest,seq);
          }
          return {end:window.end,seq,replayed:false};
        }).result;
      },
      close() {
        try { db.close(); } finally { rmSync(root,{recursive:true,force:true}); }
      }
    };
  } catch (error) {
    try { db?.close(); } finally { rmSync(root,{recursive:true,force:true}); }
    throw error;
  }
}
