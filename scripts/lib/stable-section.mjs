import { INJECTABLE_WHERE } from './injectable.mjs';
import { parseIdList } from './recent-injections.mjs';
import { renderStableContext } from './render.mjs';

export const STABLE_SECTION_MAX_BYTES = 4096;
// Project lines reserved inside the stable section before globals fill it.
export const PROJECT_STABLE_SHARE_BYTES = 2048;

// Stable rows in the injection cache's ranked order (rankRows: pinned,
// priority, recency), global cache first, then the project scope(s). Returns
// every member; the byte cap and the project/global fill order are applied
// when the section is built (buildStableSection).
export function selectStableRows(db, projectKey, { disableScopeIsolation = false } = {}) {
  const scopeClause = disableScopeIsolation ? '' : "WHERE scope = 'global' OR scope = ?";
  const scopeParams = disableScopeIsolation ? [] : [`project:${projectKey}`];
  const caches = db.prepare(
    `SELECT member_ids
     FROM injection_cache
     ${scopeClause}
     ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, scope`
  ).all(...scopeParams);
  const ids = [...new Set(caches.flatMap((row) => parseIdList(row.member_ids)))];
  if (!ids.length) {
    return [];
  }

  // #585: the same predicate the cache writers fill member_ids with (`injectableWhere`). Without it a cache that still
  // names a row archived or expired after the last rebuild injected content the person had already forgotten, and the
  // 4 KiB stable section is full on real data, so each stale row also crowded out a live rule. The reader's earlier
  // hand-copy had dropped the retrieval-only term, so an Orca correction could still be injected here.
  const byId = new Map(db.prepare(
    `SELECT id, scope, content, pinned FROM memories WHERE id IN (SELECT value FROM json_each(?)) ${INJECTABLE_WHERE}`
  ).all(JSON.stringify(ids)).map((row) => [row.id, row]));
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
    .all(...scopes).flatMap((row) => parseIdList(row.member_ids));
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
