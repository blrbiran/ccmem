# Plan — derived trust (#570) and dated time-bound memories (#568)

Spec: `docs/superpowers/specs/2026-12-02-trust-and-expiry-design.md` (revision 1). Branch `docs/trust-expiry-spec`.
No schema migration. Production `~/.claude/ccmem` and the daemon are never touched; tests use the runner's temp root.

Success command for every task: the named test file(s) pass via
`sh scripts/run-tests.sh <files>`; the final gate is the full suite
(`env -u CCMEM_CONFIG_PATH CCMEM_INSTALL_NODE_PATH=/usr/local/bin/node NODE_OPTIONS=--no-warnings TMPDIR=/tmp npm test`).

## Task 1 — trust is derived; feedback records only (A1, A2, A7, A11)

- `scripts/lib/trust.mjs`: delete `adjustTrust`; add `deriveTrust({source, tags})` (tags: array or JSON string) and
  `rederiveTrust(db)` (one `BEGIN IMMEDIATE`; UPDATE `trust_score` only — no `updated_at`; one
  `writeAuditMany('trust_rederived', ids, {count, prev})` when count > 0; returns `{changed, projectKeys, global}`).
  `applyOutcomeToSubset` keeps only its `memory_feedback` UPDATE.
- `scripts/lib/feedback.mjs`: remove every `adjustTrust` call (`markOutcomeForIds` and the helpers that only feed it);
  outcome/evidence writes unchanged.
- `scripts/lib/cmd/save.mjs` `insertMemory`: drop the `trust` parameter; `trustScore = deriveTrust({source, tags:
  resolvedTags})` after the tier-3 tags are added (the caps come from the tags). Callers: `orca-correction.mjs` (drop
  `trust`, keep tag), `resurrect.mjs:312` (drop `trust`).
- `scripts/lib/priority.mjs`: delete `frequencyFactor`.
- `scripts/lib/admin/diagnose.mjs`: suggestion `trust.derived_drift` (live rows with drift, live rows below 0.3).
- Tests: `tests/unit/trust.test.mjs`, `tests/unit/priority.test.mjs`, `tests/integration/tier15-feedback.test.mjs` and any
  test asserting feedback moves trust — rewritten to assert rows unchanged and outcome recorded.

## Task 2 — delete the noise-driven readers (A6, A9, A10)

- `daily-maintenance.mjs` and `tier15.mjs`: delete the `trust_score < 0.1` archive; delete the tier-1.5 cluster block.
- `security-audit.mjs`: delete pools A and C; `llm-prompts/security-audit.mjs`: drop `helpful`/`unhelpful`; `cli.mjs`
  and `diagnose.mjs` pool displays show B only.
- `resurrect.mjs`: delete grey mode; keep paths stop writing `trust_score`. `cli.mjs`: bare `ccmem resurrect` → usage
  error (exit 64) listing modes; drop `--bottom`/`--tag` plumbing and grey output; help text. `commands/resurrect.md`.
- `stats.mjs` + `cli.mjs`: drop `grey_zone`.
- `config.mjs` + `config.default.json`: delete `security.tier1_5_security`, `security.audit.pool_a`,
  `security.audit.pool_c`, `security.quarantine.resurrect_trust`; add `expiry.time_bound_default_days: 30`. Add the
  deleted keys to `tests/integration/deleted-config-keys.test.mjs`.

## Task 3 — one-time repair (A3, A4, A5, A8)

- New `scripts/lib/repair-trust-expiry.mjs` `runTrustExpiryRepairOnce(db, {dbPath})`: marker `repair.trust_expiry_v1`
  in `config_kv`; `createMigrationBackup(dbPath, db)`; on throw audit `repair_trust_expiry_error` and return. Then one
  transaction: floor restore (allow-list + acknowledged-alert check, stored `trust_score < 0.1`), cluster release
  (quarantine or sunset-archived; re-scan; human resurrect excluded), `last_touched_at = created_at WHERE = 0`, marker;
  summary audit; rebuild every injection cache.
- `save.mjs`: `lastTouchedAt == null ? now : Number(lastTouchedAt)`.
- `daily-maintenance.mjs`: call order one-time repair → `rederiveTrust` → dating pass → expiry archive.

## Task 4 — dating pass and reversible expiry (B1–B7)

- `insertMemory`: `expiresInDays` param; time-bound + no `expiresAt` → `model` (clamp 1–365) or `default_ttl`
  (TTL > 0); pinned → `kept`. INSERT writes `expire_reason`.
- `summarize-pending.mjs` / `weekly-synthesis.mjs` (+ `weekly-synthesis-v2.mjs` schema & one prompt line): optional
  `expires_in_days`, forwarded only for time-bound.
- New `scripts/lib/expiry.mjs` `runDatingPass(db, cfg)`: kept / switch-off / backfill as spec §3.3, no `updated_at`,
  restore to `previous_decay_status` when the latest audit is `memory_expired` (audit `memory_expiry_reverted`).
- `daily-maintenance.mjs` expiry archive: one transaction, `COALESCE(expire_reason,'explicit')`,
  `previous_decay_status` in `memory_expired`.
- `diagnose.mjs`: undated predicate = backfill predicate, suppressed at TTL 0, count + first 20 ids.
- Tests: extend `tests/integration/memory-expiry.test.mjs` (+ a new `trust-expiry-repair.test.mjs` for Task 3).

## Task 5 — verification

1. Full suite, output to a file, read back whole.
2. Each §7 mutation in a `git clone --local` copy, seen red; worktree `git diff` and `git diff --cached` 0 bytes.
3. Rehearsal on a copy of production (`.backup`, delete the copy's `daemon_lock` row): run daily maintenance against the
   copy with `CCMEM_DATA_ROOT` pointed at the copy's directory and the LLM/embedding paths off; record before/after
   (trust buckets, restored, released, dated/archived, `last_touched_at` backfilled); delete the copy.
