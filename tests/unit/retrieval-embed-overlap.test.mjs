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
function startFakeOllama(t) {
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
        if (input.some((text) => text.includes('quokkaflux'))) {
          require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
          process.stdout.write('arrived ' + Date.now() + '\\n');
        }
        reply({ embeddings: input.map(() => [0.1, 0.2, 0.3, 0.4]) }, 300);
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
