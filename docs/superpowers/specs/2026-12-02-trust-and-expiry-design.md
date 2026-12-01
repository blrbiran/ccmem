# Trust that only goes down (#570) and time-bound that never expires (#568) — design

Status: **draft for independent review; no code.** Author: Orca-dispatched subagent (Claude Opus 5.5), 2026-12-02, on
ccmem `main` at `72c051c` (schema 24). Every production number below was read with `sqlite3 -readonly
~/.claude/ccmem/global.db` on 2026-12-02; the store is live, so counts drift by a few rows between reads (the
controller's earlier figures — 896 unhelpful, 8,611 unknown, 1,466 deducted, 656 below 0.3, 1,150 time-bound — are the
same quantities read a few hours earlier; §1 gives the exact predicate behind each).

Human goal for both parts: overall optimal, minimal technical debt, and **no deliberate human step** — the store must
repair itself and stay repaired.

## 1. Problem, measured

### 1.1 Problem A — trust is an accumulator fed by a regex

Writers (`scripts/lib/trust.mjs:18-54`, called from `scripts/lib/feedback.mjs:81-85,142-144,1322`):

- `unhelpful` → `trust_score = MAX(0, trust_score - 0.10)`, `unhelpful_count + 1`. Fired by (a) `neg_keyword`: the
  *next user prompt* matches `/不对|重做|错了|wrong|redo|undo|revert/i` (`feedback.mjs:7`) — every id injected on the
  previous turn is penalised, relevant or not, and "revert"/"undo" are ordinary developer vocabulary; (b)
  `assistant_self_correction`: the assistant reply matches `/(actually|on second thought|…)/i` (`feedback.mjs:8`).
- `helpful_implicit` → `+0.025`, fired only when the reply contains the whole memory text verbatim or the literal
  `m<id>` (`feedback.mjs:70-79`), or by the L1 cosine path on an affirmative prompt (`feedback.mjs:1259-1323`).

```
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT outcome, COUNT(*) FROM memory_feedback GROUP BY outcome;"
  helpful_implicit 2 | unhelpful 900 | unknown 8626            (span 2026-06-09 .. 2026-12-01)
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT evidence, COUNT(*) FROM memory_feedback WHERE outcome LIKE 'unhelpful%' GROUP BY evidence;"
  neg_keyword 842 | assistant_self_correction 58
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT SUM(json_array_length(injected_ids)) FROM memory_feedback WHERE outcome='unhelpful';"
  5347   (≈5.9 memories penalised per regex hit)
```

Damage (`status='active'` = not superseded; "live" = additionally `decay_status IN ('active','probation')`):

| Quantity | Predicate | Count |
|---|---|---|
| deducted, not superseded | `status='active' AND unhelpful_count>0` | 1,469 |
| below 0.3, not superseded | `status='active' AND trust_score<0.3` | 657 |
| live and deducted | live `AND unhelpful_count>0` | 955 |
| live and below 0.3 (all deducted) | live `AND trust_score<0.3` | 161 |
| any row with `helpful_count>0` | `helpful_count>0` | 1 |
| **archived by the trust floor** | `decay_status='archived' AND status='active' AND unhelpful_count>0 AND expire_reason IS NULL AND trust_score<0.1` | **468** (372 `rule`, 78 `fact`, 12 `episode`, 6 `consolidated`) |
| **quarantined by the tier-1.5 low-trust cluster heuristic** | audit `security_quarantine_in` reason `tier1_5_heuristic_cluster` | **27**, all still `quarantine`, all `unhelpful_count>0` |

The two bold rows are the real harm: the noise signal does not just reorder — it **removes** memories.
`daily-maintenance.mjs:70-74` and `tier15.mjs:91-95` archive any row with `trust_score < 0.1` (no audit row), and
`tier15.mjs:126-190` quarantines any same-day cluster of ≥5 `auto_inferred` rows below `trust_max` 0.2 as a
suspected injection attack.

Penalty tracks exposure, not wrongness:

