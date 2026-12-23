import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CliError } from '../cli-intent.mjs';
import { DB_BUSY_TIMEOUT_MS, getDbPath, getSchemaVersion, latestMigrationVersion, MIGRATION_REMEDY, MigrationRequiredError, openDb } from '../db.mjs';

/** A read-only connection to a store that exists, or null. Never creates, migrates or changes the journal mode. */
export function openExistingReader() {
  const dbPath = getDbPath();
  if (!existsSync(dbPath)) return null;
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

function openIn(mode) {
  if (mode === 'existing-read') {
    const db = openExistingReader();
    const version = db ? getSchemaVersion(db) : 0;
    const target = latestMigrationVersion();
    if (version > 0 && version < target) db.pendingMigration = { version, target };
    return db;
  }
  try {
    return openDb({
      // Spec 2026-12-20 §3.7: stop, start and restart work on a store the code is ahead of -- the remedy for a pending
      // migration is a daemon (re)start, which then migrates. They only read and write the daemon_lock row.
      forDaemonStop: mode === 'daemon-control',
      // #593: diagnosis must work on a store the code is ahead of, so a read opens it read-only there; the migration
      // gate stays for every write.
      readOnly: mode === 'read'
    });
  } catch (error) {
    if (error instanceof MigrationRequiredError) throw new CliError(error.message);
    throw error;
  }
}

/** Opens the store in `mode` on the first `open()` and only then, so a command that refuses early creates nothing. */
export function lazyStore(mode) {
  let db;
  return {
    open() {
      if (db === undefined) {
        db = openIn(mode);
        // #593: an answer from an older schema must never look like a complete one.
        if (db?.pendingMigration !== undefined) {
          const { version, target } = db.pendingMigration;
          process.stderr.write(`ccmem: schema ${version}, code expects ${target} — read-only view; ${MIGRATION_REMEDY}\n`);
        }
      }
      return db;
    },
    close: () => db?.close()
  };
}
