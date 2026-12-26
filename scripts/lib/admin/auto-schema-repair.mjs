import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { writeAudit } from '../audit.mjs';
import { getDataRoot } from '../paths.mjs';
import { buildMigrationSchemaReference, describeMigrationSchemas, repairableTables } from './feedback-schema.mjs';
import { applyLegacySchemaRepair, previewLegacySchemaRepair } from './repair-legacy-schema.mjs';

// Spec 2026-12-19-daemon-schema-repair-design.md (rev2, rev5): the daemon converges every shipped table to its
// definition at start when only its constraints differ, so a person never runs the repair for that case (#635, #661,
// #693). It runs after the daemon holds its lock (R2.1), behind an attempt marker outside the store (R2.2), without the
// rehearsal copy (R2.3), and never stops the daemon (R2.8).
export const REPAIR_MARKER = 'legacy-schema-repair.json';

function readMarker(file) {
  try {
    const marker = JSON.parse(readFileSync(file, 'utf8'));
    return typeof marker?.attempt === 'string' ? marker.attempt : null;
  } catch {
    return null;
  }
}

function writeMarker(file, attempt, now) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ attempt, at: now })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

/**
 * Returns what happened (for the daemon's stderr), or null when every table already matches -- the common case, which writes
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
    const tables = repairableTables(reference).filter((name) => verdicts[`${name}_schema`]?.status !== 'match');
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
    const preview = () => previewLegacySchemaRepair({ dbPath, tables: admitted, reference });
    if (admitted.length > 0) {
      try {
        report = preview();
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
      if (readMarker(marker) === refusalKey) return { status: 'skipped', reason: refused[0].reason, tables, ...refusedDetails };
      writeMarker(marker, refusalKey, now());
      return record({ status: 'refused', reason: refused[0].reason, tables, ...refusedDetails });
    }
    planId = report.planId;
    // Rev5 R5.6: by definitions, not by plan ID. A hook's row between two starts gives another plan for the same failure.
    if (readMarker(marker) === report.attempt) return { status: 'skipped', reason: 'attempted', tables: admitted, planId, ...refusedDetails };
    writeMarker(marker, report.attempt, now());
    const run = (confirm) => apply({ dbPath, tables: admitted, confirm, owner, rehearse: false, prune: true }).report;
    let result = run(planId);
    // A hook wrote one of these tables since the preview; nothing was done yet. A second loss of the race waits for the next start.
    if (result.reason === 'stale_plan') result = run(preview().planId);
    if (result.status === 'applied' || result.status === 'no_change') {
      // Rev4 R4.12: the refusals recorded in this row are not audited again at the next start.
      if (refusalKey) writeMarker(marker, refusalKey, now());
      else rmSync(marker, { force: true });
    } else if (result.reason === 'stale_plan') rmSync(marker, { force: true });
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
