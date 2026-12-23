import { cmdAuditList, cmdAuditShow } from '../../cmd/audit.mjs';
import { cmdList, cmdListJson } from '../../cmd/list.mjs';
import { cmdMode } from '../../cmd/mode.mjs';
import { cmdShow } from '../../cmd/show.mjs';
import { CliError } from '../../cli-intent.mjs';
import { resolveProjectKey } from '../../project-key.mjs';
import { formatAgeDays, formatLocalTimestamp } from '../text.mjs';

export async function list({ query, limit = 20, offset = 0, days = 30, scope = 'project', json, score, quarantined, 'never-injected': neverInjected }, { openStore }) {
  if (json) {
    const payload = await cmdListJson(openStore(), { cwd: process.cwd(), limit, offset, query: query || null, scope });
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  const rows = await cmdList(openStore(), { cwd: process.cwd(), limit, offset, scope, quarantined, neverInjected, days, query: query || null });
  if (!rows.length) {
    process.stdout.write(
      quarantined
        ? 'ccmem: no quarantined memories\n'
        : neverInjected
          ? 'ccmem: no never-injected memories\n'
          : 'ccmem: no memories\n'
    );
  } else if (quarantined) {
    for (const row of rows) {
      process.stdout.write(
        `[m${row.id}] ${row.type} | ${row.scope} | ${row.source} trust=${Number(row.trust_score ?? 0).toFixed(2)} quarantined=${formatAgeDays(row.quarantined_at)} reason=${row.reason ?? 'unknown'}\n`
      );
    }
  } else {
    for (const row of rows) {
      const scoreSuffix = score && row.score
        ? ` | score fused=${Number(row.score.fused ?? 0).toFixed(3)} fts=${Number(row.score.fts ?? 0).toFixed(3)} jaccard=${Number(row.score.jaccard ?? 0).toFixed(3)} semantic=${Number(row.score.semantic ?? 0).toFixed(3)}`
        : '';
      const neverSuffix = neverInjected
        ? ` | trust=${Number(row.trust_score ?? 0).toFixed(2)}`
        : '';
      const originSuffix = row.origin_agent ? ` | origin_agent=${row.origin_agent}` : '';
      process.stdout.write(`[m${row.id}] ${row.type} | ${row.scope} ${row.content}${neverSuffix}${scoreSuffix}${originSuffix}\n`);
    }
  }
}

export async function show({ id, json }, { openStore }) {
  if (json) return showJson(id, openStore());
  const row = await cmdShow(openStore(), { id });
  if (!row) throw new CliError('memory not found', { exitCode: 2, status: 'not_found', id });
  process.stdout.write(`[m${row.id}] ${row.type} | ${row.scope}${row.project_key ? `:${row.project_key}` : ''}\n`);
  process.stdout.write(`${row.content}\n`);
  process.stdout.write(`trust=${Number(row.trust_score ?? 0).toFixed(2)} status=${row.status} decay=${row.decay_status}\n`);
  if (row.origin_agent) {
    process.stdout.write(`origin_agent: ${row.origin_agent}\n`);
  }
  if (row.injection_history?.length) {
    process.stdout.write('\nRecent injections (last 14d):\n');
    for (const item of row.injection_history) {
      process.stdout.write(
        `  ${formatAgeDays(item.created_at)}  fts=${Number(item.score?.fts ?? 0).toFixed(3)} jac=${Number(item.score?.jac ?? 0).toFixed(3)} cos=${Number(item.score?.cos ?? 0).toFixed(3)} fused=${Number(item.score?.f ?? 0).toFixed(3)}\n`
      );
    }
    process.stdout.write(`  (${row.injection_history.length} times in 14d)\n`);
  }
}

/** Read-only: not through cmdShow, whose tier 1.5 maintenance writes to the database. */
function showJson(id, db) {
  const projectKey = resolveProjectKey(process.cwd());
  const row = db.prepare(
    `SELECT id, scope, project_key, type, content, pinned, source, trust_score, tags,
            created_at, updated_at, status, decay_status
     FROM memories
     WHERE id = ?`
  ).get(id);
  const visible = row
    && row.status === 'active'
    && ['active', 'probation'].includes(row.decay_status)
    && (row.scope === 'global' || (row.scope === 'project' && row.project_key === projectKey));
  // Orca maps exactly exit 2 to "no such memory".
  if (!visible) {
    throw new CliError(`memory ${id} is not available here (it may be archived or belong to another project)`, { exitCode: 2, status: 'not_found', id });
  }
  process.stdout.write(`${JSON.stringify({ version: 1, project_key: projectKey, memory: pickReadRow(row) })}\n`);
}

/** The read-contract columns of one memory, without the embedding and internal bookkeeping `SELECT *` carries. */
function pickReadRow(row) {
  return {
    id: row.id,
    scope: row.scope,
    project_key: row.project_key,
    type: row.type,
    content: row.content,
    pinned: row.pinned,
    source: row.source,
    trust_score: row.trust_score,
    tags: row.tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
    score: null
  };
}

export async function mode({ mode: wanted }, { openStore }) {
  const result = await cmdMode(openStore(), { mode: wanted });
  process.stdout.write(`ccmem: mode=${result.mode}\n`);
}

export async function auditShow({ id }, { openStore }) {
  const row = await cmdAuditShow(openStore(), { id });
  if (row === null) throw new CliError(`audit row ${id} not found`, { exitCode: 2, status: 'not_found', id });
  process.stdout.write(`${JSON.stringify(row)}\n`);
}

export function auditList({ action, limit, json }, { openStore }) {
  const rows = cmdAuditList(openStore(), { action, limit });
  if (json) {
    process.stdout.write(`${JSON.stringify(rows)}\n`);
  } else if (!rows.length) {
    process.stdout.write('ccmem: no audit rows\n');
  } else {
    for (const row of rows) {
      const count = JSON.parse(row.affected_ids ?? '[]').length;
      process.stdout.write(`${row.id}  ${formatLocalTimestamp(row.ts)}  ${row.action}  ${count} ${count === 1 ? 'memory' : 'memories'}  ${String(row.details ?? '').slice(0, 160)}\n`);
    }
  }
}
