import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream, lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { boundedRunMemoryExport, cmdTaskMemoryExport, encodeTaskMemoryExport, readTaskQuery } from '../../lib/cmd/export.mjs';
import { getSchemaVersion, hasMaintainedTrigramFts, latestMigrationVersion } from '../../lib/db.mjs';
import { defaultDataRoot, defaultEvalDir } from '../../lib/paths.mjs';

const INPUT = 'ccmem-orca-consumer-input-v1';
const PROTOCOL = 'orca-memory-evaluator-v1';
const HASH = /^[a-f0-9]{64}$/;
const MAX_ARTIFACT = 32 * 1024 * 1024;
const MAX_CASES = 1000;
const MAX_CASE_BYTES = 16 * 1024 * 1024;
const RESPONSE_BYTES = 16 * 1024;
const DEFAULT_TRANSPORT_BYTES = 64 * 1024 * 1024;
const fail = (reason) => new Error(`E_EVAL_BUNDLE: ${reason}`);
const workerError = (reason) => new Error(`E_EVAL_ORCA_WORKER: ${reason}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function inside(root, name) {
  const rel = path.relative(root, name);
  return rel === '' || rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function roots(name, inputEvaluator) {
  const root = process.env.CCMEM_EVAL_DIR;
  const home = homedir();
  const protectedPaths = [defaultDataRoot(home), defaultEvalDir(home), path.join(home, '.claude', 'projects'),
    process.env.CCMEM_DATA_ROOT, process.env.CCMEM_CONFIG_PATH].filter(Boolean).flatMap((value) => {
    try { return [path.resolve(value), realpathSync(value)]; } catch { return [path.resolve(value)]; }
  });
  const protectedAt = (target) => protectedPaths.some((p) => inside(p, target));
  if (!root || !path.isAbsolute(root) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name ?? '')) throw fail('an isolated CCMEM_EVAL_DIR and one bundle name are required');
  if (!path.isAbsolute(inputEvaluator ?? '')) throw workerError('an explicit absolute evaluator is required');
  let dir, scratchParent;
  try {
    const canonical = realpathSync(root);
    dir = path.join(canonical, name);
    scratchParent = realpathSync(tmpdir());
    if (canonical === realpathSync(home) || canonical === path.parse(canonical).root || protectedAt(dir) || protectedAt(path.join(root, name))
      || !lstatSync(dir).isDirectory() || realpathSync(dir) !== dir || protectedAt(scratchParent) || inside(dir, scratchParent)) {
      throw fail('unsafe or non-isolated inputs');
    }
  } catch { throw fail('unsafe or unavailable isolated inputs'); }
  let evaluator;
  try {
    evaluator = path.join(realpathSync(path.dirname(inputEvaluator)), path.basename(inputEvaluator));
    if (inside(dir, evaluator) || protectedAt(evaluator) || !lstatSync(evaluator).isFile()) throw workerError('unsafe evaluator');
  } catch { throw workerError('evaluator is unavailable or not a separate regular file'); }
  return { dir, scratchParent, evaluator, protectedAt };
}

async function withInput(file, max, consume) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error('invalid input file');
    return await consume(fd, stat.size);
  } finally { await fd.close(); }
}

function boundedRead(file, max) {
  return withInput(file, max, async (fd, size) => {
    const sink = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < sink.length) {
      const { bytesRead } = await fd.read(sink, offset, sink.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('input changed');
    return sink.subarray(0, size);
  });
}

function stage(file, dest, max, expected) {
  return withInput(file, max, async (fd, size) => {
    const hash = createHash('sha256');
    let seen = 0;
    await pipeline(fd.createReadStream({ autoClose: false }), async function* (body) {
      for await (const chunk of body) {
        seen += chunk.length;
        if (seen > size) throw new Error('input grew');
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
    const actual = hash.digest('hex');
    if (seen !== size || expected !== undefined && actual !== expected) throw new Error('input digest changed');
    return actual;
  });
}

function parseCases(cases) {
  const rows = utf8(cases).trimEnd().split('\n');
  if (rows.length > MAX_CASES) throw new Error('too many cases');
  const seen = new Set();
  return rows.map((line) => {
    const row = JSON.parse(line);
    if (!isRecord(row) || typeof row.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(row.id) || seen.has(row.id)
      || typeof row.projectKey !== 'string' || !row.projectKey.trim() || Buffer.byteLength(row.projectKey) > 512 || row.projectKey.includes('\0')
      || typeof row.prompt !== 'string' || Buffer.byteLength(row.prompt) > 16 * 1024) throw new Error('invalid case');
    seen.add(row.id);
    return { id: row.id, projectKey: row.projectKey, prompt: row.prompt };
  });
}

async function frozenInputs(root, scratch) {
  const snapshot = path.join(scratch, 'snapshot.db');
  let manifest, manifestDigest, cases;
  const name = (file) => {
    const target = path.join(root.dir, file);
    if (root.protectedAt(target) || realpathSync(root.dir) !== root.dir) throw fail(`${file} is not an allowed isolated input`);
    return target;
  };
  try {
    const bytes = await boundedRead(name('manifest.json'), 4096);
    manifestDigest = sha256(bytes);
    manifest = JSON.parse(utf8(bytes));
    if (manifest.schema !== INPUT || manifest.schemaVersion !== latestMigrationVersion() || !Number.isSafeInteger(manifest.asOf) || manifest.asOf <= 0
      || !isRecord(manifest.files) || Object.keys(manifest.files).length !== 2
      || !['snapshot.db', 'cases.jsonl'].every((key) => typeof manifest.files[key] === 'string' && HASH.test(manifest.files[key]))) throw new Error('invalid manifest');
  } catch { throw fail('manifest.json needs the current synthetic schema and two file digests'); }
  try { await stage(name('snapshot.db'), snapshot, 4 * 1024 ** 3, manifest.files['snapshot.db']); }
  catch { throw fail('snapshot.db did not match the isolated manifest'); }
  try {
    const bytes = await boundedRead(name('cases.jsonl'), MAX_CASE_BYTES);
    if (sha256(bytes) !== manifest.files['cases.jsonl']) throw new Error('case digest');
    cases = parseCases(bytes);
  } catch { throw fail('cases.jsonl did not match the isolated manifest or case schema'); }
  return { manifest, manifestDigest, cases, snapshot };
}

function readSnapshot(file, schema) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (getSchemaVersion(db) !== schema) throw fail('snapshot.db has the wrong physical schema');
    if (!hasMaintainedTrigramFts(db)) throw fail('snapshot.db cannot prove maintained trigram FTS');
    db.exec('PRAGMA query_only=ON; BEGIN');
    db.prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? LIMIT 1').get('"ccmem"');
    return db;
  } catch (error) {
    db.close();
    if (error.message.startsWith('E_EVAL_BUNDLE:')) throw error;
    throw fail('snapshot.db cannot prove readable trigram FTS');
  }
}

async function* frames(stream) {
  let pending = Buffer.alloc(0);
  for await (const data of stream) {
    let start = 0;
    for (;;) {
      const end = data.indexOf(10, start);
      const part = end < 0 ? data.subarray(start) : data.subarray(start, end);
      if (pending.length + part.length > RESPONSE_BYTES) throw workerError('oversized response');
      if (end < 0) { pending = Buffer.concat([pending, part]); break; }
      let frame;
      try { frame = JSON.parse(utf8(pending.length ? Buffer.concat([pending, part]) : part)); }
      catch { throw workerError('malformed response'); }
      pending = Buffer.alloc(0);
      start = end + 1;
      yield frame;
    }
  }
  if (pending.length) throw workerError('unterminated response');
}

function outcome(frame, id) {
  if (!isRecord(frame) || frame.id !== id || !['delivered', 'none', 'error'].includes(frame.state)
    || !Array.isArray(frame.ids) || frame.ids.length > 1200 || !frame.ids.every((item) => Number.isSafeInteger(item) && item > 0)
    || new Set(frame.ids).size !== frame.ids.length || !Number.isSafeInteger(frame.bytes) || !Number.isSafeInteger(frame.tokens)) throw workerError('unexpected response');
  const { bytes, tokens, state, ids, reason } = frame;
  if (state === 'delivered' ? ids.length === 0 || bytes <= 0 || bytes > 8192 || tokens <= 0 || tokens > 1200 || reason !== undefined
    : ids.length > 0 || bytes !== 0 || tokens !== 0 || (state === 'none' ? !['no-project-memory', 'none-selected'].includes(reason)
      : typeof reason !== 'string' || !/^(?:too-large|ccmem-failed:[a-z0-9_-]{1,100})$/i.test(reason))) throw workerError('invalid result');
  return { state, ids, bytes, tokens, ...(reason === undefined ? {} : { reason }) };
}

function transport(wire, code) {
  return wire === null ? { kind: 'unavailable', ...(code === undefined ? {} : { code }) }
    : { kind: 'stdout', base64: Buffer.from(wire, 'utf8').toString('base64') };
}

async function evaluate(db, artifact, cwd, cases, asOf) {
  const child = spawn(process.execPath, [artifact], { cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  const finished = new Promise((resolve) => child.once('close', resolve));
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const received = frames(child.stdout);
  try {
    const boot = (await received.next()).value;
    if (boot?.schema !== PROTOCOL || typeof boot.revision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(boot.revision)) throw workerError('unrecognized handshake');
    let id = 0;
    async function read(ranked, goal, wire, code) {
      const expected = ++id;
      const line = JSON.stringify({ id: expected, ranked, ...(ranked ? { goal } : {}), export: transport(wire, code) });
      await new Promise((resolve, reject) => child.stdin.write(`${line}\n`, (error) => error ? reject(workerError('request failed')) : resolve()));
      return outcome((await received.next()).value, expected);
    }
    const defaults = new Map(), rows = [];
    let rankedExports = 0;
    for (const item of cases) {
      if (!defaults.has(item.projectKey)) {
        let wire = null, code = undefined;
        try {
          wire = boundedRunMemoryExport(db, { projectKey: item.projectKey, asOf, maxBytes: DEFAULT_TRANSPORT_BYTES });
          if (wire === null) code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        } catch { code = 1; }
        defaults.set(item.projectKey, await read(false, undefined, wire, code));
      }
      const query = await readTaskQuery([Buffer.from(item.prompt)]);
      let wire = null;
      if (query !== null) {
        rankedExports++;
        try { wire = encodeTaskMemoryExport(cmdTaskMemoryExport(db, { projectKey: item.projectKey, query, asOf })); }
        catch { /* the real ranked export reports unavailable */ }
      }
      rows.push({ id: item.id, A: defaults.get(item.projectKey), B: await read(true, item.prompt, wire) });
    }
    child.stdin.end();
    if (!(await received.next()).done || await finished !== 0) throw workerError('bad final exit or extra response');
    return { revision: boot.revision, counts: { defaultExports: defaults.size, rankedExports, workers: 1 }, rows };
  } catch (error) {
    if (error.message.startsWith('E_EVAL_ORCA_WORKER:')) throw error;
    throw workerError('evaluator failed');
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) child.kill('SIGKILL');
    await finished;
  }
}

function ccmemIdentity() {
  const cwd = fileURLToPath(new URL('../../..', import.meta.url));
  const git = (...args) => spawnSync('git', args, { cwd, env: { PATH: process.env.PATH }, encoding: 'utf8', maxBuffer: 256 * 1024, timeout: 3000 });
  const head = git('rev-parse', 'HEAD');
  const status = git('--no-optional-locks', 'status', '--porcelain=v1');
  return { commit: head.status === 0 ? head.stdout.trim() : null, dirty: status.status === 0 ? status.stdout.length !== 0 : null };
}

async function main(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!['--name', '--orca-evaluator'].includes(key) || options.has(key) || !value) throw fail('use --name and --orca-evaluator once each');
    options.set(key, value);
  }
  const root = roots(options.get('--name'), options.get('--orca-evaluator'));
  const scratch = await mkdtemp(path.join(root.scratchParent, 'ccmem-orca-eval-'));
  let result;
  try {
    const { manifest, manifestDigest, cases, snapshot } = await frozenInputs(root, scratch);
    const artifact = path.join(scratch, 'evaluator.mjs');
    let digest;
    try { digest = await stage(root.evaluator, artifact, MAX_ARTIFACT); }
    catch { throw workerError('could not stage the supplied evaluator'); }
    const db = readSnapshot(snapshot, manifest.schemaVersion);
    let evaluated, sqlite;
    try {
      sqlite = db.prepare('SELECT sqlite_version() AS version').get().version;
      evaluated = await evaluate(db, artifact, scratch, cases, manifest.asOf);
    } finally { db.close(); }
    result = { schema: 'ccmem-orca-consumer-replay-v1', asOf: manifest.asOf, schemaVersion: manifest.schemaVersion,
      inputs: { manifest: manifestDigest, ...manifest.files }, arms: { A: 'default', B: 'ranked' },
      evaluator: { protocol: PROTOCOL, revision: evaluated.revision, digest },
      runtime: { node: process.versions.node, icu: process.versions.icu, sqlite }, counts: evaluated.counts, rows: evaluated.rows,
      rowsSha256: sha256(JSON.stringify(evaluated.rows)) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  process.stdout.write(`${JSON.stringify({ ...result, ccmem: ccmemIdentity() })}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  const reason = typeof error.message === 'string' && /^E_EVAL_(?:BUNDLE|ORCA_WORKER):/.test(error.message) ? error.message : 'E_EVAL_ORCA: offline replay failed';
  process.stderr.write(`${reason}\n`);
  process.exitCode = 1;
});
