import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-embed-overlap-'));
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');

/**
 * Spec 2026-12-09 §11 A2. The embedding request is the prompt hook's one wait on the network (~60 ms of ollama); the
 * reads that do not need its vector -- the lexical candidates, the stable rows -- run while it is in flight. That only
 * saves anything if the request has LEFT the process before the thread goes busy: a request still queued in the event
 * loop is sent after the busy work, and the two run back to back as before. So: a fake ollama in another process notes
 * when the prompt's request arrives; the in-flight work notes when it starts; the request must come first.
 */
function startFakeOllama(t) {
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
        if (input.some((text) => text.includes('quokkaflux'))) process.stdout.write('arrived ' + Date.now() + '\\n');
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
  return { port: seen('port '), arrived: () => seen('arrived ') };
}

test('the embedding request has left the process before the reads that overlap it start', async (t) => {
  const fake = startFakeOllama(t);
  const port = await fake.port;
  const config = { embedding: { enabled: true, provider: 'ollama', ollama_base_url: `http://127.0.0.1:${port}`, ollama_model: 'fake', ollama_dim: 4 } };
  const db = openDb();
  t.after(() => db.close());
  let busyFrom = null;
  const result = await retrieveMemories(db, 'how do quokkaflux deploys run', 'github.com/acme/widgets', config, {
    whileEmbedding: () => {
      busyFrom = Date.now();
      // The thread is busy for longer than the fake takes to answer: if the request were still queued, it would arrive
      // after this.
      const until = Date.now() + 200;
      while (Date.now() < until);
    }
  });
  assert.equal(result.retrievalPath, 'A', 'the prompt was embedded');
  assert.notEqual(busyFrom, null, 'the in-flight work ran');
  const arrived = await fake.arrived();
  assert.ok(arrived <= busyFrom, `the request arrived at ${arrived}, the busy work started at ${busyFrom}`);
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
