import { selectTaskRecall, TASK_QUERY_MAX_BYTES } from '../recall-intent.mjs';
import { currentVisibleMemoryWhere } from '../injectable.mjs';

export async function readTaskQuery(input) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      size += chunk.length;
      if (size > TASK_QUERY_MAX_BYTES) return null;
      chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks,size));
    return text.trim() && !text.includes('\0') ? text : null;
  } catch { return null; }
}

export function encodeTaskMemoryExport(response) {
  if (response === null) return null;
  const wire = JSON.stringify(response);
  return Buffer.byteLength(wire) > 512 * 1024 ? null : `${wire}\n`;
}

export function cmdTaskMemoryExport(db,{ projectKey, query, asOf = Date.now() }) {
  if (Buffer.byteLength(projectKey) > 512) return null;
  const memories = selectTaskRecall(db,query,projectKey,{forRun:true,asOf});
  return memories && { version:'orca-task-memory-v1',project_key:projectKey,exported_at:asOf,memories };
}

const EXPORT_ROWS = `SELECT id, scope, project_key, type, content, pinned, source,
                            trust_score, tags, created_at, updated_at
                     FROM memories`;

function runMemoryRows(db) {
  return db.prepare(`${EXPORT_ROWS} WHERE ${currentVisibleMemoryWhere()} ORDER BY id ASC`);
}

const runHeader = (projectKey, asOf) => ({ version: 'orca-run-memory-v1', project_key: projectKey, exported_at: asOf });

/** The bounded delivery is selected by Orca; this view proves eligibility at one read instant. */
export function cmdRunMemoryExport(db, { projectKey, asOf = Date.now() }) {
  return { ...runHeader(projectKey, asOf), memories: runMemoryRows(db).all(projectKey, asOf, asOf) };
}

/** Exact default export, bounded by the receiving process's stdout ceiling. Null means transport overflow. */
export function boundedRunMemoryExport(db, { projectKey, asOf, maxBytes }) {
  const parts = [`${JSON.stringify(runHeader(projectKey, asOf)).slice(0, -1)},"memories":[`];
  let bytes = Buffer.byteLength(parts[0]) + 3; // final ]} and LF
  for (const row of runMemoryRows(db).iterate(projectKey, asOf, asOf)) {
    const encoded = `${parts.length === 1 ? '' : ','}${JSON.stringify(row)}`;
    bytes += Buffer.byteLength(encoded);
    if (bytes > maxBytes) return null;
    parts.push(encoded);
  }
  return bytes > maxBytes ? null : parts.join('') + ']}\n';
}

export function cmdExport(db, { scope = null, projectKey = null } = {}) {
  let sql = `${EXPORT_ROWS} WHERE decay_status IN ('active', 'probation') AND status = 'active'`;
  const params = [];

  if (scope === 'global') {
    sql += ` AND scope = 'global'`;
  } else if (scope === 'project') {
    sql += ` AND scope = 'project' AND project_key = ?`;
    params.push(projectKey);
  }

  sql += ` ORDER BY id ASC`;
  const memories = db.prepare(sql).all(...params);

  return {
    version: '0.7',
    exported_at: Date.now(),
    memories
  };
}
