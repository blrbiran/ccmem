import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import path from 'node:path';
import { getDataRoot } from '../lib/paths.mjs';

// Spec docs/superpowers/specs/2026-12-20-daemon-applies-migrations-design.md rev3 §3.3: one file outside the store says
// that a daemon is migrating it (`running`) or that its migration failed for this code (`failed`). The daemon start
// writes it; the start, `admin daemon status`, `admin migrate` and `release use --restart` read it.
export const MIGRATION_MARKER = 'daemon-migration.json';
// A `running` record older than this is a crash whose pid may since have been reused (§3.3).
export const RUNNING_MAX_AGE_MS = 60 * 60 * 1000;

export function migrationMarkerPath(dataRoot = getDataRoot()) {
  return path.join(dataRoot, MIGRATION_MARKER);
}

export function readMigrationMarker(dataRoot = getDataRoot()) {
  try {
    const marker = JSON.parse(readFileSync(migrationMarkerPath(dataRoot), 'utf8'));
    return marker?.state === 'running' || marker?.state === 'failed' ? marker : null;
  } catch {
    return null;
  }
}

export function writeMigrationMarker(record, dataRoot = getDataRoot()) {
  const file = migrationMarkerPath(dataRoot);
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

export function clearMigrationMarker(dataRoot = getDataRoot()) {
  rmSync(migrationMarkerPath(dataRoot), { force: true });
}

function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** A `running` record of a process that is still migrating: this host, its pid exists, started under an hour ago. */
export function liveRunningMigration(marker, { now = Date.now(), host = osHostname() } = {}) {
  if (marker?.state !== 'running') return null;
  if (marker.hostname !== host || !Number.isInteger(marker.pid) || marker.pid <= 0) return null;
  if (!(now - marker.started_at < RUNNING_MAX_AGE_MS)) return null;
  return pidExists(marker.pid) ? marker : null;
}

/**
 * Spec §3.5: wait for a daemon start to show (`check` returns a value), with a budget for the start itself; while the
 * new daemon says it is migrating, the budget restarts from the last sighting, up to `capMs` in all. Shared by
 * `admin daemon start` / `restart` and `release use --restart`.
 */
export async function waitForStartAllowingMigration(check, timeoutMs, { intervalMs = 250, capMs = 10 * 60_000, dataRoot } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const cap = started + Math.max(timeoutMs, capMs);
  let lastMigratingAt = 0;
  for (;;) {
    const value = check();
    if (value) return value;
    const now = Date.now();
    if (now < cap && liveRunningMigration(readMigrationMarker(dataRoot))) lastMigratingAt = now;
    if (now >= Math.max(deadline, Math.min(cap, lastMigratingAt + timeoutMs))) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** The code identity a record is keyed by (§3.2 step 1): the startup code stamp, compared as a whole. */
export function sameCode(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** A `failed` record for this very migration and code, which the daemon start does not retry (§3.2 step 4). */
export function failedForThisCode(marker, { from, to, code }) {
  return marker?.state === 'failed' && marker.from === from && marker.to === to && sameCode(marker.code, code) ? marker : null;
}