```
sqlite3 -readonly ~/.claude/ccmem/global.db "WITH inj AS (SELECT CAST(j.value AS INTEGER) id, COUNT(*) n FROM memory_feedback f, json_each(f.injected_ids) j GROUP BY 1)
  SELECT CASE WHEN COALESCE(inj.n,0)=0 THEN '0' WHEN inj.n<5 THEN '1-4' WHEN inj.n<20 THEN '5-19' WHEN inj.n<100 THEN '20-99' ELSE '100+' END b,
         COUNT(*), ROUND(AVG(m.unhelpful_count),2), ROUND(AVG(m.trust_score),3), SUM(m.trust_score<0.3)
  FROM memories m LEFT JOIN inj ON inj.id=m.id WHERE m.status='active' AND m.source='auto_inferred' GROUP BY b;"
```

| times injected | rows | avg unhelpful | avg trust | below 0.3 |
|---|---|---|---|---|
| 0 | 13,847 | 0.00 | 0.500 | 0 |
| 1–4 | 2,707 | 0.16 | 0.484 | 5 |
| 5–19 | 897 | 1.03 | 0.400 | 118 |
| 20–99 | 586 | 4.74 | 0.131 | 431 |
| 100+ | 70 | 7.44 | 0.086 | 58 |

**What trust is apart from feedback.** Outside the feedback writers, nothing moves `trust_score` after insert except
`resurrect keep` (sets 0.3 / `resurrect_trust` 0.4; zero uses in production — no `*_resurrect` audit row exists). Every
row never touched by feedback carries exactly its insert-time value, which is a pure function of `source` and two tags:

```
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT SUM(ABS(trust_score - (CASE source WHEN 'user_explicit' THEN 0.9 WHEN 'cron_consolidated' THEN 0.85
  WHEN 'cerebrum_import' THEN 0.8 WHEN 'tool_output' THEN 0.7 WHEN 'auto_inferred' THEN 0.5 ELSE 0.3 END)) < 0.001), COUNT(*)
  FROM memories WHERE unhelpful_count=0 AND helpful_count=0;"
  18883 | 18897
```

The 14 remaining rows are 13 × `quarantine_at_write` (capped to 0.3, `save.mjs:96-101`) and 1 × `dangerous_command`
(capped to 0.6, `save.mjs:88-94`). So `base(source, tags)` reproduces 18,897 / 18,897 untouched rows. For touched rows,
`trust + 0.10 × unhelpful_count` equals the source base for 1,262 of 1,529 (helpful-free) rows; the other 267 are exactly
the rows clamped at 0. The per-row counters agree with the evidence table to 0.2 % (`SUM(unhelpful_count)` = 5,359 vs
5,347 ids in `unhelpful` feedback rows).

**Every reader of trust / the counters** (grep of `trust_score|helpful_count|unhelpful_count` under `scripts/`):

| Reader | Use | Effect today |
|---|---|---|
| `retrieval.mjs:290,387,394` | 3rd/4th tie-break after pinned / fused / token hits | ordering only |
| `priority.mjs:24-40` via `injection-cache.mjs:5-11` (stable segment) | `× max(trust,0.2)` and `× frequencyFactor(helpful, unhelpful, trust)` (down to 0.1 when `unhelpful` grows) | ranking of the stable section |
| `daily-maintenance.mjs:70-74`, `tier15.mjs:91-95` | `trust_score < 0.1` → archived, no audit | **destructive** (468 rows) |
| `tier15.mjs:126-190` | cluster of ≥5 same-day auto rows `trust < trust_max` → quarantine | **destructive** (27 rows) |
| `daily-maintenance.mjs:52,139` | `helpful_count = 0` guard on decay | always true (1 row ≠ 0) |
| `revalidation.mjs:62-106` | pattern hit + `trust < 0.6` → quarantine, else flag | unaffected (auto base 0.5 < 0.6 either way) |
| `security-audit.mjs:42-111` | pool A `trust BETWEEN 0.2 AND 0.5`, pool C `unhelpful_count >= 3` | candidate selection for an LLM audit |
| `cross-project-patterns.mjs:22,37` | `trust_score >= min_trust` 0.5 | deducted auto rows (0.4) silently drop out |
| `cmd/resurrect.mjs:454-500` (`--grey`) | `0.1 <= trust < 0.2` | human review queue |
| prompts (`weekly-synthesis-v2`, `monthly-meta-synthesis`, `contradiction-*`, `security-audit`) | trust shown to the LLM | informational |
| `cli.mjs`, `stats.mjs`, `list`, `export` | display | informational |

