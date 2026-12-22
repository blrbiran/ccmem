export const MODES = Object.freeze(['active', 'shadow', 'off']);

export function assertMode(mode) {
  if (!MODES.includes(mode)) {
    throw new RangeError(`mode requires active, shadow, or off; got ${JSON.stringify(mode)}`);
  }
}

export function getMode(db) {
  const row = db?.prepare("SELECT value FROM config_kv WHERE key = 'mode'").get();
  return row?.value ?? 'active';
}

export function setMode(db, mode) {
  assertMode(mode);
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
      VALUES ('mode', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(mode, Date.now());
}
