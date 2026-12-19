import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { INJECTABLE_WHERE, injectableWhere } from './injectable.mjs';
import { renderRetrievedBlock, renderStableContext } from './render.mjs';

const CONTEXT_DIR = '.ccmem';
const CONTEXT_FILE = 'context.md';
export const CONTEXT_EMPTY_SENTINEL = '<!-- ccmem: no relevant memories -->\n';
export const MAX_CONTEXT_FILE_BYTES = 12288;
export const STABLE_SECTION_MAX_BYTES = 4096;
// Project lines reserved inside the stable section before globals fill it.
export const PROJECT_STABLE_SHARE_BYTES = 2048;
const EXCLUDE_RULE = '.ccmem/';
const GITDIR_PREFIX = 'gitdir:';
const GITIGNORE_HINT = 'ccmem: hint — add .ccmem/ to .gitignore to exclude context cache\n';
const STALE_CONTEXT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function resolveGitDir(cwd) {
  const gitPath = path.join(cwd, '.git');
  if (!existsSync(gitPath)) {
    return null;
  }

  try {
    if (statSync(gitPath).isDirectory()) {
      return gitPath;
    }

    const raw = readFileSync(gitPath, 'utf8').trim();
    if (!raw.startsWith(GITDIR_PREFIX)) {
      return null;
    }

    const gitDir = raw.slice(GITDIR_PREFIX.length).trim();
    return path.resolve(cwd, gitDir);
  } catch {
    return null;
  }
}

function hasExcludeRule(text) {
  return text.split('\n').some((line) => line.trim() === EXCLUDE_RULE);
}

