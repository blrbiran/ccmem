import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-embed-overlap-'));
// The hook reads its config from the data root; an inherited CCMEM_CONFIG_PATH would point it elsewhere.
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');

/**
 * Spec 2026-12-09 §11 A2. The embedding request is the prompt hook's one wait on the network (~60 ms of ollama); the
 * reads that do not need its vector (the vector listing, the stale count) run while it is in flight. That only
 * saves anything if the request has LEFT the process before the thread goes busy: a request still queued in the event
 * loop is sent after the busy work, and the two run back to back as before. So: a fake ollama in another process drops a
 * marker file when the prompt's request arrives, and the in-flight work -- the thread busy, its event loop stopped --
 * must see that file appear. No clocks are compared.
 */
function startFakeOllama(t, { delayMs = 300 } = {}) {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), 'ccmem-embed-marker-')), 'arrived');
  t.after(() => rmSync(path.dirname(marker), { recursive: true, force: true }));
  const child = spawn(process.execPath, ['-e', `
    const { createServer } = require('node:http');
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const reply = (value, delay = 0) => setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(value));
        }, delay);
        if (req.url === '/api/tags') return reply({ models: [{ name: 'fake:latest' }] });
        const input = JSON.parse(body).input;
        if (input.some((text) => text.includes('failflux'))) {
          res.writeHead(500);
          return res.end('injected failure');
        }
        const watched = input.some((text) => text.includes('quokkaflux'));
        if (watched) {
          require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
          process.stdout.write('arrived ' + Date.now() + '\\n');
        }
        // Round nine: a second marker, written just before the answer leaves, so a test can tell "in flight" from
        // "answered" without comparing clocks.
        setTimeout(() => {
          if (watched) require('node:fs').writeFileSync(${JSON.stringify(marker)} + '.replied', '');
          reply({ embeddings: input.map(() => [0.1, 0.2, 0.3, 0.4]) });
        }, ${delayMs});
      });
    });
    server.listen(0, '127.0.0.1', () => process.stdout.write('port ' + server.address().port + '\\n'));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let out = '';
  const seen = (prefix) => new Promise((resolve) => {
    const check = () => {
      const line = out.split('\n').find((entry) => entry.startsWith(prefix));
      if (line) resolve(Number(line.slice(prefix.length)));
      else child.stdout.once('data', check);
    };
    check();
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  const within = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`no ${label} from the fake ollama in 5 s`)), 5000))]);
  return { marker, port: within(seen('port '), 'port'), arrived: () => within(seen('arrived '), 'request') };
}

/**
 * Round nine (#644 R9-11). With the resident index, the vector reads that do not need the query vector -- refresh and
 * the eligible listing (`prepare`) -- and the stale-vector count are made while the embedding request is in flight, and
 * only the scoring waits for the vector. A recording index wraps the real one: prepare must run after the request left
 * (marker) and before its answer (second marker), and the query must score that listing rather than list again.
 */
function recordingIndex(calls, { failPrepare = false, config = null } = {}) {
  const real = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  // Review of round nine: the listing is made ahead only when vectors are held for the signature (`holds`), as in the
  // service, whose index is built before it listens. One stored vector under the fake provider's signature, warmed.
  if (config) {
    const sig = currentEmbeddingSig(getProvider(config), config);
    const db = openDb();
    if (!db.prepare('SELECT 1 FROM memories WHERE embedding_sig = ?').get(sig)) {
      const v = Float32Array.from([0.4, 0.3, 0.2, 0.1]);
      db.prepare(
        `INSERT INTO memories (scope, type, content, source, status, decay_status, embedding, embedding_sig, last_touched_at, created_at, updated_at)
         VALUES ('global', 'fact', 'a stored vector for the overlap tests', 'user_explicit', 'active', 'active', ?, ?, 1, 1, 1)`
      ).run(Buffer.from(v.buffer), sig);
    }
    db.close();
    real.warm(sig);
  }
  return {
    real,
    holds: (sig) => real.holds(sig),
    prepare(db, args) {
      calls.push({ prepare: args });
      if (failPrepare) throw new Error('SQLITE_IOERR on the vector listing (injected)');
      const listing = real.prepare(db, args);
      calls.at(-1).listing = listing;
      return listing;
    },
    query(db, args) {
      calls.push({ query: args });
      return real.query(db, args);
    }
  };
}

const { DatabaseSync } = await import('node:sqlite');
const { getDbPath } = await import('../../scripts/lib/db.mjs');
const { createVectorIndex } = await import('../../scripts/lib/vector-index.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const OLLAMA = (port) => ({ embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 } });

test('the resident index lists while the embedding is in flight and scores that listing after it (round nine)', async (t) => {
  // 1.5 s before the answer: the in-flight window the listing must fall into, with room for a loaded machine.
  const fake = startFakeOllama(t, { delayMs: 1500 });
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls, { config: OLLAMA(port) });
  t.after(() => index.real.close());
  const vectorIndex = {
    holds: (sig) => index.holds(sig),
    prepare(callerDb, args) {
      const listing = index.prepare(callerDb, args);
      // As the first test: hold the thread until the request is seen at the provider (2 s cap), then ask whether it
      // has been answered. Called after the await, the answer marker would already exist.
      const until = Date.now() + 2000;
      while (!existsSync(fake.marker) && Date.now() < until);
      calls.at(-1).requestOut = existsSync(fake.marker);
      calls.at(-1).answered = existsSync(`${fake.marker}.replied`);
      return listing;
    },
    query: (callerDb, args) => index.query(callerDb, args)
  };
  const result = await retrieveMemories(db, 'where are quokkaflux listings kept', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex });
  assert.equal(result.retrievalPath, 'A', 'the prompt was embedded');
  const prepares = calls.filter((call) => call.prepare);
  const queries = calls.filter((call) => call.query);
  assert.equal(prepares.length, 1, 'one listing per prompt');
  assert.ok(prepares[0].requestOut, 'the listing was made after the request reached the provider');
  assert.equal(prepares[0].answered, false, 'the listing was made before the provider answered');
  assert.equal(queries.length, 1);
  assert.equal(queries[0].query.prepared, prepares[0].listing, 'the query scored the listing made ahead');
});

test('a vector listing made ahead fails where the vector read used to: after the vector is cached (round nine)', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls, { failPrepare: true, config: OLLAMA(port) });
  t.after(() => index.real.close());
  const cached = () => db.prepare('SELECT COUNT(*) AS n FROM query_embedding_cache').get().n;
  const before = cached();
  await assert.rejects(
    retrieveMemories(db, 'which quokkaflux shards are listed', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex: index }),
    /vector listing \(injected\)/
  );
  assert.ok(await fake.arrived(), 'the prompt was sent, so the listing was made while it was in flight');
  assert.equal(cached(), before + 1, 'the vector was cached before the error surfaced, as when the read came after it');
});

test('a stale-vector count made ahead fails where it used to: after the vector is cached (round nine)', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const real = openDb();
  t.after(() => real.close());
  const failing = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/embedding_sig IS NULL OR embedding_sig <> \?/.test(sql)) throw new Error('SQLITE_IOERR on the stale count (injected)');
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const cached = () => real.prepare('SELECT COUNT(*) AS n FROM query_embedding_cache').get().n;
  const before = cached();
  await assert.rejects(
    retrieveMemories(failing, 'how are quokkaflux stale counts kept', 'github.com/acme/widgets', OLLAMA(port), {}),
    /stale count \(injected\)/
  );
  assert.ok(await fake.arrived());
  assert.equal(cached(), before + 1, 'the vector was cached before the error surfaced, as when the count came after it');
});

test('when the embedding fails, a listing error made ahead is never surfaced: the vector read never ran before either (round nine)', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls, { failPrepare: true, config: OLLAMA(port) });
  t.after(() => index.real.close());
  const stderr = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  let result;
  try {
    result = await retrieveMemories(db, 'failflux listing during an outage', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex: index });
  } finally {
    process.stderr.write = write;
  }
  assert.equal(result.retrievalPath, 'B-fail');
  assert.equal(calls.filter((call) => call.prepare).length, 1, 'the listing was attempted while the request was in flight');
  assert.match(stderr.join(''), /embedding API failed/);
});

test('with no vectors held for the signature the listing is not made ahead: the query builds it as before (review of round nine)', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls); // never warmed: a listing now would be the full build
  t.after(() => index.real.close());
  const result = await retrieveMemories(db, 'what do quokkaflux cold indexes hold', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex: index });
  assert.equal(result.retrievalPath, 'A');
  assert.equal(calls.filter((call) => call.prepare).length, 0, 'no listing ahead');
  const queries = calls.filter((call) => call.query);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].query.prepared, undefined, 'the query listed for itself');
  assert.equal(result.timing.vectorAhead, false);
});

test('the stale-vector count is made while the embedding is in flight (review of round nine)', async (t) => {
  const fake = startFakeOllama(t, { delayMs: 1500 });
  const port = await fake.port;
  const real = openDb();
  t.after(() => real.close());
  const seen = [];
  const watching = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/embedding_sig IS NULL OR embedding_sig <> \?/.test(sql)) {
            const until = Date.now() + 2000;
            while (!existsSync(fake.marker) && Date.now() < until);
            seen.push({ requestOut: existsSync(fake.marker), answered: existsSync(`${fake.marker}.replied`) });
          }
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const result = await retrieveMemories(watching, 'how often do quokkaflux stale counts run', 'github.com/acme/widgets', OLLAMA(port), {});
  assert.equal(result.retrievalPath, 'A');
  assert.equal(seen.length, 1, 'one stale count');
  assert.ok(seen[0].requestOut, 'counted after the request reached the provider');
  assert.equal(seen[0].answered, false, 'counted before the provider answered');
});

test('a candidate re-keyed to another project while the embedding was in flight is not injected under this one (review of round nine)', async (t) => {
  // The candidate ids come from a listing made ahead, the rows themselves after the embedding: the row load must apply
  // the scope again, or a row moved to another project in between is injected.
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls, { config: OLLAMA(port) });
  t.after(() => index.real.close());
  const sig = currentEmbeddingSig(getProvider(OLLAMA(port)), OLLAMA(port));
  const id = Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, status, decay_status, embedding, embedding_sig, last_touched_at, created_at, updated_at)
     VALUES ('project', 'github.com/acme/widgets', 'fact', 'quokkaflux zebrawing rekey procedure', 'user_explicit', 'active', 'active', ?, ?, 1, 1, 1)
     RETURNING id`
  ).get(Buffer.from(Float32Array.from([0.1, 0.2, 0.3, 0.4]).buffer), sig).id);
  const kept = await retrieveMemories(db, 'quokkaflux zebrawing rekey procedure', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex: index });
  assert.ok(kept.rows.some((row) => row.id === id), 'the row is a candidate when nothing moves it (the criterion is live)');
  const moving = {
    ...index,
    prepare(callerDb, args) {
      const listing = index.prepare(callerDb, args);
      db.prepare("UPDATE memories SET project_key = 'github.com/acme/other' WHERE id = ?").run(id);
      return listing;
    }
  };
  const moved = await retrieveMemories(db, 'zebrawing rekey procedure for quokkaflux', 'github.com/acme/widgets', OLLAMA(port), { vectorIndex: moving });
  assert.equal(moved.retrievalPath, 'A');
  assert.ok(!moved.rows.some((row) => row.id === id), 'the re-keyed row is not injected');
});
