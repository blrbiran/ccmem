import { LEGACY_SKIP_SQL, LEGACY_SKIP_SUFFIX, SKIP_PREFIX, isLegacySkip } from './task-runs.mjs';

// One read classification for daemon health, cron issues and the daily LLM rollup. It never changes task rows.
export const RECLAIMED_MARKER = 'daemon exited while this task was running';

export const TASK_OUTCOME = Object.freeze({
  RECLAIMED: 'reclaimed',
  CHUNK_RETRY: 'chunk_retry',
  OBSERVATION_GAP: 'observation_gap',
  DEFERRED: 'deferred',
  SKIP: 'skip',
  FAILURE: 'failure',
  SUCCESS: 'success',
  OTHER: 'other'
});

const FAILURE_OUTCOMES = new Set([
  TASK_OUTCOME.FAILURE,
  TASK_OUTCOME.CHUNK_RETRY,
  TASK_OUTCOME.OBSERVATION_GAP
]);

const RECLAIMED_MARKER_SQL = `'${RECLAIMED_MARKER.replaceAll("'", "''")}'`;
const sqlText = (text) => `'${text.replaceAll("'", "''")}'`;
const bytes = (text) => Buffer.byteLength(text);

function reasonOutcome(reason) {
  if (reason.startsWith('chunk_retry')) return TASK_OUTCOME.CHUNK_RETRY;
  if (reason.startsWith('chunk_failed')) return TASK_OUTCOME.OBSERVATION_GAP;
  if (reason.startsWith('deferred')) return TASK_OUTCOME.DEFERRED;
  return TASK_OUTCOME.SKIP;
}

export function isReclaimedRow(row) {
  return row?.reclaimed_ms != null || row?.error_excerpt === RECLAIMED_MARKER;
}

export function classifyTaskRow(row) {
  if (isReclaimedRow(row)) return TASK_OUTCOME.RECLAIMED;
  if (row?.status === 'failed') {
    if (!isLegacySkip(row?.error_excerpt)) return TASK_OUTCOME.FAILURE;
    const reason = row.error_excerpt.slice(SKIP_PREFIX.length, -LEGACY_SKIP_SUFFIX.length);
    return reasonOutcome(reason);
  }
  if (row?.status === 'skipped') {
    if (typeof row?.error_excerpt !== 'string' || !row.error_excerpt.startsWith(SKIP_PREFIX)) {
      return TASK_OUTCOME.SKIP;
    }
    return reasonOutcome(row.error_excerpt.slice(SKIP_PREFIX.length));
  }
  if (row?.status === 'success' || row?.status === 'completed') return TASK_OUTCOME.SUCCESS;
  return TASK_OUTCOME.OTHER;
}

export function isTaskFailureOutcome(outcome) {
  return FAILURE_OUTCOMES.has(outcome);
}

export function isTaskFailureRow(row) {
  return isTaskFailureOutcome(classifyTaskRow(row));
}

// BLOB slices keep prefix tests case-sensitive and include embedded NULs; the type/length guards keep NULL and empty out.
const blobStartsWith = (expression, value) => `(typeof(${expression}) = 'text'
  AND length(CAST(${expression} AS BLOB)) >= ${bytes(value)}
  AND substr(CAST(${expression} AS BLOB), 1, ${bytes(value)}) = CAST(${sqlText(value)} AS BLOB))`;

const nativeSkippedStartsWith = (text) => `(status = 'skipped' AND ${blobStartsWith('error_excerpt', `${SKIP_PREFIX}${text}`)})`;

// The legacy CHECK-compatibility form is `failed` with the exact skip prefix, a nonempty reason and the exact suffix.
const legacyReasonStartsWith = (prefix) => `(status = 'failed' AND ${LEGACY_SKIP_SQL}
  AND substr(CAST(error_excerpt AS BLOB), ${bytes(SKIP_PREFIX) + 1}, ${bytes(prefix)}) = CAST(${sqlText(prefix)} AS BLOB))`;

const CHUNK_RETRY_RAW_SQL = `(${nativeSkippedStartsWith('chunk_retry')} OR ${legacyReasonStartsWith('chunk_retry')})`;
const OBSERVATION_GAP_RAW_SQL = `(${nativeSkippedStartsWith('chunk_failed')} OR ${legacyReasonStartsWith('chunk_failed')})`;
const DEFERRED_RAW_SQL = `(${nativeSkippedStartsWith('deferred')} OR ${legacyReasonStartsWith('deferred')})`;

function buildTaskClassificationSql(hasReclaimedMs) {
  const reclaimed = hasReclaimedMs
    ? `(reclaimed_ms IS NOT NULL OR COALESCE(error_excerpt = ${RECLAIMED_MARKER_SQL}, 0))`
    : `COALESCE(error_excerpt = ${RECLAIMED_MARKER_SQL}, 0)`;
  const chunkRetry = `(NOT ${reclaimed} AND ${CHUNK_RETRY_RAW_SQL})`;
  const observationGap = `(NOT ${reclaimed} AND ${OBSERVATION_GAP_RAW_SQL})`;
  const deferred = `(NOT ${reclaimed} AND ${DEFERRED_RAW_SQL})`;
  const skip = `(NOT ${reclaimed}
  AND ((status = 'skipped' AND NOT ${CHUNK_RETRY_RAW_SQL} AND NOT ${OBSERVATION_GAP_RAW_SQL} AND NOT ${DEFERRED_RAW_SQL})
    OR (status = 'failed' AND ${LEGACY_SKIP_SQL}
      AND NOT ${CHUNK_RETRY_RAW_SQL} AND NOT ${OBSERVATION_GAP_RAW_SQL} AND NOT ${DEFERRED_RAW_SQL})))`;
  const failure = `(NOT ${reclaimed}
  AND ((status = 'failed' AND NOT ${LEGACY_SKIP_SQL}) OR ${CHUNK_RETRY_RAW_SQL} OR ${OBSERVATION_GAP_RAW_SQL}))`;
  return {
    hasReclaimedMs,
    RECLAIMED_SQL: reclaimed,
    CHUNK_RETRY_SQL: chunkRetry,
    OBSERVATION_GAP_SQL: observationGap,
    DEFERRED_SQL: deferred,
    SKIP_SQL: skip,
    TASK_FAILURE_SQL: failure
  };
}

const CURRENT_TASK_SQL = buildTaskClassificationSql(true);
const MARKER_ONLY_TASK_SQL = buildTaskClassificationSql(false);

export const RECLAIMED_SQL = CURRENT_TASK_SQL.RECLAIMED_SQL;
export const CHUNK_RETRY_SQL = CURRENT_TASK_SQL.CHUNK_RETRY_SQL;
export const OBSERVATION_GAP_SQL = CURRENT_TASK_SQL.OBSERVATION_GAP_SQL;
export const DEFERRED_SQL = CURRENT_TASK_SQL.DEFERRED_SQL;
export const SKIP_SQL = CURRENT_TASK_SQL.SKIP_SQL;
export const TASK_FAILURE_SQL = CURRENT_TASK_SQL.TASK_FAILURE_SQL;

// Read the column once per reader call; never cache across calls because a migration can add it.
export function taskClassificationSql(db) {
  const hasReclaimedMs = db.prepare('PRAGMA table_info(tasks)').all()
    .some((column) => column.name === 'reclaimed_ms');
  return hasReclaimedMs ? CURRENT_TASK_SQL : MARKER_ONLY_TASK_SQL;
}
