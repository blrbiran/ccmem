import { readFileSync } from 'node:fs';
import { writeAudit } from '../audit.mjs';
import { CliError } from '../cli-intent.mjs';
import { loadConfig } from '../config.mjs';
import { findNearDuplicate } from '../dedup.mjs';
import { resolveProjectKey } from '../project-key.mjs';
import { insertMemory } from './save.mjs';

function runtimeEmbeddingEnabled(db) {
  const cfg = loadConfig();
  const kv = db.prepare(`SELECT value FROM config_kv WHERE key = 'embedding.enabled'`).get()?.value ?? null;
  return kv != null ? kv === 'true' : Boolean(cfg.embedding?.enabled);
}

function parseTags(tags) {
  if (Array.isArray(tags)) {
    return tags;
  }

  if (typeof tags === 'string' && tags.trim()) {
    try {
      const parsed = JSON.parse(tags);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return [];
}

export class ImportDocumentError extends CliError {
  constructor(message) {
    super(message, { exitCode: 64, status: 'refused' });
  }
}

function validImportRow(row) {
  return row !== null && typeof row === 'object' && !Array.isArray(row)
    && ['global', 'project'].includes(row.scope)
    && typeof row.type === 'string' && row.type.trim().length > 0
    && typeof row.content === 'string' && row.content.trim().length > 0
    && (row.project_key == null || typeof row.project_key === 'string')
    && (row.tags == null || typeof row.tags === 'string' || (Array.isArray(row.tags) && row.tags.every((tag) => typeof tag === 'string')));
}

/** The shipped 0.6 exporter omitted later bookkeeping columns; rows still carry its five import fields. */
function adaptV06Rows(rows) {
  return rows.map((row) => ({ ...row, project_key: row.project_key ?? null, tags: row.tags ?? '[]' }));
}

/** Read and validate the whole document before any target database exists. */
export function readImportDocument(filePath) {
  let data;
  try {
    data = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new ImportDocumentError(`import cannot read ${JSON.stringify(filePath)} (${error.code ?? 'invalid JSON'})`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new ImportDocumentError('import document must be a JSON object');
  }
  if (!['0.6', '0.7'].includes(data.version)) {
    throw new ImportDocumentError(`import supports export version 0.6 or 0.7; got ${JSON.stringify(data.version ?? null)}`);
  }
  if (!Array.isArray(data.memories)) throw new ImportDocumentError('import export memories must be an array');
  const rows = data.version === '0.6' ? adaptV06Rows(data.memories) : data.memories;
  const invalid = rows.findIndex((row) => !validImportRow(row));
  if (invalid !== -1) throw new ImportDocumentError(`import: invalid memory at memories[${invalid}]`);
  return rows;
}

/** #567: what "the same memory" means for import: same scope, same text up to case, Unicode form and whitespace. */
function normalizeContent(text) {
  return String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * #567: importing the same export twice used to double every memory. A row whose normalized content already exists as
 * a memory of the same scope with status 'active' (any decay state: an archived or quarantined copy is still the same
 * memory) -- or earlier in the same file -- is skipped and counted as a duplicate. A near-duplicate (the daemon's dedup thresholds, trigram lane: imports carry no vector) is imported, and
 * only counted. A row insertMemory refuses (too long, a tier-1 rejection) is counted as failed, not as a duplicate.
 */
export async function cmdImport(db, { cwd, filePath }) {
  return importRows(db, cwd, readImportDocument(filePath));
}

export async function importRows(db, cwd, memories) {
  if (memories.length === 0) {
    return { imported: 0, skipped: 0, duplicates: 0, near_duplicates: 0, failed: 0, pending_embeddings: 0 };
  }
  const cfg = loadConfig();
  const dedupOn = cfg?.dedup?.enabled !== false;
  const known = new Map();
  const knownFor = (scope, projectKey) => {
    const key = scope === 'global' ? 'global' : `project:${projectKey}`;
    if (!known.has(key)) {
      const rows = scope === 'global'
        ? db.prepare(`SELECT id, content FROM memories WHERE status = 'active' AND scope = 'global' ORDER BY id`).all()
        : db.prepare(`SELECT id, content FROM memories WHERE status = 'active' AND scope = 'project' AND project_key = ? ORDER BY id`).all(projectKey);
      const byContent = new Map();
      for (const row of rows) {
        const normalized = normalizeContent(row.content);
        if (!byContent.has(normalized)) byContent.set(normalized, Number(row.id));
      }
      known.set(key, byContent);
    }
    return known.get(key);
  };
  let imported = 0;
  let duplicates = 0;
  let nearDuplicates = 0;
  let failed = 0;

  for (const [row, memory] of memories.entries()) {
    try {
      const { scope } = memory;
      const projectKey = scope === 'global' ? null : (memory.project_key ?? resolveProjectKey(cwd));
      const normalized = normalizeContent(memory.content);
      if (knownFor(scope, projectKey).has(normalized)) {
        // #567 remainder: the skip is recorded against the memory it duplicates, not only counted in the output.
        writeAudit(db, 'import_skip_duplicate', knownFor(scope, projectKey).get(normalized), {
          scope, project_key: projectKey, row
        });
        duplicates += 1;
        continue;
      }
      const nearDuplicate = dedupOn && findNearDuplicate(db, { content: memory.content, scope, projectKey }, cfg);
      const inserted = await insertMemory(db, {
        cwd,
        content: memory.content,
        type: memory.type,
        scope: memory.scope,
        projectKey,
        pinned: Number(memory.pinned) ? 1 : 0,
        tags: parseTags(memory.tags),
        source: 'external',
        embedSync: false
      });
      knownFor(inserted.scope, inserted.project_key).set(normalized, Number(inserted.id));
      imported += 1;
      if (nearDuplicate) nearDuplicates += 1;
    } catch {
      failed += 1;
    }
  }

  return {
    imported,
    // `skipped` keeps its old meaning for callers that read it: every row not imported.
    skipped: duplicates + failed,
    duplicates,
    near_duplicates: nearDuplicates,
    failed,
    pending_embeddings: runtimeEmbeddingEnabled(db) ? imported : 0
  };
}
