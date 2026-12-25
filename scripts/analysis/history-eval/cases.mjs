/**
 * Evaluation cases from the owner's own Claude Code transcripts (spec 2026-12-02-eval-corpus-pooled-model-labels-design.md
 * §1 and Revision 1: MUST 3, SUGGEST 16). Pure code, no model: which prompt is a candidate, dedupe and the seeded shuffle
 * are all decided here so that the same transcripts and seed give the same cases.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { tokenize } from '../../lib/retrieval.mjs';
import { secretScan } from '../../lib/threat-scan.mjs';

const DROP_PREFIXES = ['<command-name>', '<command-message>', '<local-command-stdout>', 'Caveat:', '[Request interrupted'];
// Text that opens with a wrapper tag (<task-notification>, <local-command-caveat>, ...) is harness- or agent-written.
const WRAPPER_TAG = /^<[a-z][a-z0-9-]*>/i;
const STACK_LINE = /^\s+at .+:\d+/m;
// Dispatch worktrees and scratch dirs: agent sessions started as `cli` in tmux (Revision 1, MUST 3).
const AGENT_CWD = [/(^|\/)\.wt-/, /^\/tmp(\/|$)/, /^\/private\/tmp(\/|$)/, /^\/var\/folders(\/|$)/, /^\/private\/var\/folders(\/|$)/];

function isAgentCwd(cwd) {
  return AGENT_CWD.some((pattern) => pattern.test(String(cwd ?? '')));
}

/** The owner-typed text of one transcript line, or `{ skip: <reason> }`. */
function promptOf(entry) {
  if (!entry || entry.type !== 'user') return { skip: 'not-user' };
  if (entry.isSidechain === true) return { skip: 'sidechain' };
  if (entry.isMeta === true) return { skip: 'meta' };
  const content = entry.message?.content;
  let text;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content) && content.length > 0 && content.every((block) => block?.type === 'text')) {
    text = content.map((block) => String(block.text ?? '')).join('\n');
  } else return { skip: 'non-text-block' };
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (text === '') return { skip: 'reminder-only' };
  if (DROP_PREFIXES.some((prefix) => text.startsWith(prefix)) || WRAPPER_TAG.test(text)) return { skip: 'harness' };
  if (text.length < 12 || text.length > 600 || text.split('\n').length > 8 || text.includes('```') || STACK_LINE.test(text)) {
    return { skip: 'paste' };
  }
  if (tokenize(text).length === 0) return { skip: 'no-tokens' };
  if (secretScan(text).length > 0) return { skip: 'secret' };
  return { text };
}

function scriptOf(text) {
  return /[㐀-鿿]/u.test(text) ? 'cjk' : 'latin';
}

const normalized = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const sha = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Every candidate prompt under `projectsDir/<project>/*.jsonl` (top-level session files only; subagent transcripts live
 * deeper and are agent-written). A session counts only when its first `entrypoint` is "cli" (missing or "sdk-cli" is
 * `claude -p` / SDK traffic, i.e. agent-written) and its cwd is not an agent dispatch dir.
 */
export function readCandidates(projectsDir) {
  const skipped = {};
  const bump = (reason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const candidates = [];
  for (const project of readdirSync(projectsDir).sort()) {
    const dir = path.join(projectsDir, project);
    if (!statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()) {
      let entrypoint;
      let lines;
      // A live session may be removed between the listing and the read; it is simply not a candidate.
      try { lines = readFileSync(path.join(dir, file), 'utf8').split('\n'); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        bump('vanished');
        continue;
      }
      const parsed = [];
      for (const line of lines) {
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entrypoint === undefined && typeof entry.entrypoint === 'string') entrypoint = entry.entrypoint;
        if (entry.type === 'user') parsed.push(entry);
      }
      if (entrypoint !== 'cli') { bump(`session-entrypoint-${entrypoint ?? 'missing'}`); continue; }
      for (const entry of parsed) {
        if (isAgentCwd(entry.cwd)) { bump('agent-cwd'); continue; }
        const result = promptOf(entry);
        if (result.skip) { bump(result.skip); continue; }
        candidates.push({
          prompt: result.text, cwd: entry.cwd ?? null, sessionId: entry.sessionId ?? null,
          timestamp: entry.timestamp ?? null, project, script: scriptOf(result.text), origin: 'transcript'
        });
      }
    }
  }
  return { candidates, skipped };
}

function jaccard(a, b) {
  let inter = 0;
  for (const token of a) if (b.has(token)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Exact duplicates (normalized text) anywhere, then near-duplicates (token Jaccard ≥ 0.8) within one project. */
export function dedupe(candidates) {
  const ordered = [...candidates].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || a.prompt.localeCompare(b.prompt));
  const seen = new Set();
  const keptByProject = new Map();
  const kept = [];
  let exact = 0;
  let near = 0;
  for (const candidate of ordered) {
    const key = sha(normalized(candidate.prompt));
    if (seen.has(key)) { exact += 1; continue; }
    seen.add(key);
    const tokens = new Set(tokenize(candidate.prompt));
    const earlier = keptByProject.get(candidate.project) ?? [];
    if (earlier.some((other) => jaccard(tokens, other) >= 0.8)) { near += 1; continue; }
    earlier.push(tokens);
    keptByProject.set(candidate.project, earlier);
    kept.push({ ...candidate, id: `t-${key.slice(0, 12)}` });
  }
  return { kept, exact, near };
}

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(items, seed) {
  const random = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