### 1.2 Problem B — `time-bound` is a label with no date

`expires_at` exists since migration 023 (`e6f9989`), but only `ccmem save --expires` writes it
(`cmd/save.mjs:28-30,95-98,189-203`). The extraction schema emits `temporal_type` with no date
(`summarize-pending.mjs:41`, `weekly-synthesis-v2.mjs:28,63`), and the summarize prompt gives no guidance on it.

```
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT status, decay_status, temporal_type, (expires_at IS NULL), COUNT(*) FROM memories GROUP BY 1,2,3,4;"
  time-bound, not superseded: 977 live + 129 archived + 44 candidate_expire + 2 quarantine = 1,152; every one has expires_at NULL
sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT COUNT(*) FROM memories WHERE expires_at IS NOT NULL;"
  0
```

Live time-bound rows: 977, all `auto_inferred` (565 fact, 321 episode, 91 rule). Age from `created_at`:

| < 7 d | 7–14 d | 14–30 d | 30–60 d | 60–90 d | ≥ 90 d |
|---|---|---|---|---|---|
| 39 | 76 | 85 | 226 | 144 | 407 |

(`SELECT CASE … END, COUNT(*) FROM (SELECT (strftime('%s','now')*1000 - created_at)/86400000.0 age FROM memories WHERE
temporal_type='time-bound' AND expires_at IS NULL AND status='active' AND decay_status IN ('active','probation')) GROUP BY 1;`)

**What time-bound memories are** (random sample of 30, read-only, paraphrased): roughly two thirds are dated status
snapshots — "roadmap as of <date>: X is fixed, next task is Y", "design brainstorm in progress", "open decision awaiting
the user as of <date>", "migration progress: images imported, VM not started", "known gaps not yet built". These are
actively misleading once the state moves on. Around 3–5 of 30 are durable and mislabelled (a measured git behaviour, a
working rule about handovers, a design principle). So the label is mostly right, and expiring most of these is correct;
the mislabel rate is the cost to bound (§3.5).

`admin diagnose` (`admin/diagnose.mjs:835-848`) prints all ids on one line and suggests `save --expires`, which cannot
date an existing row.

### 1.3 Two adjacent defects found while measuring (out of scope, reported)

- **`last_touched_at` is 0 on 16,901 of 17,369 live rows.** `cmd/save.mjs:113` (since `1f0ec69c`, 2026-06-12):
  `Number.isFinite(Number(lastTouchedAt)) ? Number(lastTouchedAt) : now` — `Number(null)` is `0`, which is finite, so
  every caller that omits `lastTouchedAt` stores epoch 0. Consequence: `priority.mjs` recency is `0.5^(~20,000/60) ≈ 0`
  for every non-`permanent` row, so trust has no effect on the stable-section rank of those rows today. **Part B must
  therefore date from `created_at`, never `last_touched_at`.** Needs its own issue.
- **`half_life_days` is NULL on every live row**, so the half-life decay (`daily-maintenance.mjs:47-55`) never fires and
  `temporary` (1,058 live rows) never decays either. If someone sets `half_life_days` before the `last_touched_at` bug is
  fixed, every such row is old enough to expire at once. Needs its own issue.

## 2. Design A — trust is derived, feedback is recorded only

### 2.1 The rule

`trust_score` is a **derived value**: `base(row)`, recomputed, never accumulated.

```
base(row) = min( sourceInitial(row.source, row.tags),       // getSourceInitialTrust; tag 'orca-correction' → 0.8
                 0.3 if tags ∋ 'quarantine_at_write',
                 0.6 if tags ∋ 'dangerous_command' )
```

One function `deriveTrust(row)` in `trust.mjs`, used by `insertMemory` (instead of the inline caps) and by the repair.
`insertMemory`'s `trust` parameter is removed: its two callers move to `base` — orca-correction's 0.8 is expressed by its
`orca-correction` tag, and the resurrect contradiction merge (`resurrect.mjs:312`, today `max(a,b)`) inserts a
`cron_consolidated` row at 0.85 like every other consolidation. Production has no row from either path whose trust
differs from `base` (§1.1: 18,897 / 18,897), so the change rewrites nothing that exists. Keeping the parameter would let a
caller store a value the repair then silently overwrites — a contract nobody can see.

