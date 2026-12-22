import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// #453: file-based injection makes the model spend a tool round trip `cat`-ing .ccmem/context-*.md
// every session (tester: 5.93x tokens on an irrelevant prompt). injection.inline_bounded puts the
// file's own capped sections into additionalContext instead. It must never inline anything
// unbounded -- the reason injection went file-based was a 1.9 MB SessionStart output built from
// injection_cache.rendered_text (codex-omp spec §5.2) -- and with the switch off nothing may change.
// Design: docs/superpowers/specs/2026-11-25-bounded-inline-injection-design.md.
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-inline-'));
const CONFIG_PATH = path.join(process.env.CCMEM_DATA_ROOT, 'inline-config.json');
process.env.CCMEM_CONFIG_PATH = CONFIG_PATH;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { resolveProjectKey } = await import('../../scripts/lib/project-key.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const {
  boundedInlineContext,
  getContextFilePath,
  INLINE_MAX_CHARS,
  MAX_CONTEXT_FILE_BYTES,
  STABLE_SECTION_MAX_BYTES
} = await import('../../scripts/lib/context-file.mjs');
const { buildReadInstruction, handleSessionStart } = await import('../../scripts/handlers/session-start.mjs');
const { handlePromptSubmit } = await import('../../scripts/handlers/prompt-submit.mjs');

const CWD = mkdtempSync(path.join(tmpdir(), 'ccmem-inline-cwd-'));
const PROJECT_KEY = resolveProjectKey(CWD);
const SESSION_ID = 'inline-session-0001';
const PROMPT = 'tell me about the zebrafish research notes';
const RETRIEVED_BOUND = 8192 - Buffer.byteLength('<!-- content-hash: 00000000 -->\n', 'utf8');
const bytes = (text) => Buffer.byteLength(text, 'utf8');

function writeConfig(injection) {
  writeFileSync(CONFIG_PATH, JSON.stringify({ inject: { max_per_prompt: 60 }, ...(injection ? { injection } : {}) }));
}

// 3000 global rules (the stable section has to cut), a pinned marker, 40 near-cap zebrafish
// memories (the retrieved cap has to cut), and a 2 MB rendered_text in every cache row -- the
// unbounded text the legacy inline path would emit.
function seed() {
  const db = openDb();
  for (const table of ['memories', 'injection_cache', 'recent_injections', 'context_write_log']) db.exec(`DELETE FROM ${table}`);
  db.exec("DELETE FROM config_kv WHERE key = 'mode'");
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                           status, decay_status, created_at, updated_at, last_touched_at)
     VALUES (?, ?, 'rule', ?, 'auto_inferred', 0.5, ?, 'active', 'active', ?, ?, ?)`
  );
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i += 1) insert.run('global', null, `filler-rule-${i} keep lorem ipsum dolor sit amet`, 0, now, now, now - i);
  insert.run('global', null, 'PINNED-MARKER always run tests via run-tests.sh', 1, now, now, now - 864000000);
  for (let i = 0; i < 40; i += 1) {
    insert.run('project', PROJECT_KEY, `zebrafish research notes ${i} ${'x'.repeat(440)}`, 0, now, now, now);
  }
  db.exec('COMMIT');
  rebuildInjectionCache(db, PROJECT_KEY);
  db.prepare('UPDATE injection_cache SET rendered_text = ?').run(`HUGE-CACHE ${'y'.repeat(2 * 1024 * 1024)}`);
  db.close();
}

async function quiet(work) {
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    return await work();
  } finally {
    process.stderr.write = original;
  }
}

const sessionStart = () => quiet(() => handleSessionStart({ cwd: CWD, session_id: SESSION_ID }));
const promptSubmit = (prompt = PROMPT) => quiet(() => handlePromptSubmit({ cwd: CWD, session_id: SESSION_ID, prompt }));

test('switch on: session start inlines the capped stable section, never the cache text', async () => {
  seed();
  writeConfig({ inline_bounded: true });
  const { additionalContext } = await sessionStart();

  // mutation: ignore the switch -> the read instruction comes back, red
  assert.match(additionalContext, /^## ccmem context\n=== ccmem: stable context ===/);
  assert.match(additionalContext, /PINNED-MARKER/);
  // Ruling (human, 2026-12-23 session 36606d77): #701 review disposition requires one file cue even when
  // both stable and retrieved sections are inline; the former no-cue assertion encoded the gap.
  const file = readFileSync(getContextFilePath(CWD, SESSION_ID), 'utf8');
  const fileName = path.basename(getContextFilePath(CWD, SESSION_ID));
  const cue = `Read \`.ccmem/${fileName}\` for current-prompt memories; it can change after each prompt. If the file is missing or empty, proceed normally.`;
  assert.equal(additionalContext.split(cue).length - 1, 1);
  const stableInline = additionalContext.replace(`\n\n${cue}`, '');
  // mutation: inline the injection_cache rendered_text (the legacy path) -> 2 MB, red
  assert.doesNotMatch(additionalContext, /HUGE-CACHE/);
  assert.ok(bytes(stableInline) <= bytes('## ccmem context\n') + STABLE_SECTION_MAX_BYTES, `${bytes(stableInline)} B`);
  // The same text the file carries: one builder decides what is injected.
  assert.ok(file.includes(stableInline.slice('## ccmem context\n'.length)), 'inline text is the file\'s stable section');
});