function ensureContextExcluded(cwd) {
  const gitDir = resolveGitDir(cwd);
  if (!gitDir) {
    return false;
  }

  try {
    const infoDir = path.join(gitDir, 'info');
    const excludePath = path.join(infoDir, 'exclude');
    mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    if (hasExcludeRule(existing)) {
      return true;
    }

    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    appendFileSync(excludePath, `${prefix}${EXCLUDE_RULE}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function maybeWarnGitignore(cwd) {
  try {
    const gitignorePath = path.join(cwd, '.gitignore');
    const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
    if (!gitignore.includes(EXCLUDE_RULE)) {
      process.stderr.write(GITIGNORE_HINT);
    }
  } catch {
    process.stderr.write(GITIGNORE_HINT);
  }
}

function ensureIgnoreRule(cwd) {
  const gitPath = path.join(cwd, '.git');
  const gitignorePath = path.join(cwd, '.gitignore');
  if (!existsSync(gitPath) && !existsSync(gitignorePath)) {
    return;
  }

  if (!ensureContextExcluded(cwd)) {
    maybeWarnGitignore(cwd);
  }
}

function getContextDir(cwd) {
  return path.join(cwd, CONTEXT_DIR);
}

function normalizeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length >= 8 ? sessionId : 'unknown';
}

// Named from a hash of the whole session id, not its first characters: Codex
// and OMP ids are UUIDv7, whose leading hex digits are a millisecond timestamp
// that changes only about every 65 s, so two sessions started close together
// in one project would share (and overwrite) a prefix-named file. An id too
// short to be real still maps to the one shared `context-unknown.md`.
export function contextFileName(sessionId) {
  const normalized = normalizeSessionId(sessionId);
  if (normalized === 'unknown') {
    return 'context-unknown.md';
  }
  return `context-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}.md`;
}

export function getContextFilePath(cwd, sessionId = null) {
  return path.join(getContextDir(cwd), contextFileName(sessionId));
}

function readExistingContext(filePath) {
  if (!existsSync(filePath)) {
    return null;
  }

  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function extractContentHash(text) {
  return text?.match(/^<!-- content-hash:\s*([a-f0-9]+) -->$/m)?.[1] ?? null;
}

// The file body is a list of sections joined by a blank line; the hash covers
// all of them, so a change to any section rewrites the file and an unchanged
// file is never rewritten (prompt-cache friendly re-reads). A notice (one
// line, e.g. a backend switch waiting for approval) leads the body and counts
// against the whole-file cap only.
function buildHashedContent(stableText, rows, notice = null) {
  const retrieved = rows.length ? renderRetrievedBlock(rows) : '';
  // A notice alone still says there are no memories, in the sentinel's words.
  const empty = notice && !stableText && !retrieved ? CONTEXT_EMPTY_SENTINEL.trimEnd() : '';
  const sections = [notice, stableText, retrieved, empty].filter(Boolean);
  const body = sections.join('\n\n');
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 8);
  return {
    body,
    hash,
    fullContent: `<!-- content-hash: ${hash} -->\n${body}`
  };
}

// #744: whole units in rank order. A unit is kept when every budget still holds with it, else it is skipped and the
// fill goes on with the next (the stable section's rule, buildStableSection) -- never cut to a prefix. Each budget is
// `{ size(kept) -> number, max }`, measured on the final rendered output in the unit its consumer enforces. Retrieved
// rows number at most inject.max_per_prompt, so re-rendering per candidate stays a handful of renders.
function fillWholeUnits(units, budgets) {
  const kept = [];
  let skipped = 0;
  for (const unit of units) {
    const candidate = [...kept, unit];
    if (budgets.every((budget) => budget.size(candidate) <= budget.max)) kept.push(unit);
    else skipped += 1;
  }
  return { kept, skipped };
}

// The file cap in UTF-8 bytes on the whole file; with retrieved inlining on, also the host's character cap on the
// inline payload, so the file and the conversation carry the same rows and the delivered ids stay one set.
function fitRetrievedRows(rows, stableText, notice, { inline = false } = {}) {
  const budgets = [{
    max: MAX_CONTEXT_FILE_BYTES,
    size: (kept) => Buffer.byteLength(buildHashedContent(stableText, kept, notice).fullContent, 'utf8')
  }];
  if (inline) budgets.push({ max: INLINE_MAX_CHARS, size: (kept) => inlineText([renderRetrievedBlock(kept)]).length });
  const { kept, skipped } = fillWholeUnits(rows, budgets);
  return { ...buildHashedContent(stableText, kept, notice), rows: kept, skipped };
}

function parseMemberIds(memberIds) {
  try {
    const parsed = JSON.parse(memberIds ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Stable rows in the injection cache's ranked order (rankRows: pinned,
// priority, recency), global cache first, then the project scope(s). Returns
// every member; the byte cap and the project/global fill order are applied
// when the section is built (buildStableSection).
export function selectStableRows(db, projectKey, { disableScopeIsolation = false, strictScope = false, asOf } = {}) {
  const unscoped = disableScopeIsolation && !strictScope;
  const scopeClause = unscoped ? '' : "WHERE scope = 'global' OR scope = ?";
  const scopeParams = unscoped ? [] : [`project:${projectKey}`];
  const caches = db.prepare(
    `SELECT member_ids
     FROM injection_cache
     ${scopeClause}
     ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, scope`
  ).all(...scopeParams);
  const ids = [...new Set(caches.flatMap((row) => parseMemberIds(row.member_ids)))];
  if (!ids.length) {
    return [];
  }

  // #585: the same predicate the cache writers fill member_ids with (`injectableWhere`). Without it a cache that still
  // names a row archived or expired after the last rebuild injected content the person had already forgotten, and the
  // 4 KiB stable section is full on real data, so each stale row also crowded out a live rule. The reader's earlier
  // hand-copy had dropped the retrieval-only term, so an Orca correction could still be injected here.
  if (strictScope) asOf ??= Date.now();
  const byId = new Map(
    db.prepare(
      `SELECT id, scope, content, pinned
       FROM memories
       WHERE id IN (SELECT value FROM json_each(?))
       ${strictScope ? injectableWhere('',{bindAsOf:true}) : INJECTABLE_WHERE}
       ${strictScope ? `AND ((scope = 'global' AND project_key IS NULL) OR (scope = 'project' AND project_key = ?))
       AND created_at <= ?` : ''}`
    ).all(JSON.stringify(ids), ...(strictScope ? [asOf,projectKey,asOf] : [])).map((row) => [row.id, row])
  );
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

/**
 * Per row, computed once per build: the UTF-8 bytes of its section line `- [(pinned) ]content` and of that line's trailing
 * whitespace (what the render's trim() removes when it is the last line). Round nine (#644 R9-11): every candidate used
 * to rebuild the line string and re-measure it several times, a full pass over every row's content per check -- 40-125
 * ms a prompt on a project whose caches name 11k rows (3.7 MB), of which ~12 fit. Splitting the measure at the prefix
 * and at the trimmed end splits no surrogate pair (the prefix is ASCII; whitespace is BMP), so the sums are exact.
 */
function stableLineMeasure() {
  const measured = new Map();
  return (row) => {
    let m = measured.get(row);
    if (m === undefined) {
      const content = `${row.content}`;
      const prefixBytes = row.pinned ? 11 : 2; // '- (pinned) ' | '- '
      const contentBytes = Buffer.byteLength(content, 'utf8');
      const kept = content.trimEnd();
      // All-whitespace content: trim() also takes the prefix's last space, leaving '-' / '- (pinned)'.
      const trailing = kept.length ? Buffer.byteLength(content.slice(kept.length), 'utf8') : contentBytes + 1;
      m = { bytes: prefixBytes + contentBytes, trailing };
      measured.set(row, m);
    }
    return m;
  };
}

// Whole rows only, within STABLE_SECTION_MAX_BYTES, filled in this order
// (each group keeps the cache's rank order):
//   (a) pinned rows, project before global;
//   (b) project rows while project lines stay within PROJECT_STABLE_SHARE_BYTES;
//   (c) global rows;
//   (d) project rows left over from (b).
// Without (b) a few KB of globals starve every project rule (the global cache
// alone is MBs on real data). A row that does not fit is skipped and the fill
// goes on; a row too big for the section on its own is named on stderr, and
// any cut is reported (spec A4).
export function buildStableSection(projectKey, stableRows, { quiet = false } = {}) {
  const rows = stableRows ?? [];
  const isProject = (row) => row.scope === 'project';
  const pinned = rows.filter((row) => row.pinned);
  const unpinnedProject = rows.filter((row) => !row.pinned && isProject(row));
  const phases = [
    { rows: [...pinned.filter(isProject), ...pinned.filter((row) => !isProject(row))] },
    { rows: unpinnedProject, projectShare: true },
    { rows: rows.filter((row) => !row.pinned && !isProject(row)) },
    { rows: unpinnedProject }
  ];

  // The size renderStableContext(projectKey, kept + row) would have, kept as running sums instead of re-rendering the
  // whole section for every candidate (that was quadratic in the cache size, ~45 ms a prompt on real data). Equality
  // with the render is pinned by tests/unit/stable-section-bytes.test.mjs against the previous implementation.
  const measure = stableLineMeasure();
  const size = stableSectionSizer(projectKey, measure);
  const kept = [];
  const keptIds = new Set();
  let projectBytes = 0;
  for (const phase of phases) {
    for (const row of phase.rows) {
      if (keptIds.has(row.id)) {
        continue;
      }
      const lineBytes = measure(row).bytes + 1;
      if (phase.projectShare && projectBytes + lineBytes > PROJECT_STABLE_SHARE_BYTES) {
        continue;
      }
      if (size.with(row) > STABLE_SECTION_MAX_BYTES) {
        continue;
      }
      size.add(row);
      kept.push(row);
      keptIds.add(row.id);
      if (isProject(row)) {
        projectBytes += lineBytes;
      }
    }
  }
  const text = kept.length ? renderStableContext(projectKey, kept) : '';

  const solo = stableSectionSizer(projectKey, measure);
  for (const row of quiet ? [] : rows) {
    const soloBytes = solo.with(row);
    if (soloBytes > STABLE_SECTION_MAX_BYTES) {
      process.stderr.write(`ccmem: stable row m${row.id} skipped (${soloBytes}B > ${STABLE_SECTION_MAX_BYTES}B section)\n`);
    }
  }
  if (!quiet && kept.length < rows.length) {
    process.stderr.write(`ccmem: stable section trimmed to ${kept.length} of ${rows.length} mems\n`);
  }
  // ids in file order (renderStableContext puts [GLOBAL] before [PROJECT]).
  const ids = [...kept.filter((row) => !isProject(row)), ...kept.filter(isProject)].map((row) => row.id);
  return { text, ids };
}

/**
 * Byte length of renderStableContext(projectKey, rows) as rows are added, in O(1) per row. The render is
 * `[header, '', ('[GLOBAL]', ...globals, '')?, ('[PROJECT k]', ...project)?].join('\n').trim()`; every row line starts
 * with "- ", so trim() can only remove the last line's trailing whitespace (and, with no project rows, the blank line
 * after the globals) -- never reach into an earlier line.
 */
function stableSectionSizer(projectKey, measure) {
  const bytes = (text) => Buffer.byteLength(text, 'utf8');
  const HEADER = bytes('=== ccmem: stable context ===');
  const GLOBAL_TAG = bytes('[GLOBAL]');
  const PROJECT_TAG = bytes(`[PROJECT ${projectKey}]`);
  let globals = { count: 0, bytes: 0, lastTrailing: 0 };
  let project = { count: 0, bytes: 0, lastTrailing: 0 };
  const total = (g, p) => {
    // lines: header, '', then the global block (tag, rows, ''), then the project block (tag, rows)
    let lineBytes = HEADER;
    let lines = 2;
    if (g.count) {
      lineBytes += GLOBAL_TAG + g.bytes;
      lines += 2 + g.count;
    }
    if (p.count) {
      lineBytes += PROJECT_TAG + p.bytes;
      lines += 1 + p.count;
    }
    const untrimmed = lineBytes + (lines - 1);
    if (p.count) return untrimmed - p.lastTrailing;
    if (g.count) return untrimmed - 1 - g.lastTrailing;
    return HEADER;
  };
  const plus = (block, row) => {
    const m = measure(row);
    return { count: block.count + 1, bytes: block.bytes + m.bytes, lastTrailing: m.trailing };
  };
  return {
    with(row) {
      return row.scope === 'project' ? total(globals, plus(project, row)) : total(plus(globals, row), project);
    },
    add(row) {
      if (row.scope === 'project') project = plus(project, row);
      else globals = plus(globals, row);
    }
  };
}

/**
 * #585 criterion 5: how much of a project's stable context actually reaches a session. The same selection and fill
 * as a real write (selectStableRows, then buildStableSection), without writing or logging: `fit` rows of the
 * `injectable` ones the caches name (`members` counts every cached id, including rows no longer injectable).
 */
export function stableSectionFit(db, projectKey) {
  const scopes = ['global', ...(projectKey ? [`project:${projectKey}`] : [])];
  const members = db.prepare(`SELECT member_ids FROM injection_cache WHERE scope IN (${scopes.map(() => '?').join(', ')})`)
    .all(...scopes).flatMap((row) => parseMemberIds(row.member_ids));
  const rows = selectStableRows(db, projectKey);
  const { ids } = buildStableSection(projectKey, rows, { quiet: true });
  const kept = new Set(ids);
  const count = (scope, list) => list.filter((row) => row.scope === scope).length;
  return {
    members: new Set(members).size,
    injectable: rows.length,
    fit: ids.length,
    global: { injectable: count('global', rows), fit: count('global', rows.filter((row) => kept.has(row.id))) },
    project: { injectable: count('project', rows), fit: count('project', rows.filter((row) => kept.has(row.id))) }
  };
}

function nextPromptIdx(db, sessionId) {
  const normalized = normalizeSessionId(sessionId);
  const row = db.prepare(
    `SELECT MAX(prompt_idx) AS max_idx
     FROM context_write_log
     WHERE session_id = ?`
  ).get(normalized);
  return Number(row?.max_idx ?? 0) + 1;
}

function recordWriteHistory(db, sessionId, contentHash, content, bytes, written) {
  if (!db) {
    return;
  }

  try {
    const normalizedSessionId = normalizeSessionId(sessionId);
    const now = Date.now();
    const promptIdx = nextPromptIdx(db, normalizedSessionId);

    if (contentHash === 'empty') {
      db.prepare(
        `INSERT INTO context_write_log (session_id, prompt_idx, content_hash, bytes, written, written_at)
         VALUES (?, ?, 'empty', 0, ?, ?)`
      ).run(normalizedSessionId, promptIdx, written ? 1 : 0, now);
      return;
    }

    if (written) {
      db.prepare(
        `INSERT OR IGNORE INTO context_snapshots (content_hash, content, first_seen_at, hit_count)
         VALUES (?, ?, ?, 1)`
      ).run(contentHash, content, now);
    } else {
      db.prepare(
        `INSERT INTO context_snapshots (content_hash, content, first_seen_at, hit_count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(content_hash) DO UPDATE SET hit_count = hit_count + 1`
      ).run(contentHash, content, now);
    }

    db.prepare(
      `INSERT INTO context_write_log (session_id, prompt_idx, content_hash, bytes, written, written_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(normalizedSessionId, promptIdx, contentHash, bytes, written ? 1 : 0, now);
  } catch (error) {
    process.stderr.write(`ccmem: context history write failed (${error.message})\n`);
  }
}

// #453 / #744 (injection.inline_*): the most a hook may inline, in the unit the host enforces. Claude Code caps a
// hook's additionalContext string at 10,000 characters and replaces a longer one with a file path and a 2,000-character
// preview it does not ask the model to read (https://code.claude.com/docs/en/hooks, "JSON output"). The field is
// measured on its own, so the budget covers the whole string this module returns, framing included. `.length` counts
// UTF-16 code units, never fewer than the characters the host counts.
export const INLINE_MAX_CHARS = 10_000;
const INLINE_HEADER = '## ccmem context';

function inlineText(sections) {
  const body = sections.filter(Boolean).join('\n\n');
  return body ? `${INLINE_HEADER}\n${body}` : '';
}

// The inline payload for `additionalContext`: '' when there is nothing to say. Retrieved rows arrive already fitted to
// INLINE_MAX_CHARS (writeContextFile with `inlineRetrieved`); the stable section is capped at STABLE_SECTION_MAX_BYTES,
// below the bound. The check on the final string keeps a later change to those builders from bringing back the
// unbounded 1.9 MB SessionStart output (codex-omp spec §5.2): over the bound, `fallback` (today's output) is returned.
export function boundedInlineContext(sections, fallback) {
  const text = inlineText(sections);
  if (text.length > INLINE_MAX_CHARS) {
    process.stderr.write(`ccmem: inline context ${text.length} chars > ${INLINE_MAX_CHARS}, not inlined\n`);
    return fallback;
  }
  return text;
}

// stableIds in the result are the stable rows that actually landed in the
// file (after the byte cap), for injection telemetry. stableText and
// retrievedText are the capped sections as written, for inline injection.
export function writeContextFile(cwd, rows, sessionId = null, db = null, { stableRows = null, projectKey = null, notice = null, deliveredStableIds = null, retrievedLimit, preparedStable, inlineRetrieved = false } = {}) {
  const dir = getContextDir(cwd);
  mkdirSync(dir, { recursive: true });

  const filePath = getContextFilePath(cwd, sessionId);
  const stable = preparedStable ?? buildStableSection(projectKey, stableRows);
  const stableIds = new Set(deliveredStableIds === null ? stable.ids : stable.ids.filter((id) => deliveredStableIds.has(id)));
  const truncated = fitRetrievedRows(rows.filter((row) => !stableIds.has(row.id)).slice(0,retrievedLimit), stable.text, notice, { inline: inlineRetrieved });
  if (truncated.skipped > 0) {
    const bound = inlineRetrieved ? `${MAX_CONTEXT_FILE_BYTES}B or the ${INLINE_MAX_CHARS}-char inline bound` : `${MAX_CONTEXT_FILE_BYTES}B`;
    process.stderr.write(`ccmem: ${contextFileName(sessionId)} would exceed ${bound}, skipped ${truncated.skipped} of ${truncated.skipped + truncated.rows.length} mems\n`);
  }

  const sections = {
    stableIds: stable.ids,
    retrievedIds: truncated.rows.map((row) => row.id),
    stableText: stable.text,
    retrievedText: truncated.rows.length ? renderRetrievedBlock(truncated.rows) : ''
  };

  const existing = readExistingContext(filePath);
  if (existing && extractContentHash(existing) === truncated.hash) {
    const bytes = Buffer.byteLength(existing, 'utf8');
    recordWriteHistory(db, sessionId, truncated.hash, truncated.body, bytes, false);
    return { written: false, bytes, skipped: true, ...sections };
  }

  writeFileSync(filePath, truncated.fullContent, 'utf8');
  ensureIgnoreRule(cwd);
  const bytes = Buffer.byteLength(truncated.fullContent, 'utf8');
  recordWriteHistory(db, sessionId, truncated.hash, truncated.body, bytes, true);
  return { written: true, bytes, skipped: false, ...sections };
}

export function clearContextFile(cwd, sessionId = null, db = null) {
  const filePath = getContextFilePath(cwd, sessionId);
  if (existsSync(filePath)) {
    writeFileSync(filePath, CONTEXT_EMPTY_SENTINEL, 'utf8');
  }
  recordWriteHistory(db, sessionId, 'empty', '', 0, true);
  return 0;
}

export function cleanupStaleContextFiles(cwd, currentSessionId = null) {
  const dir = getContextDir(cwd);
  if (!existsSync(dir)) {
    return;
  }

  // Ages out every context-*.md alike, including the 8-character names written
  // before files were named by hash, so a live session's fresh file of either
  // form survives and only the current session's file is always kept.
  const currentFile = contextFileName(currentSessionId);
  const cutoffMs = Date.now() - STALE_CONTEXT_MAX_AGE_MS;

  try {
    for (const file of readdirSync(dir)) {
      const filePath = path.join(dir, file);

      if (file === CONTEXT_FILE) {
        try {
          unlinkSync(filePath);
        } catch {}
        continue;
      }

      if (!file.startsWith('context-') || !file.endsWith('.md') || file === currentFile) {
        continue;
      }

      try {
        if (statSync(filePath).mtimeMs < cutoffMs) {
          unlinkSync(filePath);
        }
      } catch {}
    }
  } catch {}
}
