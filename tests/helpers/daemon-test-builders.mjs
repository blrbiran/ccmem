// Orca #644 R9-7: setup the daemon/cron integration tests used to copy into every test. Arrange only:
// nothing here asserts. It imports nothing from scripts/, so a test file still sets CCMEM_DATA_ROOT
// and CCMEM_CONFIG_PATH before the code under test loads.

// Sets each variable; a null/undefined value deletes it.
export function setClaudeBridgeEnv(vars) {
  for (const [key, value] of Object.entries(vars)) {
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

// Points the real claude -p bridge at a node script standing in for `claude`.
export function useClaudeBridgeScript(scriptPath) {
  setClaudeBridgeEnv({
    CCMEM_ENABLE_REAL_CLAUDE_P: '1',
    CCMEM_CLAUDE_P_COMMAND: process.execPath,
    CCMEM_CLAUDE_P_ARGS_JSON: JSON.stringify([scriptPath])
  });
}

export function resetClaudeBridgeEnv() {
  setClaudeBridgeEnv({
    CCMEM_ENABLE_REAL_CLAUDE_P: null,
    CCMEM_CLAUDE_P_COMMAND: null,
    CCMEM_CLAUDE_P_ARGS_JSON: null
  });
}

// Captures the named variables now; the returned function puts each back (deleting the unset ones).
export function snapshotEnv(keys) {
  const saved = keys.map((key) => [key, process.env[key]]);
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

// A Date whose no-argument constructor and now() read `at` (a Date or a date string); everything else is
// OriginalDate's.
export function fixedDateClass(at, OriginalDate = globalThis.Date) {
  const atMs = new OriginalDate(at).getTime();
  return class FixedDate extends OriginalDate {
    constructor(...args) {
      super(...(args.length ? args : [at]));
    }

    static now() {
      return atMs;
    }

    static parse(value) {
      return OriginalDate.parse(value);
    }

    static UTC(...args) {
      return OriginalDate.UTC(...args);
    }
  };
}

// Freezes the global clock at `at`; call the returned function to restore it.
export function installFixedDate(at) {
  const OriginalDate = globalThis.Date;
  globalThis.Date = fixedDateClass(at, OriginalDate);
  return () => {
    globalThis.Date = OriginalDate;
  };
}

export function insertQueuedTask(db, type, payload, scheduledFor, enqueuedAt) {
  return db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
     VALUES (?, ?, ?, ?, 'queued')`
  ).run(type, payload, scheduledFor, enqueuedAt);
}

export function insertSessionContext(db, sessionId, projectKey, toolCalls, messageCount, durationMs, lastSeq, updatedAt) {
  return db.prepare(
    `INSERT INTO session_context (
      session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(sessionId, projectKey, toolCalls, messageCount, durationMs, lastSeq, updatedAt);
}

// The newest queued task of a type: the retry a failed run just scheduled.
export function latestQueuedTask(db, type) {
  return db.prepare(
    `SELECT *
     FROM tasks
     WHERE type = ?
       AND status = 'queued'
     ORDER BY id DESC
     LIMIT 1`
  ).get(type);
}