test('switch on: prompt submit inlines only the retrieved rows, within the retrieved cap', async () => {
  seed();
  writeConfig({ inline_bounded: true });
  await sessionStart();
  const { additionalContext } = await promptSubmit();

  assert.match(additionalContext, /^## ccmem context\n=== ccmem: retrieved for current prompt ===/);
  assert.match(additionalContext, /zebrafish research notes/);
  // The stable section is inlined once at session start, not every turn.
  assert.doesNotMatch(additionalContext, /PINNED-MARKER|stable context|HUGE-CACHE/);
  // mutation: inline every retrieved row untrimmed (40 x ~470 B) -> over the 10 000-character guard, which falls back to ''
  // and the first assertion above is red (seen); the cap below is what the guard enforces for smaller overruns
  assert.ok(bytes(additionalContext) <= bytes('## ccmem context\n') + RETRIEVED_BOUND, `${bytes(additionalContext)} B`);

  const none = await promptSubmit('qqqq wwww unrelated');
  assert.equal(none.additionalContext, '');
});

test('a matching memory saved after session start still reaches bounded inline output (#566)', async () => {
  seed();
  writeConfig({ inline_bounded: true });
  await sessionStart();
  const db = openDb();
  try {
    const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
    const content = 'saffron migration marker';
    await insertMemory(db, { cwd: CWD, content, type: 'fact', pinned: 1, embedSync: false });
    const { additionalContext } = await promptSubmit(content);
    assert.match(additionalContext, /saffron migration marker/);
  } finally {
    db.close();
  }
});

test('switch off (absent or false): both hooks emit exactly what they emit today', async () => {
  for (const injection of [null, { inline_bounded: false }]) {
    seed();
    writeConfig(injection);
    const start = await sessionStart();
    // mutation: default inline_bounded to true in DEFAULT_CONFIG -> the stable section instead of the instruction, red
    assert.equal(start.additionalContext, buildReadInstruction(SESSION_ID, 'claude-code'), JSON.stringify(injection));
    const prompt = await promptSubmit();
    assert.equal(prompt.additionalContext, '', JSON.stringify(injection));
    assert.equal(prompt._metricFields.additional_context_empty, true);
  }
});

// #701: the two inline channels are switched independently; inline_bounded alone still sets both (tests above).
test('inline_stable alone inlines the stable section at session start and keeps retrieved rows in the file', async () => {
  seed();
  writeConfig({ inline_stable: true });
  const start = await sessionStart();
  // mutation: make inlineSwitches().stable read inline_retrieved -> the read instruction comes back, red
  assert.match(start.additionalContext, /^## ccmem context\n=== ccmem: stable context ===/);
  const prompt = await promptSubmit();
  // mutation: make inlineSwitches().retrieved read inline_stable -> the retrieved block is inlined, red
  assert.equal(prompt.additionalContext, '');
  assert.equal(prompt._metricFields.additional_context_empty, true);
  assert.match(readFileSync(getContextFilePath(CWD, SESSION_ID), 'utf8'), /zebrafish research notes/);
});

test('the real stable-only hooks name the dynamic file once and deliver the next prompt\'s match there (#701)', () => {
  seed();
  writeFileSync(CONFIG_PATH, JSON.stringify({ injection: { inline_stable: true }, embedding: { enabled: false }, hook_service: { enabled: false } }));
  const hook = fileURLToPath(new URL('../../scripts/hook.mjs', import.meta.url));
  const session_id = 'inline-cue-session';
  const run = (mode, body = {}) => {
    const result = spawnSync(process.execPath, ['--no-warnings', hook, mode], {
      cwd: CWD, encoding: 'utf8', timeout: 15_000, input: JSON.stringify({ cwd: CWD, session_id, ...body }),
      env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: process.env.CCMEM_DATA_ROOT, CCMEM_CONFIG_PATH: CONFIG_PATH }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '';
  };
  const start = run('session-start');
  assert.match(start, /=== ccmem: stable context ===/);
  assert.match(start, /PINNED-MARKER/);
  const fileName = path.basename(getContextFilePath(CWD, session_id));
  assert.equal(start.split(`.ccmem/${fileName}`).length - 1, 1, 'removing the file cue leaves dynamic memories undiscoverable');
  assert.match(start, /Read .* for current-prompt memories/);
  assert.ok(start.length <= INLINE_MAX_CHARS);
  assert.equal(run('prompt-submit', { prompt: PROMPT }), '');
  assert.match(readFileSync(getContextFilePath(CWD, session_id), 'utf8'), /zebrafish research notes/);
});

test('stable-only with no stable rows still names the dynamic file, but disabling file delivery removes the cue', async () => {
  const db = openDb();
  db.exec('DELETE FROM memories; DELETE FROM injection_cache;');
  db.close();
  writeConfig({ inline_stable: true });
  const { additionalContext } = await quiet(() => handleSessionStart({ cwd: CWD, session_id: 'inline-empty-stable' }));
  assert.equal(additionalContext.split(`.ccmem/${path.basename(getContextFilePath(CWD, 'inline-empty-stable'))}`).length - 1, 1);
  assert.doesNotMatch(additionalContext, /=== ccmem: stable context ===/);
  writeConfig({ inline_stable: true, file_based: false });
  assert.doesNotMatch((await sessionStart()).additionalContext, /\.ccmem\/context-/);
});

test('inline_retrieved alone inlines each prompt\'s retrieved rows and keeps the read instruction at session start', async () => {
  seed();
  writeConfig({ inline_retrieved: true });
  const start = await sessionStart();
  assert.equal(start.additionalContext, buildReadInstruction(SESSION_ID, 'claude-code'));
  const prompt = await promptSubmit();
  assert.match(prompt.additionalContext, /^## ccmem context\n=== ccmem: retrieved for current prompt ===/);
  assert.match(prompt.additionalContext, /zebrafish research notes/);
});

test('an explicit channel switch overrides inline_bounded for that channel only', async () => {
  seed();
  writeConfig({ inline_bounded: true, inline_retrieved: false });
  const start = await sessionStart();
  assert.match(start.additionalContext, /^## ccmem context\n=== ccmem: stable context ===/);
  // mutation: let inline_bounded win over an explicit false -> the retrieved block is inlined, red
  assert.equal((await promptSubmit()).additionalContext, '');
  seed();
  writeConfig({ inline_bounded: true, inline_stable: false });
  assert.equal((await sessionStart()).additionalContext, buildReadInstruction(SESSION_ID, 'claude-code'));
  assert.match((await promptSubmit()).additionalContext, /retrieved for current prompt/);
});

test('the inline guard measures characters, the unit the host caps, and keeps the fallback over it', () => {
  const original = process.stderr.write.bind(process.stderr);
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    // mutation: drop the length check -> the 20 000-character text comes back, red
    assert.equal(boundedInlineContext(['z'.repeat(20000)], 'FALLBACK'), 'FALLBACK');
    // 9 000 CJK characters are 27 000 UTF-8 bytes but within the host's 10 000-character cap.
    // mutation: measure Buffer.byteLength instead of length -> FALLBACK, red
    const cjk = '记'.repeat(9000);
    assert.equal(boundedInlineContext([cjk], 'FALLBACK'), `## ccmem context\n${cjk}`);
  } finally {
    process.stderr.write = original;
  }
  assert.match(stderr, /not inlined/);
  assert.equal(boundedInlineContext(['', null], 'FALLBACK'), '');
});

// #744: the host replaces an additionalContext over 10 000 characters with a file path and a 2 000-character preview the
// model is not asked to read. Retrieved rows that fit the 12 288-byte file but not that cap are dropped whole from the
// tail, never the whole block, and the file carries the same rows so the recorded delivery is one set.
test('prompt submit fits inlined retrieved rows to the character cap by dropping whole trailing rows', async () => {
  const db = openDb();
  for (const table of ['memories', 'injection_cache', 'recent_injections', 'context_write_log']) db.exec(`DELETE FROM ${table}`);
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, pinned,
                           status, decay_status, created_at, updated_at, last_touched_at)
     VALUES ('project', ?, 'fact', ?, 'auto_inferred', 0.5, 0, 'active', 'active', ?, ?, ?)`
  );
  // Retrieval returns 10 of these; 10 rows of ~1 080 ASCII characters fit the 12 288-byte file but not the inline cap.
  const filler = 'x'.repeat(1050);
  for (let i = 0; i < 14; i += 1) insert.run(PROJECT_KEY, `zebrafish research notes ${i} ${filler}`, now, now, now);
  // No injection cache, so no stable section: the whole file budget is left to the retrieved rows.
  db.close();
  writeConfig({ inline_retrieved: true });
  await sessionStart();
  const { additionalContext } = await promptSubmit();

  // mutation: return fallback '' from the fill instead of trimming (the old whole-block fallback) -> red
  assert.match(additionalContext, /^## ccmem context\n=== ccmem: retrieved for current prompt ===/);
  // mutation: drop inlineRetrieved from prompt-submit's writeContextFile call -> the file-fitted block (> 10 000) is
  // refused by the guard and the match above is red; drop the inline budget in fitRetrievedRows -> same
  assert.ok(additionalContext.length <= INLINE_MAX_CHARS, `${additionalContext.length} chars`);
  const inlined = [...additionalContext.matchAll(/\[m(\d+)\]/g)].map((m) => Number(m[1]));
  // Only as many rows as needed are dropped: one more line (the filler plus under 100 characters of id, type, scope and
  // label) would not have fitted.
  assert.ok(inlined.length > 0 && additionalContext.length + filler.length + 100 > INLINE_MAX_CHARS, `inlined ${inlined.length} rows, ${additionalContext.length} chars`);
  const file = readFileSync(getContextFilePath(CWD, SESSION_ID), 'utf8');
  assert.deepEqual([...file.matchAll(/\[m(\d+)\]/g)].map((m) => Number(m[1])), inlined, 'file and inline carry the same rows');
  const check = openDb();
  try {
    const recorded = check.prepare(
      "SELECT mem_ids FROM recent_injections WHERE inject_source = 'user_prompt_submit' ORDER BY id DESC LIMIT 1"
    ).get();
    assert.deepEqual(JSON.parse(recorded.mem_ids), inlined);
  } finally {
    check.close();
  }
});
