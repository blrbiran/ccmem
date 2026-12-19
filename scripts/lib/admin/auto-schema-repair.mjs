import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { writeAudit } from '../audit.mjs';
import { getDataRoot } from '../paths.mjs';
import { buildMigrationSchemaReference, describeMigrationSchemas } from './feedback-schema.mjs';
import { applyLegacySchemaRepair, previewLegacySchemaRepair } from './repair-legacy-schema.mjs';

// Spec 2026-12-19-daemon-schema-repair-design.md (rev2): the daemon converges `memory_feedback` and `tasks` to the shipped
// definition at start when only their constraints differ, so a person never runs the repair for that case (#635, #661,
// #693). It runs after the daemon holds its lock (R2.1), behind an attempt marker outside the store (R2.2), without the
// rehearsal copy (R2.3), and never stops the daemon (R2.8).
const TARGETS = ['memory_feedback', 'tasks'];
export const REPAIR_MARKER = 'legacy-schema-repair.json';

function readMarker(file) {
  try {
    const marker = JSON.parse(readFileSync(file, 'utf8'));
    return typeof marker?.planId === 'string' ? marker : null;
  } catch {
    return null;
  }
}

function writeMarker(file, planId, now) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ planId, at: now })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

/**
 * Returns what happened (for the daemon's stderr), or null when both tables already match -- the common case, which writes
 * nothing. `owner` is the credential acquireDaemonLock returned.
 */
export function autoRepairLegacySchema(db, { dbPath, owner, dataRoot = getDataRoot(), now = Date.now, apply = applyLegacySchemaRepair } = {}) {
  const marker = path.join(dataRoot, REPAIR_MARKER);
  let reference;
  let planId = null;
  const started = now();
  const record = (details) => {
    try { writeAudit(db, 'legacy_schema_repair', null, { ...details, lock_ms: now() - started }); } catch { /* an unwritable store keeps the marker */ }
    return details;
  };
  try {
    reference = buildMigrationSchemaReference();
    const verdicts = describeMigrationSchemas(db, reference);
    const tables = TARGETS.filter((name) => verdicts[`${name}_schema`]?.status !== 'match');
    if (tables.length === 0) return null;
    // Rev4 R4.4: each table is previewed alone, so one table's refusal never stops the other's repair (I8).
    const admitted = [];
    const refused = [];
    for (const name of tables) {
      try {
        previewLegacySchemaRepair({ dbPath, tables: [name], reference });
        admitted.push(name);
      } catch (error) {
        if (!error.report) throw error;
        refused.push({ table: name, reason: error.report.reason });
      }
    }
    let report = null;
    if (admitted.length > 0) {
      try {
        report = previewLegacySchemaRepair({ dbPath, tables: admitted, reference });
      } catch (error) {
        // Tables that pass alone can still refuse together (a shipped index name held by the other table, rev4 R4.9).
        if (!error.report) throw error;
        refused.push(...admitted.map((table) => ({ table, reason: error.report.reason })));
      }
    }
    // A refusal leaves the store untouched; the marker keeps one audit row per distinct set of refusals.
    const refusalKey = refused.length ? `refused:${refused.map(({ table, reason }) => `${table}:${reason}`).join('|')}` : null;
    const refusedDetails = refused.length ? { refused } : {};
    if (report === null) {
      if (readMarker(marker)?.planId === refusalKey) return { status: 'skipped', reason: refused[0].reason, tables, ...refusedDetails };
      writeMarker(marker, refusalKey, now());
      return record({ status: 'refused', reason: refused[0].reason, tables, ...refusedDetails });
    }
    planId = report.planId;
    if (readMarker(marker)?.planId === planId) return { status: 'skipped', reason: 'attempted', tables: admitted, planId, ...refusedDetails };
    writeMarker(marker, planId, now());
    const { report: result } = apply({ dbPath, tables: admitted, confirm: planId, owner, rehearse: false, prune: true });
    if (result.status === 'applied' || result.status === 'no_change') {
      // Rev4 R4.12: the refusals recorded in this row are not audited again at the next start.
      if (refusalKey) writeMarker(marker, refusalKey, now());
      else rmSync(marker, { force: true });
    }
    return record({
      status: result.status, tables: admitted, ...(result.reason ? { reason: result.reason } : {}), ...(result.error ? { error: result.error } : {}),
      ...(result.phase ? { phase: result.phase } : {}), backup: result.backup?.path ?? null,
      // Rev3 R3.4: which NULLs took the shipped default, per table and column.
      fills: (result.tables ?? []).flatMap(({ name, fills = [] }) => fills.map((fill) => ({ table: name, ...fill }))),
      ...refusedDetails
    });
  } catch (error) {
    return record({ status: 'error', error: String(error?.message ?? error).slice(0, 300), ...(planId ? { planId } : {}) });
  } finally {
    try { reference?.close(); } catch { /* closing a reference cannot fail the start */ }
  }
}