Explicit / high-precision events — `forget`, supersede/correct, contradiction resolution, synthesis merge, quarantine,
expiry — already express themselves through `status` / `decay_status` / `superseded_by`, not through trust; that stays.
So "derived from explicit events" reduces, in this code base, to "trust = base". No new event→trust mapping is
introduced; that would be a second accumulator (§3.1).

### 2.2 Writers

- `adjustTrust` and the trust/counter half of `applyOutcomeToSubset` are deleted. Every feedback path keeps writing its
  outcome and evidence to `memory_feedback` exactly as now (`noteFeedback`, `outcome_locked`, `_partial`). That table is
  the evidence for the recall report (#570 follow-up); it is never pruned (no `DELETE FROM memory_feedback` exists).
- `helpful_count` / `unhelpful_count` are **frozen**: no writer increments them any more; their values stay as history.
- `resurrect keep` (grey / quarantine / alert) stops writing `trust_score`; it keeps its status change and audit row.
  A person saying "keep" means "un-archive / un-quarantine", which is a status; under derived trust the row is already at
  `base`.

### 2.3 Readers

| Reader | Change |
|---|---|
| retrieval tie-breaks, prompts, display | none |
| `priority.mjs` | drop `frequencyFactor` (it reads the frozen noise counters); priority = `base × recency × max(trust, 0.2)` |
| trust-floor archive (`daily-maintenance.mjs:70-74`, `tier15.mjs:91-95`) | **deleted** — `base` ≥ 0.3, so it is unreachable, and it was the main destructive path |
| tier-1.5 low-trust cluster quarantine (`tier15.mjs:126-190`) | **deleted**, with its config block `security.tier1_5_security` retired per `2026-08-19-dead-key-disposition.md` — `base` ≥ 0.3 > `trust_max` 0.2, so it is unreachable; the pattern scanners (tier 1/2/3, revalidation, LLM security audit) remain |
| security-audit pool C (`unhelpful_count >= 3`), `resurrect --grey` (`0.1–0.2`) | left in place, **flagged for cleanup** (Rule 7): non-destructive selections that now return empty. Removing a CLI mode and a diagnose/CLI field is a separate, user-visible change |
| `helpful_count = 0` decay guards | none (frozen; one row differs) |

### 2.4 Repair (daily maintenance, idempotent)

A new step `repairDerivedTrust(db)` at the top of `runDailyMaintenance`, in one `BEGIN IMMEDIATE` transaction:

1. **Trust.** For every row with `ABS(trust_score - deriveTrust(row)) > 1e-9`: set `trust_score = deriveTrust(row)`.
   Rows touched are recorded by one `writeAuditMany(db, 'trust_rederived', ids, {count, prev: {id: trust}})` per run
   (only when count > 0; the `prev` map makes the step exactly reversible). Second run: zero rows differ → no write, no
   audit. Expected first run: ~1,530 rows (every row with `unhelpful_count>0`, plus the one `helpful_count>0` row).
2. **Floor-archived rows come back.** A row is restored to `decay_status='active'` iff all hold:
   `decay_status='archived' AND status='active' AND expire_reason IS NULL AND unhelpful_count > 0` **and** its legacy
   trust (`MAX(0, base - 0.10 × unhelpful_count + 0.025 × helpful_count)`, the value the old writer would have left, which
   equals the stored pre-repair value for every measured row) is `< 0.1` **and** no audit row targets it with
   `forget`, `orca_correction_superseded`, `security_quarantine_sunset`, `revalidation_resurrect`,
   `security_quarantine_resurrect`, or `memory_expired`. Each restore writes `trust_floor_archive_reverted` with
   `{previous_decay_status:'archived'}`. Step 2 must evaluate the legacy predicate from the counters, not from the stored
   trust, so it is order-independent with step 1 and idempotent (a restored row is no longer `archived`). Expected: 468.
3. **Low-trust-cluster quarantines are released.** For rows `decay_status='quarantine'` whose latest
   `security_quarantine_in` audit has reason `tier1_5_heuristic_cluster`: re-run the same scans revalidation runs
   (`tier1Scan`, `secretScan` for global, `evaluateTier2`); a clean row goes to `active`, `quarantined_at = NULL`, audit
   `security_quarantine_released {reason:'premise_removed'}`; a row with a hit stays quarantined and gets
   `revalidation_quarantine_in`-style audit with the pattern, so it is now quarantined for a real reason. Expected: ≤ 27.
4. Rebuild the injection cache for every touched scope (global and each `project_key`).

All three predicates are code (Rule 5); no LLM.

### 2.5 Schema

**None.** `base` is a function of `source` and `tags`; counters stay; evidence lives in `memory_feedback` and
`audit_log`. The dead `trust_summary` column is not repurposed.

### 2.6 What shows it is working

`admin diagnose` gains one line, `trust.derived_drift`: the count of live rows with `trust_score != deriveTrust(row)`
and the count of live rows with `trust_score < 0.3`. Both must be 0 after the first maintenance run and stay 0; a non-zero
value means a new writer appeared (a regression), not a tuning question. Secondary, one-off: the exposure table in §1.1
flattens (every bucket's average trust equals its source base), and live row count rises by the restored rows.
Whether memories are *useful* is not measured by trust any more; that is the recall report (#570 follow-up) reading
`memory_feedback`, and the frozen-corpus retrieval evaluation (`2026-11-30-retrieval-evaluation-design.md`), which must be
re-run once on a copy after rollout because the stable section changes membership.

## 3. Design B — every time-bound row gets a date, and the date is a reversible status change

### 3.1 Rule

A row with `temporal_type = 'time-bound'` always has an `expires_at`. Its basis is recorded in `expire_reason` **when the
date is set**:

| `expire_reason` | Who sets the date | Value |
|---|---|---|
| `explicit` | `ccmem save --expires` (unchanged) | the given date |
| `model` | extraction emitted `expires_in_days` | `created_at + clamp(expires_in_days, 1, 365) d` |
| `default_ttl` | neither | `created_at + expiry.time_bound_default_days` (default **30**) |
| `kept` | maintenance, when a person pinned the row (§3.4) | `expires_at` NULL |

This changes the meaning of `expire_reason` from the 2026-11-30 spec's M8 ("archive-time marker only") to "basis of the
date". The archive step changes from `SET expire_reason = 'explicit'` to `SET expire_reason = COALESCE(expire_reason,
'explicit')`. No production row has `expire_reason` set (count 0), so nothing written under the old meaning is
reinterpreted.

### 3.2 Write path

- `insertMemory`: when `temporalType === 'time-bound'` and `expiresAt` is null, set `expiresAt = now + ttl` and
  `expire_reason = 'default_ttl'`; when the caller passes `expiresInDays`, clamp and set `'model'`. `permanent` + date
  stays refused (unchanged); `temporary` / NULL get no date.
- Extraction schemas (`summarize-pending.mjs:41`, `weekly-synthesis-v2.mjs:28`) gain an optional integer
  `expires_in_days`, and the prompt one line: "for time-bound content, `expires_in_days` = how long the stated state is
  likely to stay true". The value is only forwarded when `temporal_type === 'time-bound'` (so a model that pairs it with
  `permanent` cannot make the insert throw).
- Config: `expiry.time_bound_default_days` (default 30; `0` disables, §3.5) and `expiry.model_max_days` (365).

### 3.3 Backfill (daily maintenance, idempotent)

Before the existing expiry step (`daily-maintenance.mjs:57-68`):

```sql
UPDATE memories SET expires_at = created_at + :ttl_ms, expire_reason = 'default_ttl', updated_at = :now
WHERE temporal_type = 'time-bound' AND expires_at IS NULL AND expire_reason IS NULL AND pinned = 0
```

The existing step then archives every dated row whose date has passed, with its `memory_expired` audit — same mechanism
as `e6f9989`: a status change, never a delete; the read paths (`injectable.mjs:19`, the retrieval statements at
`retrieval.mjs:91,210,231,254,276,616`) already exclude a passed date even before the archive step runs. A second run
matches nothing. The backfill also covers rows in `archived` / `candidate_expire` / `quarantine` (the predicate has no
`decay_status` term) so a later restore cannot bring back an undated time-bound row; the archive step skips rows already
archived.

### 3.4 Keeping one row

`ccmem pin <id>` is the existing "this matters" verb. Maintenance: rows with `pinned = 1 AND expire_reason IN
('default_ttl','model')` get `expires_at = NULL, expire_reason = 'kept'`; if their only archive cause was expiry (latest
archiving audit is `memory_expired`, no later `forget`), `decay_status` goes back to `active`, audit
`memory_expiry_reverted`. `kept` is excluded from the backfill predicate, so the row stays kept after unpinning.
Explicit dates (`expire_reason='explicit'`) are never touched — a person set them.

### 3.5 First run: hundreds of rows at once — is that right?

With 30 days, the first maintenance after rollout archives every live time-bound row older than 30 days: 777 of 977
(226 + 144 + 407), plus it dates the 200 younger ones. 60 days would archive 551; 90 days, 407.

Yes, with 30. The sample shows these are mostly dated status snapshots, already stale and returned by retrieval as if
current; the stale ones are the problem the issue names. The cost is the mislabelled durable ones (estimate 10–17 % of
the sample, i.e. on the order of 80–130 rows, among them some of the 91 time-bound `rule` rows). That cost is bounded:
expiry archives, every archive has a `memory_expired` audit row, and §3.4 / §3.6 bring rows back without data loss.
Staggering (e.g. `max(created_at + ttl, rollout + k days)`) was considered and rejected (§4) — it delays the same
outcome without adding information.

### 3.6 Diagnose

`temporal.time_bound_without_expiry` prints `<count>` and the first 20 ids (`…and N more`). Its suggestion becomes:
"daily maintenance dates these; a non-zero count after a maintenance run means maintenance is not running — check `ccmem
admin daemon status`". After rollout the count is 0 and stays 0, which makes the line a canary. A second line
`temporal.expired_by_basis` reports archived-by-expiry counts per `expire_reason` over the tuning window.

### 3.7 Schema

**None.** `expires_at` and `expire_reason` exist (migration 023).

## 4. Alternatives rejected

| Alternative | Why not |
|---|---|
| Keep the accumulator, fix the positive matcher (fuzzy/LLM match) so helpful balances unhelpful | Two noisy signals do not cancel into a true one; the unhelpful side is the larger error (842 of 900 are a keyword list on the *next* prompt). Still destroys memories via the floor while it is being tuned. |
| Keep the accumulator, raise thresholds / shrink the step | Same feedback loop (most-injected → most penalised), slower. Not self-repairing. |
| Derive trust from events, with forget/contradiction/merge mapped to trust deltas | Those events already act on status; mapping them into trust as well is a second channel for the same fact and a new accumulator. |
| One-off SQL repair (`trust + 0.1 × unhelpful_count`, zero the counters) | Needs a human to run it (violates the goal), is not idempotent without destroying the counters, and leaves 267 floor-clamped rows unrepairable. Derivation handles both. |
| Store a per-row `base_trust` (schema 25) | Unnecessary: base is a function of `source` + `tags` for 18,897 / 18,897 measured rows. A schema change right after 24 costs a migration, a rehearsal and a rollback for zero information. Re-open only if a future writer needs a base that is not such a function. |
| Repurpose the dead `trust_summary` column for the base | Hidden meaning in a misnamed column — debt. |
| Restore floor-archived rows only when a person asks (`resurrect`) | Violates "no human step"; 468 rows, 372 of them rules. |
| B: keep the 2026-11-30 decision (explicit dates only; legacy rows stay inert) | That spec rejected defaults because a wrong date would "silently delete". Since `e6f9989`, expiry is an archive with an audit row, and this design adds automatic reversal (§3.4, §6). With the human's goal (no manual step), inert labels on 977 rows are the worse outcome. **This supersedes that spec's alternatives 1 and 2 and its Risk 3** (Rule 7: the newer measured evidence wins; that spec's text stays unedited). |
| B: let the model emit an absolute date | Hallucinated or mis-anchored dates (transcript time vs now). A clamped relative day count from `created_at` cannot land in the past or decades out. |
| B: LLM review of every legacy row (reuse weekly stale-check) | ~977 judgments of cost and non-reproducible output for what a deterministic rule decides acceptably; stale-check remains as a complementary, weekly path. |
| B: stagger the first-run expiry | Same end state later; the rows are already stale today. |
| B: date from `last_touched_at` | It is 0 on 97 % of live rows (§1.3). |
| B: also date `temporary` | 1,058 live rows, different label, no issue asks; decide after B has run (open question 3). |

## 5. Rollout (no human step)

1. Code merges; the daemon picks it up through its existing self-restart on code change
   (`2026-11-30-daemon-code-freshness-design.md`; `daemon_self_restart` audit rows exist in production).
2. The next `daily_maintenance` lease runs `repairDerivedTrust` (§2.4), then the time-bound backfill and expiry (§3.3).
   Both steps are idempotent; later runs are no-ops unless a regression or a new undated row appears.
3. Every hook path stops writing trust the moment the new code is loaded (hooks run fresh per invocation).
4. Order inside maintenance: trust repair → backfill → expiry archive → (existing steps). Restoring a floor-archived row
   that is also time-bound and past its date is then immediately re-archived as `memory_expired` — the correct outcome
   with the correct reason.

No migration, no backup step beyond the existing ones: nothing is deleted, the counters and `memory_feedback` are kept,
and every changed row has an audit row carrying its previous value. (Iron rule 1 governs commands a developer runs; the
daemon already rewrites `decay_status` daily without a backup.)

## 6. Reversibility

- **Trust:** `trust_rederived` audit rows carry `prev` per id; restoring them is one loop. The legacy value is also
  recomputable from the frozen counters. Floor restores and quarantine releases each have their own audit row naming the
  previous `decay_status`.
- **Expiry, one row:** `ccmem pin <id>` (§3.4).
- **Expiry, all defaults:** set `expiry.time_bound_default_days` to `0`. Maintenance then un-dates every
  `expire_reason='default_ttl'` row (`expires_at = NULL, expire_reason = NULL`) and returns to `active` each one whose
  latest archiving audit is `memory_expired` with no later `forget`; audit `memory_expiry_reverted`. `model` and
  `explicit` dates are untouched. This is the same function as §3.4 with a wider predicate.
- **Code:** `git revert` restores the accumulator; nothing in the data prevents it.

## 7. Acceptance criteria

Each criterion is a test in the isolated runner (`npm test` with the named file; the runner gives every test a temp
HOME/data root). Each names the mutation that must turn it red; the mutation is applied in a `git clone --local` copy and
the red is observed, not assumed.

| # | Criterion | Mutation that must turn it red |
|---|---|---|
| A1 | Driving each feedback path (neg keyword, self-correction, verbatim reference, L1 cosine affirmative) leaves every column of the injected `memories` rows byte-identical and records the outcome in `memory_feedback` (`tests/unit/trust.test.mjs`, `tests/integration/tier15-feedback.test.mjs` updated) | restore the `adjustTrust(db, id, outcome)` call in `markOutcomeForIds` |
| A2 | Repair: fixtures `{auto, trust 0.2, unhelpful 3}` → 0.5; `{auto, trust 0, unhelpful 9}` → 0.5; `{auto, tags quarantine_at_write, trust 0.3}` → 0.3 unchanged; `{external, tag orca-correction, 0.8}` unchanged. Second run writes zero rows and zero audit rows | (a) drop the `quarantine_at_write` cap from `deriveTrust`; (b) make the repair additive (`trust + 0.1 × unhelpful_count`) — the second run then changes rows |
| A3 | Floor restore: archived `{unhelpful 6, trust 0}` with no audit → `active` + `trust_floor_archive_reverted`; the same row with a `forget` audit stays archived; an archived row with `unhelpful 1` (legacy trust 0.4) stays archived | remove the `forget` exclusion; remove the legacy-trust `< 0.1` term |
| A4 | Cluster release: a `tier1_5_heuristic_cluster` row with clean content → `active`; one whose content hits a tier-1 pattern stays `quarantine` with an audit naming the pattern | skip the re-scan |
| A5 | Stable rank ignores the counters: two rows identical except `unhelpful_count` 10 vs 0 get equal `computePriority` (`tests/unit/priority.test.mjs`) | reinstate `frequencyFactor` |
| A6 | No trust-floor or low-trust-cluster path remains: `node --test` asserting that a row with `trust_score 0.05` (hand-set) survives `runDailyMaintenance` and `maybeRunTier15` with `decay_status` unchanged | re-add the `trust_score < 0.1` UPDATE in either file |
| A7 | `diagnose` reports `trust.derived_drift` = 0 after repair, and 1 after a test hand-sets one row's trust | compute drift against stored trust instead of `deriveTrust` |
| B1 | `insertMemory({temporalType:'time-bound'})` stores `expires_at = created_at + 30 d`, `expire_reason='default_ttl'`; `temporary`/`permanent`/NULL store NULL | delete the default branch |
| B2 | `expires_in_days` 0 → 1 d, 10,000 → 365 d, `'model'`; with `temporal_type='permanent'` it is ignored and the insert succeeds | remove the clamp; forward the value regardless of type (insert then throws) |
| B3 | Backfill: undated time-bound rows aged 10 d and 40 d → both dated, the 40-d one archived with `memory_expired` in the same run; a pinned one untouched; second run writes nothing (`tests/integration/memory-expiry.test.mjs`) | drop `expires_at IS NULL` from the backfill predicate (second run rewrites); drop `pinned = 0` |
| B4 | Archive keeps the basis: an expired `default_ttl` row is archived with `expire_reason` still `default_ttl` | restore `SET expire_reason = 'explicit'` |
| B5 | Reversal: with `time_bound_default_days: 0`, a `default_ttl`-archived row returns to `active` undated; an `explicit`-archived row and a `forget`-after-expiry row stay archived. Pinning one `default_ttl`-archived row restores it with `expire_reason='kept'` and the next backfill leaves it undated | drop `expire_reason='default_ttl'` from the reversal predicate; omit `kept` from the backfill exclusion |
| B6 | Diagnose with 25 undated time-bound fixtures prints `25`, exactly 20 ids, and `…and 5 more`, and no `save --expires` advice | revert to `rows.join(', ')` |
| B7 | A backfilled row whose date has passed is absent from `retrieveMemories` and from `injection_cache.member_ids` before the archive step runs (reuses the #568 predicate tests) | remove the expiry term from `injectable.mjs` |

Production check after rollout (read-only, recorded with the commit it was observed on):
`sqlite3 -readonly ~/.claude/ccmem/global.db "SELECT SUM(trust_score<0.3) FROM memories WHERE status='active' AND decay_status IN ('active','probation'); SELECT COUNT(*) FROM memories WHERE temporal_type='time-bound' AND expires_at IS NULL AND expire_reason IS NULL AND pinned=0;"` → `0` and `0`.

## 8. Open questions

1. **Delete or keep the now-unreachable non-destructive selectors** (security-audit pool C, `resurrect --grey`)? This
   design leaves them and flags them; removing them changes CLI/diagnose output.
2. **Default TTL 30 vs 60 days.** 30 archives 777 on day one, 60 archives 551. 30 matches the content sample; a reviewer
   who weights mislabelled durable rows more should pick 60 — it is one config value, reversible either way.
3. **`temporary` (1,058 live rows, never decays).** Same treatment with its own TTL, or a prompt that stops distinguishing
   `temporary` from `time-bound`? Decide after measuring how B's expiries are received (`temporal.expired_by_basis`,
   pin-restores).
4. **Time-bound `rule` rows (91 live).** A rule is usually durable; should `rule` get a longer default, or should the
   prompt be told rules are not time-bound? Not special-cased here (simplicity); the measured pin-restore rate decides.
5. **Restoring floor-archived rows that a stale-check also archived.** The weekly stale-check path
   (`weekly-synthesis.mjs:520-543` → `candidate_expire` → archived after 30 d) writes no audit, so a row archived by both
   cannot be told apart and will be restored. Accepted: the stale-check can flag it again; adding an audit to that path
   is a one-line follow-up.
6. **The two adjacent defects in §1.3** need their own issues; the `last_touched_at = 0` bug in particular makes the
   stable-section recency factor ≈ 0 for every non-permanent row.
