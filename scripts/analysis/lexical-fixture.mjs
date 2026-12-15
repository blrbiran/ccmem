import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema, hasUsableFts } from '../lib/db.mjs';
import { retrieveWithIntent, selectTaskRecall } from '../lib/recall-intent.mjs';
import { LIFECYCLE_FIXTURE_VERSION, replayLifecycleFixture } from './lifecycle-fixture.mjs';
import { LifecycleFixtureError } from './lifecycle-replica.mjs';

export const EVAL_USAGE = 'ccmem eval replay --bundle <synthetic-json> --json';
const MAX_BYTES = 1024 * 1024;
const fixtureVersion = 'ccmem-lexical-fixture-v1';

class InvalidFixture extends Error {}
const requireFixture = (condition, what) => { if (!condition) throw new InvalidFixture(what); };
const text = (value, max) => typeof value === 'string' && value.length <= max && value.trim() !== '';
const time = value => Number.isSafeInteger(value) && value >= 0;
const record = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));
const own = (value, key) => Object.hasOwn(value, key);
const taskPolicy = policy => policy === 'applicable-v1' || policy === 'replacement-v1';

function readFixture(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    requireFixture(stat.isFile() && stat.size <= MAX_BYTES, 'expected a regular file no larger than 1 MiB');
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (!n) break;
      read += n;
    }
    requireFixture(read === stat.size, 'fixture changed during read');
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, read)));
  } catch (error) {
    if (error instanceof InvalidFixture) throw error;
    throw new InvalidFixture('cannot read a UTF-8 JSON fixture');
  } finally { if (fd !== undefined) closeSync(fd); }
}

function validate(bundle) {
  requireFixture(record(bundle, ['version','asOf','memories','cases','policy']) && bundle.version === fixtureVersion &&
    (!own(bundle,'policy') || taskPolicy(bundle.policy)) &&
    time(bundle.asOf) && Array.isArray(bundle.memories) && bundle.memories.length <= 2048 &&
    Array.isArray(bundle.cases) && bundle.cases.length > 0 && bundle.cases.length <= 512, 'invalid fixture header');
  const ids = new Set();
  for (const row of bundle.memories) {
    requireFixture(record(row, ['id','content','projectKey','createdAt','expiresAt', ...(taskPolicy(bundle.policy) ? ['status'] : [])]) &&
      (!own(row,'status') || ['active','superseded'].includes(row.status)) && text(row.id, 96) &&
      !ids.has(row.id) && text(row.content, 4096) && (!own(row,'projectKey') || text(row.projectKey, 256)) &&
      (!own(row,'createdAt') || time(row.createdAt)) && (!own(row,'expiresAt') || time(row.expiresAt)), 'invalid or repeated memory');
    ids.add(row.id);
  }
  const cases = new Set();
  for (const item of bundle.cases) {
    const optional = taskPolicy(bundle.policy) ? ['unavailable'] : [];
    requireFixture(record(item, ['id','prompt','projectKey','required','forbidden','empty','priorPrompt', ...optional]) && text(item.id, 96) &&
      !cases.has(item.id) && text(item.prompt, 32768) && text(item.projectKey, 256) &&
      (!own(item,'priorPrompt') || text(item.priorPrompt, 2000)), 'invalid or repeated case');
    const {required = [], forbidden = [], empty = false, unavailable = false} = item;
    requireFixture(Array.isArray(required) && Array.isArray(forbidden) && typeof empty === 'boolean' &&
      (!own(item, 'unavailable') || unavailable === true) && !(empty && unavailable) &&
      (empty || unavailable ? required.length + forbidden.length === 0 : required.length + forbidden.length > 0),
    'case lacks an unambiguous assertion');
    const labels = [...required, ...forbidden];
    requireFixture(labels.every(id => ids.has(id)) && new Set(labels).size === labels.length, 'unknown, duplicate or conflicting labels');
    cases.add(item.id);
  }
}

