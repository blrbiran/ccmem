import { DatabaseSync } from 'node:sqlite';
import { cmdExport, cmdRunMemoryExport, cmdTaskMemoryExport, encodeTaskMemoryExport, readTaskQuery } from '../../cmd/export.mjs';
import { CliUsageError } from '../../cli-intent.mjs';
import { DB_BUSY_TIMEOUT_MS, getDbPath } from '../../db.mjs';
import { resolveProjectKey } from '../../project-key.mjs';

export function exportMemories({ scope = null }, { openStore }) {
  const payload = cmdExport(openStore(), { scope, projectKey: scope === 'project' ? resolveProjectKey(process.cwd()) : null });
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/** An Orca run reads an existing store at one instant, on its own read-only connection; it never creates or migrates one. */
export async function exportForRun({ 'query-stdin': ranked }) {
  if (ranked) return exportForTask();
  const projectKey = resolveProjectKey(process.cwd());
  const reader = new DatabaseSync(getDbPath(), { readOnly: true });
  try {
    reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
    process.stdout.write(`${JSON.stringify(cmdRunMemoryExport(reader, { projectKey }))}\n`);
  } finally { reader.close(); }
}

async function exportForTask() {
  const query = await readTaskQuery(process.stdin);
  if (query === null) throw new CliUsageError('the task query on stdin is empty, too long or not text');
  try {
    const projectKey = resolveProjectKey(process.cwd());
    const reader = new DatabaseSync(getDbPath(), {readOnly:true});
    let response;
    try {
      reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}; BEGIN;`);
      response = cmdTaskMemoryExport(reader,{projectKey,query});
      reader.exec('COMMIT');
    } finally { reader.close(); }
    const wire = encodeTaskMemoryExport(response);
    if (wire === null) throw new Error('unavailable');
    process.stdout.write(wire);
  } catch {
    process.stderr.write('ccmem: ccmem-task-memory-unavailable\n');
    return 1;
  }
}
