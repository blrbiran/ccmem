// What happened to a settled task (tasks.outcome, migration 027). The process that settles the task stores the word, once;
// health, cron issues and the daily rollup read it and never the wording of error_excerpt. NULL: not settled, or superseded.
export const TASK_OUTCOME = Object.freeze({
  SUCCESS: 'success',
  SKIP: 'skip',
  DEFERRED: 'deferred',
  CHUNK_RETRY: 'chunk_retry',
  // The backend gave no answer and a retry is queued: nothing was lost and nothing was tried. Counted, never a failure.
  BACKEND_RETRY: 'backend_retry',
  OBSERVATION_GAP: 'observation_gap',
  RECLAIMED: 'reclaimed',
  FAILURE: 'failure'
});

/** The runs whose input was tried and did not work. */
export const FAILURE_OUTCOMES = Object.freeze([TASK_OUTCOME.FAILURE, TASK_OUTCOME.CHUNK_RETRY, TASK_OUTCOME.OBSERVATION_GAP]);

export const TASK_FAILURE_SQL = `outcome IN (${FAILURE_OUTCOMES.map((outcome) => `'${outcome}'`).join(', ')})`;
