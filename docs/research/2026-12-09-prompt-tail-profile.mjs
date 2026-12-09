#!/usr/bin/env node
/**
 * Concurrency spec §17 (round nine, Orca #644 R9-11): where the prompt hook's time goes, stage by stage. Never run on
 * a checkout anyone uses: it edits the files of the clone it is given.
 *
 *   git clone --local <ccmem checkout> <clone>
 *   node docs/research/2026-12-09-prompt-tail-profile.mjs instrument <clone> --before|--after
 *       --before: code before R9-11 (vector query after the embedding); --after: with R9-11's prepare/stale ahead
 *   R9_PROF_OUT=<file.jsonl> node <clone>/docs/research/2026-12-09-warm-hook-bench.mjs ... [--baseline <other clone>]
 *   node docs/research/2026-12-09-prompt-tail-profile.mjs aggregate <file.jsonl> <bench root name|service|inline>
 *
 * Each mark charges the time since the previous mark to its name (one request at a time, so marks never interleave);
 * one JSON line per prompt-submit request (tag service|inline, the bench root, the metric fields used below).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [command, root, flag] = process.argv.slice(2);
if (command === 'instrument') {
  if (flag !== '--before' && flag !== '--after') throw new Error('instrument <clone> --before|--after');
  const AFTER = flag === '--after';
  writeFileSync(`${root}/scripts/lib/r9prof.mjs`, "import { appendFileSync } from 'node:fs';\n// R9-11 profiling only (scratch clone). Sequential marks: each mark charges the time since the previous mark.\nexport function profStart(tag) { const t = performance.now(); globalThis.__r9 = { tag, t0: t, last: t, d: {} }; }\nexport function mark(name) { const p = globalThis.__r9; if (!p) return; const now = performance.now(); p.d[name] = (p.d[name] ?? 0) + (now - p.last); p.last = now; }\nexport function profEnd(extra = {}) {\n  const p = globalThis.__r9; if (!p) return; mark('_tail'); p.d.total = performance.now() - p.t0; globalThis.__r9 = null;\n  if (process.env.R9_PROF_OUT) appendFileSync(process.env.R9_PROF_OUT, JSON.stringify({ tag: p.tag, root: String(process.env.CCMEM_DATA_ROOT ?? '').split('/').pop(), ...extra, d: p.d }) + '\\n');\n}\n");
  function patch(file, pairs) {
    let s = readFileSync(`${root}/${file}`, 'utf8');
    for (const [a, b] of pairs) {
      const n = s.split(a).length - 1;
      if (n !== 1) throw new Error(`${file}: anchor found ${n} times: ${a.slice(0, 60)}`);
      s = s.replace(a, b);
    }
    writeFileSync(`${root}/${file}`, s);
  }
  const M = (n) => `globalThis.__r9m?.('${n}');`;
  patch('scripts/lib/hook-run.mjs', [
    ["  try {\n    if (process.env.CCMEM_INTERNAL", "  const P = await import('./r9prof.mjs'); globalThis.__r9m = P.mark;\n  if (mode === 'prompt-submit') P.profStart(deps.vectorIndex ? 'service' : 'inline');\n  try {\n    if (process.env.CCMEM_INTERNAL"],
    ["    const { runWithBudget, HOOK_BUDGET_MS", `    ${M('blacklist')}\n    const { runWithBudget, HOOK_BUDGET_MS`],
    ["      return timed('prompt_submit', PROMPT_SUBMIT_BUDGET_MS, async () => metric(await handlePromptSubmit(input, deps)));",
     "      const r = await timed('prompt_submit', PROMPT_SUBMIT_BUDGET_MS, async () => { " + M('imports') + " const x = metric(await handlePromptSubmit(input, deps)); " + M('metric') + " return x; });\n      P.profEnd({ msBusiness: r.msBusiness, embed: r.result?._metricFields?.retrieval_embed_ms, ahead: r.result?._metricFields?.retrieval_ahead_ms, pool: r.result?._metricFields?.retrieval_pool, matched: r.result?._metricFields?.matched });\n      return r;"]
  ]);
  patch('scripts/handlers/prompt-submit.mjs', [
    ["  const db = openDb({ readStale: true });\n  const frozen", `  const db = openDb({ readStale: true });\n  ${M('openDb')}\n  const frozen`],
    ["    const config = loadConfig();\n    const projectKey = resolveProjectKey(hookData.cwd);", `    ${M('getMode')}\n    const config = loadConfig();\n    ${M('loadConfig')}\n    const projectKey = resolveProjectKey(hookData.cwd);\n    ${M('projectKey')}`],
    ["    if (!frozen) upsertSessionContext(db, hookData.session_id, projectKey, attribution);", `    if (!frozen) upsertSessionContext(db, hookData.session_id, projectKey, attribution);\n    ${M('upsertSession')}`],
    ["      ...(useFileBased ? { whileEmbedding: () => { stableAhead = computeAhead(() => selectStableRows(db, projectKey, { disableScopeIsolation })); } } : {})\n    });",
     `      ...(useFileBased ? { whileEmbedding: () => { ${M('r.lexicalAhead')} stableAhead = computeAhead(() => selectStableRows(db, projectKey, { disableScopeIsolation })); ${M('r.stableAhead')} } } : {})\n    });\n    ${M('r.final')}`],
    ["      inferPrevTurnOutcome(db, hookData.session_id, hookData.prompt ?? '');", `      inferPrevTurnOutcome(db, hookData.session_id, hookData.prompt ?? '');\n      ${M('inferPrev')}`],
    ["          retrieval.embeddingSig ?? null\n        );\n      }\n    }", `          retrieval.embeddingSig ?? null\n        );\n      }\n      ${M('inferPos')}\n    }`],
    ["        const stableRows = stableAhead ? replayAhead(stableAhead)", `        ${M('preStable')}\n        const stableRows = stableAhead ? replayAhead(stableAhead)`],
    ["        let notice = null;", `        ${M('stableReplay')}\n        let notice = null;`],
    ["        if (rows.length || stableRows.length || notice) {", `        ${M('notice')}\n        if (rows.length || stableRows.length || notice) {`],
    ["          contextFileWritten = result.written;", `          ${M('writeContextFile')}\n          contextFileWritten = result.written;`],
    ["      const promptIdx = getNextPromptIdx(db, hookData.session_id);", `      ${M('preRecent')}\n      const promptIdx = getNextPromptIdx(db, hookData.session_id);\n      ${M('nextPromptIdx')}`],
    ["        agent\n      );\n      db.prepare(", `        agent\n      );\n      ${M('writeRecentInjection')}\n      db.prepare(`],
    [").run(hookData.session_id, JSON.stringify(injectedIds), agent, Date.now());\n    }", `).run(hookData.session_id, JSON.stringify(injectedIds), agent, Date.now());\n      ${M('feedbackInsert')}\n    }`],
    ["    return {\n      additionalContext,\n      _metricFields: {", `    ${M('preReturn')}\n    return {\n      additionalContext,\n      _metricFields: {`],
    ["  } finally {\n    db.close();\n  }\n}", `  } finally {\n    ${M('returnBuild')}\n    db.close();\n    ${M('dbClose')}\n  }\n}`]
  ]);
  patch('scripts/lib/context-file.mjs', [
    ["  const existing = readExistingContext(filePath);", `  ${M('cf.build')}\n  const existing = readExistingContext(filePath);`],
    ["  writeFileSync(filePath, truncated.fullContent, 'utf8');\n  ensureIgnoreRule(cwd);", `  ${M('cf.readExisting')}\n  writeFileSync(filePath, truncated.fullContent, 'utf8');\n  ensureIgnoreRule(cwd);\n  ${M('cf.fileWrite')}`],
    ["  recordWriteHistory(db, sessionId, truncated.hash, truncated.body, bytes, true);\n  return { written: true", `  recordWriteHistory(db, sessionId, truncated.hash, truncated.body, bytes, true);\n  ${M('cf.history')}\n  return { written: true`]
  ]);
  patch('scripts/lib/retrieval.mjs', [
    ["  const promptTokens = new Set(promptTokenList);", `  ${M('r.tokenize')}\n  const promptTokens = new Set(promptTokenList);`],
    ["  const cachedQuery = sig ? readQueryEmbeddingCache(db, promptText, sig) : null;\n  const { provider, circuit } = getProviderWithCircuit(db, config);",
     `  ${M('r.ftsProviderSig')}\n  const cachedQuery = sig ? readQueryEmbeddingCache(db, promptText, sig) : null;\n  ${M('r.qcacheRead')}\n  const { provider, circuit } = getProviderWithCircuit(db, config);\n  ${M('r.circuit')}`],
    ["  // Spec 2026-12-09 §11 A2: the embedding request is the one wait", `  ${M('r.providerLoad')}\n  // Spec 2026-12-09 §11 A2: the embedding request is the one wait`],
    ["    const tAhead = Date.now();", `    ${M('r.yields')}\n    const tAhead = Date.now();`],
    ["    const embedded = await embedding;\n    const resumedAt = Date.now();", `    ${M('r.preAwait')}\n    const embedded = await embedding;\n    ${M('r.embedWait')}\n    const resumedAt = Date.now();`],
    ["    embedMs = embedTime();\n  }\n  const { ftsRows, candidateRows } = lexicalAhead", `    embedMs = embedTime();\n  }\n  ${M('r.embedBookkeeping')}\n  const { ftsRows, candidateRows } = lexicalAhead`],
    ...(AFTER ? [
      ["  const tDbRead = Date.now();\n  const { cosineScores", `  ${M('r.replayLexical')}\n  const tDbRead = Date.now();\n  const { cosineScores`],
      ["  const staleVecs = staleAhead ? replayAhead(staleAhead) : countStaleVecs(db, sig);", `  ${M('r.vectorQuery')}\n  const staleVecs = staleAhead ? replayAhead(staleAhead) : countStaleVecs(db, sig);\n  ${M('r.staleVecs')}`],
      ["    staleAhead = computeAhead(() => countStaleVecs(db, sig));", `    ${M('r.vectorPrepareAhead')}\n    staleAhead = computeAhead(() => countStaleVecs(db, sig));\n    ${M('r.staleAhead')}`],
    ] : [
      ["  const { cosineScores, topIds: cosineTopIds, pool: candidatePool, cosineMs } =\n    vectors.query(db, { sig, queryVec, scopeSql: vecScopeClause, scopeParams: vecScopeParams, k: limit * 2 });",
       `  ${M('r.replayLexical')}\n  const { cosineScores, topIds: cosineTopIds, pool: candidatePool, cosineMs } =\n    vectors.query(db, { sig, queryVec, scopeSql: vecScopeClause, scopeParams: vecScopeParams, k: limit * 2 });\n  ${M('r.vectorQuery')}`],
      ["  const dbReadMs = Date.now() - tDbRead - cosineMs;", `  ${M('r.staleVecs')}\n  const dbReadMs = Date.now() - tDbRead - cosineMs;`],
    ]),
    ["  const candidates = loadRowsByIds(db, [...candidateIds]);", `  const candidates = loadRowsByIds(db, [...candidateIds]);\n  ${M('r.loadRows')}`],
    ["  scored.sort(compareScored(fusedFirst));\n\n  // Tester #453", `  ${M('r.scoreJaccard')}\n  scored.sort(compareScored(fusedFirst));\n\n  // Tester #453`]
  ]);

  console.log('instrumented');
} else if (command === 'aggregate') {
  const [file, tag = 'service'] = [root, flag];
  const all = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // A bench root name (service, base-service, ...) selects that root; otherwise the tag (service|inline).
  const byRoot = all.some((r) => r.root === tag);
  const rows = all.filter((r) => (byRoot ? r.root === tag : r.tag === tag) && r.d['r.embedWait'] !== undefined);
  const q = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r.d)))];
  const pre = ['blacklist','imports','openDb','getMode','loadConfig','projectKey','upsertSession','r.tokenize','r.ftsProviderSig','r.qcacheRead','r.circuit','r.providerLoad','r.yields','r.lexicalAhead','r.stableAhead','r.vectorPrepareAhead','r.staleAhead','r.preAwait'];
  console.log(`tag=${tag} n=${rows.length}`);
  const fmt = (x) => x.toFixed(1).padStart(7);
  console.log('stage'.padEnd(24), '   p50', '    p90', '   mean');
  for (const k of keys) { const v = rows.map((r) => r.d[k] ?? 0); console.log(k.padEnd(24), fmt(q(v, .5)), fmt(q(v, .9)), fmt(v.reduce((a, b) => a + b, 0) / v.length)); }
  // post-embed = everything after r.embedWait
  const post = rows.map((r) => Object.entries(r.d).filter(([k]) => !pre.includes(k) && k !== 'r.embedWait' && k !== 'total').reduce((a, [, x]) => a + x, 0));
  const preSum = rows.map((r) => pre.reduce((a, k) => a + (r.d[k] ?? 0), 0));
  const emb = rows.map((r) => r.d['r.embedWait']);
  console.log('pre-embed-await sum      ', fmt(q(preSum, .5)), fmt(q(preSum, .9)));
  console.log('embedWait (residual)     ', fmt(q(emb, .5)), fmt(q(emb, .9)));
  console.log('post-embed sum           ', fmt(q(post, .5)), fmt(q(post, .9)));
  const mb = rows.map((r) => r.msBusiness); console.log('msBusiness               ', fmt(q(mb, .5)), fmt(q(mb, .9)));
  const ne = rows.map((r) => r.msBusiness - Math.max(r.embed ?? 0, r.ahead ?? 0)); console.log('msBusiness-max(embed,ahead)', fmt(q(ne, .5)), fmt(q(ne, .9)));

} else {
  throw new Error('usage: instrument <clone> --before|--after | aggregate <file.jsonl> <root>');
}
