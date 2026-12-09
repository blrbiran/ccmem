import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-embed-overlap-'));
// The hook reads its config from the data root; an inherited CCMEM_CONFIG_PATH would point it elsewhere.
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');

/**
 * Spec 2026-12-09 §11 A2. The embedding request is the prompt hook's one wait on the network (~60 ms of ollama); the
 * reads that do not need its vector -- the lexical candidates, the stable rows -- run while it is in flight. That only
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

test('the embedding request has left the process before the reads that overlap it start', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const config = { embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 } };
  const db = openDb();
  t.after(() => db.close());
  let ran = false;
  let seenWhileBusy = false;
  const result = await retrieveMemories(db, 'how do quokkaflux deploys run', 'github.com/acme/widgets', config, {
    whileEmbedding: () => {
      ran = true;
      // The thread stays busy (its event loop cannot send anything) until the fake has the request, or 2 s: a request
      // still queued here can only arrive after this returns.
      const until = Date.now() + 2000;
      while (!seenWhileBusy && Date.now() < until) seenWhileBusy = existsSync(fake.marker);
    }
  });
  assert.equal(result.retrievalPath, 'A', 'the prompt was embedded');
  assert.ok(ran, 'the in-flight work ran');
  assert.ok(seenWhileBusy, 'the request reached the provider while the in-flight work held the thread');
});

test('a read made while the request was in flight fails where it used to: the hook still reports the file write failed', async (t) => {
  // The prompt hook reads its stable rows ahead (spec §11 A2). Their failure used to surface inside the context-file
  // step -- logged, the file left alone, context_file_bytes -1 -- and must still, not earlier and not swallowed.
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const root = process.env.CCMEM_DATA_ROOT;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 }
  }));
  t.after(() => rmSync(path.join(root, 'config.json'), { force: true }));
  const project = mkdtempSync(path.join(tmpdir(), 'ccmem-embed-overlap-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const db = openDb();
  db.exec('DROP TABLE injection_cache');
  db.close();
  const stderr = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  let result;
  try {
    // A prompt the first test did not embed: a query-cache hit would skip the request, and with it the read ahead.
    result = await handlePromptSubmit({ session_id: 'overlap-session', cwd: project, prompt: 'where do quokkaflux rollbacks go' });
  } finally {
    process.stderr.write = write;
  }
  assert.equal(result._metricFields.retrieval_path, 'A');
  assert.ok(await fake.arrived(), 'the prompt was sent to the provider, so the stable rows were read while it was in flight');
  assert.equal(result._metricFields.context_file_bytes, -1);
  assert.match(stderr.join(''), /context file write failed \(no such table: injection_cache\)/);
});

test('a lexical read made while the request was in flight fails where it used to: after the vector is cached (review of §11 A2)', async (t) => {
  // The FTS/LIKE candidates used to be read after the embedding's bookkeeping (circuit, query cache). Read early, an
  // error from them must still surface there -- with that bookkeeping done -- not before it and not swallowed.
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const config = { embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 } };
  const real = openDb();
  t.after(() => real.close());
  const failing = new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/content LIKE \?/.test(sql)) throw new Error('SQLITE_IOERR on the LIKE read (injected)');
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const cached = () => real.prepare('SELECT COUNT(*) AS n FROM query_embedding_cache').get().n;
  const before = cached();
  // A prompt no other test embedded (a cache hit would skip the request and the early read), with no FTS match, so
  // the LIKE fallback runs.
  await assert.rejects(
    retrieveMemories(failing, 'which quokkaflux canaries fail', 'github.com/acme/widgets', config, {}),
    /LIKE read \(injected\)/
  );
  assert.ok(await fake.arrived(), 'the prompt was sent, so the LIKE read was made while it was in flight');
  assert.equal(cached(), before + 1, 'the vector was cached before the error surfaced, as when the read came after it');
});

/**
 * Round nine (#644 R9-11). With the resident index, the vector reads that do not need the query vector -- refresh and
 * the eligible listing (`prepare`) -- and the stale-vector count are made while the embedding request is in flight, and
 * only the scoring waits for the vector. A recording index wraps the real one: prepare must run after the request left
 * (marker) and before its answer (second marker), and the query must score that listing rather than list again.
 */
function recordingIndex(calls, { failPrepare = false } = {}) {
  const real = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  return {
    real,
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
const OLLAMA = (port) => ({ embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 } });

test('the resident index lists while the embedding is in flight and scores that listing after it (round nine)', async (t) => {
  // 1.5 s before the answer: the in-flight window the listing must fall into, with room for a loaded machine.
  const fake = startFakeOllama(t, { delayMs: 1500 });
  const port = await fake.port;
  const db = openDb();
  t.after(() => db.close());
  const calls = [];
  const index = recordingIndex(calls);
  t.after(() => index.real.close());
  const vectorIndex = {
    prepare(callerDb, args) {
      const listing = index.prepare(callerDb, args);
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
  const index = recordingIndex(calls, { failPrepare: true });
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
  const index = recordingIndex(calls, { failPrepare: true });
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
