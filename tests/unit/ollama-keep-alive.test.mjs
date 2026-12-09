import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_CONFIG, resolveOllamaKeepAlive } from '../../scripts/lib/config.mjs';
import { ollamaEmbedding } from '../../scripts/lib/embedding/ollama.mjs';

/**
 * Spec 2026-12-09-hook-service-concurrency-design.md §6 (slice g). ollama unloads a model 5 minutes after its last
 * request unless the request says otherwise; on live data a prompt after > 6 minutes idle paid 1,409 ms of embedding
 * against ~330 ms. Every /api/embed request must carry keep_alive -- the prompt's embedding AND load()'s dimension
 * probe (the first request of a fresh process, which would otherwise reset the timer to 5 minutes). An invalid value
 * would make ollama answer 400 to every embed and open the circuit with no visible cause, so it must never be sent.
 */
process.env.CCMEM_DATA_ROOT ??= mkdtempSync(join(tmpdir(), 'ccmem-keepalive-test-'));

function startOllama() {
  const embeds = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'bge-m3:latest' }] }));
        return;
      }
      if (req.url === '/api/embed') {
        const parsed = JSON.parse(body || '{}');
        embeds.push(parsed);
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: inputs.map(() => [0.1, 0.2, 0.3, 0.4]) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, embeds, baseUrl: `http://127.0.0.1:${server.address().port}` })));
}

const cfg = (baseUrl, extra = {}) => ({ embedding: { enabled: true, provider: 'ollama', ollama_base_url: baseUrl, ollama_model: 'bge-m3', ...extra } });

async function embedsFor(extra) {
  const { server, embeds, baseUrl } = await startOllama();
  try {
    ollamaEmbedding.unload();
    await ollamaEmbedding.embed(['a prompt'], cfg(baseUrl, extra));
    return embeds;
  } finally {
    server.close();
    ollamaEmbedding.unload();
  }
}

test('the default keeps the model loaded for 30 minutes, declared in DEFAULT_CONFIG (not only config.default.json)', () => {
  assert.equal(DEFAULT_CONFIG.embedding.ollama_keep_alive, '30m');
});

test('every /api/embed request carries the configured keep_alive: the load() dimension probe and the prompt', async () => {
  const embeds = await embedsFor({ ollama_keep_alive: '45m' });
  assert.deepEqual(embeds.map((body) => body.input), [['dimension probe'], ['a prompt']], 'a fresh process probes, then embeds');
  assert.deepEqual(embeds.map((body) => body.keep_alive), ['45m', '45m']);
});

test('with no key in the config the default is sent', async () => {
  const embeds = await embedsFor({});
  assert.deepEqual(embeds.map((body) => body.keep_alive), ['30m', '30m']);
});

test('ollama accepts numbers (seconds; negative keeps forever; 0 unloads) and Go duration strings', () => {
  for (const value of [0, -1, 600, 1.5, '0', '30m', '1h30m', '90s', '-1m', '1.5h', '500ms']) {
    assert.deepEqual(resolveOllamaKeepAlive(value), { value, warning: null }, String(value));
  }
});

test('an invalid keep_alive is never sent: it falls back to 30m and says so once on stderr, naming the key', async () => {
  for (const bad of ['forever', '30', '30 m', '', {}, [], true, Number.NaN, Number.POSITIVE_INFINITY]) {
    const resolved = resolveOllamaKeepAlive(bad);
    assert.equal(resolved.value, '30m', JSON.stringify(bad));
    assert.match(resolved.warning, /embedding\.ollama_keep_alive/);
  }
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    written.push(String(chunk));
    rest.find((arg) => typeof arg === 'function')?.();
    return true;
  };
  let embeds;
  try {
    embeds = await embedsFor({ ollama_keep_alive: 'forever' });
    await embedsFor({ ollama_keep_alive: 'forever' });
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(embeds.map((body) => body.keep_alive), ['30m', '30m']);
  assert.equal(written.filter((line) => line.includes('ollama_keep_alive')).length, 1, 'one warning per process, not per request');
});
