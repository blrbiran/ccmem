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
    let report;
    try {
      report = previewLegacySchemaRepair({ dbPath, tables, reference });
    } catch (error) {
      if (!error.report) throw error;
      // A refusal from the preview leaves the store untouched; the marker keeps one audit row per distinct refusal.
      const key = `refused:${error.report.reason}:${tables.join(',')}`;
      if (readMarker(marker)?.planId === key) return { status: 'skipped', reason: error.report.reason, tables };
      writeMarker(marker, key, now());
      return record({ status: 'refused', reason: error.report.reason, tables });
    }
    planId = report.planId;
    if (readMarker(marker)?.planId === planId) return { status: 'skipped', reason: 'attempted', tables, planId };
    writeMarker(marker, planId, now());
    const { report: result } = apply({ dbPath, tables, confirm: planId, owner, rehearse: false, prune: true });
    if (result.status === 'applied' || result.status === 'no_change') rmSync(marker, { force: true });
    return record({
      status: result.status, tables, ...(result.reason ? { reason: result.reason } : {}), ...(result.error ? { error: result.error } : {}),
      ...(result.phase ? { phase: result.phase } : {}), backup: result.backup?.path ?? null,
      // Rev3 R3.4: which NULLs took the shipped default, per table and column.
      fills: (result.tables ?? []).flatMap(({ name, fills = [] }) => fills.map((fill) => ({ table: name, ...fill })))
    });
  } catch (error) {
    return record({ status: 'error', error: String(error?.message ?? error).slice(0, 300), ...(planId ? { planId } : {}) });
  } finally {
    try { reference?.close(); } catch { /* closing a reference cannot fail the start */ }
  }
}
