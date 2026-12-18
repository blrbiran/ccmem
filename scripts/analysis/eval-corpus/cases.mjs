/**
 * Evaluation cases from the owner's own Claude Code transcripts (spec 2026-12-02-eval-corpus-pooled-model-labels-design.md
 * §1 and Revision 1: MUST 3, SUGGEST 16). Pure code, no model: which prompt is a candidate, dedupe and the seeded,
 * stratified sample are all decided here so that the same transcripts and seed give the same cases.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { tokenize } from '../../lib/retrieval.mjs';
import { secretScan } from '../../lib/threat-scan.mjs';

// Off-domain prompts with no user data in them (spec §1): a store holding nothing about them should return nothing.
const SYNTHETIC_PROMPTS = [
  '明天上海会下雨吗，需要带伞吗',
  '红烧肉怎么做才不腻',
  '去京都旅游三天怎么安排行程',
  '推荐几本适合睡前读的小说',
  '家里的绿萝叶子发黄是什么原因',
  'What is a good recipe for sourdough bread for beginners?',
  'How many days should I plan for a trip to Iceland in winter?',
  'Which running shoes are best for flat feet?',
  'Explain the offside rule in football in simple terms.',
  'What houseplants survive in a room with no direct sunlight?'
];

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

/**
 * A seeded sample of `n`: no project above `maxProjectShare` of n, and each script (CJK / Latin) close to its share of
 * the population. Script quotas are filled first; a shortfall is then filled under the project cap alone.
 */
export function sampleCases(candidates, { n, seed, maxProjectShare = 0.25 }) {
  const order = shuffled([...candidates].sort((a, b) => a.id.localeCompare(b.id)), seed);
  const projectCap = Math.max(1, Math.floor(n * maxProjectShare));
  const scripts = ['cjk', 'latin'];
  const share = Object.fromEntries(scripts.map((script) => [script, order.filter((c) => c.script === script).length / Math.max(1, order.length)]));
  const quota = { cjk: Math.round(n * share.cjk), latin: n - Math.round(n * share.cjk) };
  const perProject = new Map();
  const perScript = { cjk: 0, latin: 0 };
  const chosen = [];
  const chosenIds = new Set();
  const take = (candidate) => {
    chosen.push(candidate);
    chosenIds.add(candidate.id);
    perProject.set(candidate.project, (perProject.get(candidate.project) ?? 0) + 1);
    perScript[candidate.script] += 1;
  };
  for (const pass of ['quota', 'fill']) {
    for (const candidate of order) {
      if (chosen.length >= n) break;
      if (chosenIds.has(candidate.id)) continue;
      if ((perProject.get(candidate.project) ?? 0) >= projectCap) continue;
      if (pass === 'quota' && perScript[candidate.script] >= quota[candidate.script]) continue;
      take(candidate);
    }
  }
  return chosen;
}

/**
 * Confirmed Orca task goals (`objective.goal`, what Orca sends ccmem as the task query) with the run's `targetRepo`,
 * from the JSON records under `<orcaRoot>/control/**`. Read-only; exact duplicates (goal + repo) collapse to one case.
 */
export function readOrcaGoals(orcaRoot) {
  const found = new Map();
  const visit = (value, file, repos) => {
    if (Array.isArray(value)) { for (const inner of value) visit(inner, file, repos); return; }
    if (value === null || typeof value !== 'object') return;
    if (typeof value.targetRepo === 'string') repos.add(value.targetRepo);
    const goal = value.objective?.goal;
    if (typeof goal === 'string' && goal.trim()) {
      if (!found.has(goal)) found.set(goal, { files: new Set(), repos: new Set() });
      found.get(goal).files.add(file);
    }
    for (const inner of Object.values(value)) visit(inner, file, repos);
  };
  const runRepos = new Map();
  const walk = (dir, run) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, name.name);
      if (name.isDirectory()) {
        if (name.name === 'repo' || name.name === 'node_modules' || name.name === '.git') continue;
        walk(full, /^run-[0-9a-f-]+$/.test(name.name) ? full : run);
      } else if (name.isFile() && name.name.endsWith('.json') && statSync(full).size <= 2_000_000) {
        let parsed;
        try { parsed = JSON.parse(readFileSync(full, 'utf8')); } catch { continue; }
        const repos = runRepos.get(run ?? full) ?? new Set();
        runRepos.set(run ?? full, repos);
        visit(parsed, run ?? full, repos);
      }
    }
  };
  const control = path.join(orcaRoot, 'control');
  walk(control, null);
  const out = [];
  for (const [goal, { files }] of found) {
    const repos = [...new Set([...files].flatMap((file) => [...(runRepos.get(file) ?? [])]))].sort();
    for (const cwd of repos.length ? repos : [null]) {
      out.push({ prompt: goal, cwd, sessionId: null, timestamp: null, project: cwd, script: scriptOf(goal), origin: 'orca-goal',
        id: `o-${sha(`${cwd}\n${normalized(goal)}`).slice(0, 12)}` });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function syntheticCases() {
  return SYNTHETIC_PROMPTS.map((prompt, index) => ({
    id: `s-${String(index + 1).padStart(2, '0')}`, prompt, cwd: null, sessionId: null, timestamp: null,
    project: null, script: scriptOf(prompt), origin: 'synthetic'
  }));
}