async function replay(bundle) {
  const db = new DatabaseSync(':memory:');
  const inheritedFts = process.env.CCMEM_DISABLE_FTS5;
  try {
    delete process.env.CCMEM_DISABLE_FTS5;
    ensureSchema(db);
    requireFixture(hasUsableFts(db), 'fixture replay requires Node SQLite with FTS5');
    const applicable = taskPolicy(bundle.policy);
    const replacement = bundle.policy === 'replacement-v1';
    const insert = db.prepare(`INSERT INTO memories (scope, project_key, type, content, source, last_touched_at, created_at, updated_at, expires_at, status)
      VALUES (?, ?, 'rule', ?, 'user_explicit', ?, ?, ?, ?, ?)`);
    const ids = new Map();
    for (const row of bundle.memories) {
      const created = row.createdAt ?? 0;
      // The old policy projects at load time; the new one sees all rows and owns the as-of predicate.
      if (!applicable && (created > bundle.asOf || (row.expiresAt !== undefined && row.expiresAt <= bundle.asOf))) continue;
      const project = row.projectKey ?? null;
      const saved = insert.run(project === null ? 'global' : 'project', project, row.content, created, created, created,
        applicable ? row.expiresAt ?? null : null, row.status ?? 'active');
      ids.set(Number(saved.lastInsertRowid), row.id);
    }
    const cases = [];
    for (const item of bundle.cases) {
      const outcome = applicable
        ? { rows: selectTaskRecall(db,item.prompt,item.projectKey,{forRun:!replacement,asOf:bundle.asOf,replacement,limit:6}), retrievalPath:bundle.policy }
        : await retrieveWithIntent(db, item.prompt, item.projectKey, {}, {forceLexical:true, relevanceFloor:true}, item.priorPrompt);
      const unavailable = outcome.rows === null;
      const returned = (outcome.rows ?? []).map(row => ids.get(row.id));
      const missing = (item.required ?? []).filter(id => !returned.includes(id));
      const unexpected = item.empty ? returned : returned.filter(id => item.forbidden?.includes(id));
      const path = unavailable ? 'applicable-unavailable' : (outcome.retrievalPath ?? 'empty-query');
      cases.push({id:item.id, path, returned, missing, unexpected,
        ...(unavailable !== (item.unavailable === true) ? {availabilityMismatch:true} : {})});
    }
    return {version:'ccmem-lexical-replay-v1', backend:'fts5', asOf:bundle.asOf, cases,
      passed:cases.every(x => !x.availabilityMismatch && !x.missing.length && !x.unexpected.length)};
  } finally {
    if (inheritedFts !== undefined) process.env.CCMEM_DISABLE_FTS5 = inheritedFts;
    db.close();
  }
}

export async function runFixtureReplay(args, io = process) {
  if (args.length === 1 && args[0] === '--help') { io.stdout.write(`${EVAL_USAGE}\n`); return 0; }
  if (args.length !== 4 || args[0] !== 'replay' || args[1] !== '--bundle' || args[3] !== '--json') {
    io.stderr.write(`usage: ${EVAL_USAGE}\n`);
    return 2;
  }
  try {
    const bundle = readFixture(args[2]);
    let result;
    if (bundle?.version === LIFECYCLE_FIXTURE_VERSION) {
      const inheritedFts = process.env.CCMEM_DISABLE_FTS5;
      try {
        delete process.env.CCMEM_DISABLE_FTS5;
        result = replayLifecycleFixture(bundle);
      } finally {
        if (inheritedFts !== undefined) process.env.CCMEM_DISABLE_FTS5 = inheritedFts;
      }
    } else {
      validate(bundle);
      result = await replay(bundle);
    }
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return result.passed ? 0 : 1;
  } catch (error) {
    if (!(error instanceof InvalidFixture || error instanceof LifecycleFixtureError)) throw error;
    io.stderr.write(`ccmem: E_EVAL_BUNDLE: ${error.message}\n`);
    return 2;
  }
}
