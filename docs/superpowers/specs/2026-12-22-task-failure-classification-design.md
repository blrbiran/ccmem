# Task failure classification and recovery visibility

2026-12-22 · feedback tranche · base `9b83c6d` · #767.

## Intent

Operators need to distinguish provider/task failures from daemon interruption and cursor-chunk recovery. A newer restart-reclaimed row must not hide an earlier real failure or masquerade as a provider failure. Preserve source task history and make retry/gap state visible under its own name.

## Approaches

1. Exclude one error string in `admin diagnose`. Fast but leaves cron and daily rollups inconsistent and fails for the valid marker-with-null-time form.
2. Rewrite task history during startup. This damages evidence and still does not distinguish interruption from provider failure.
3. **Recommended:** read existing task fields through one shared classifier and use it in daemon health, cron issue and metrics aggregation readers. Preserve source history and avoid a new schema. Chunk retry is a pending retry, terminal chunk failure is an observation gap, and restart reclamation is an interruption, not a fresh provider failure.

## Classification and readers

Map task rows as: reclaimed when the historical daemon-exit marker or reclaim timestamp exists (the marker alone is sufficient); chunk-retry for the recognized `skipped` chunk_retry prefix; observation-gap for the terminal chunk_failed prefix; legacy-skip only for the existing exact CHECK suffix; ordinary failed rows remain failures.

`daemon diagnose` failed_24h and last_error include demonstrated real task/chunk failures and exclude reclaimed rows; retain visible interruption and gap counts, and do not let a newer reclamation replace last_error. The cron failure issue excludes reclaimed rows from failed_24h but gives reclamation its own issue, and does not silently lose a last failure due to preexisting SQL selection. Daily rollups count failures and dead-letter eligibility by the same classification; attempts remain attempts, and unknown usage is not zero. Never rewrite historical rollups or task rows.

## Boundaries

No task schema change, deletion, requeue, lease transition, hook change or model call. Keep bounded query windows and preserve the existing legacy skip predicate. Do not add an unbounded table scan.

## Acceptance evidence

In isolated stores, assert reclaimed-only, real failure followed by a newer reclaimed row, reclaimed then real failure, chunk retry, chunk gap, legacy skip, and normal success/failure. Compare daemon, cron, and rollup outputs to one explicit classification. Check last_error selects the latest actual error. Prove a removed consumer rule/query filter fails its own test. No provider or real-store claim.

## Independent review disposition (2026-12-23)

The read classification must preserve the old CHECK-compatibility form on failed rows: first match the existing exact `skipped: … (this tasks.status CHECK cannot store 'skipped')` suffix with the nonempty reason, then classify the reason's `chunk_retry`, `chunk_failed` and `deferred` prefix. New `skipped` rows and legacy `failed` surrogate rows for the same reason must yield the same class. Check reclaimed markers independently before assigning a failure class. Cron's latest-task kind='failed' projection must not turn a reclaim into an error; it should name a reclaim issue, preserve recent real failures and handle reclaimed_ms=0 as a marker. Test both marker-only and zero fields, plus real-failure priority over newer reclamation.