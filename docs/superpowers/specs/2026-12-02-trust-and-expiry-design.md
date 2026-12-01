# Trust that only goes down (#570) and time-bound that never expires (#568) — design

Status: **revised after review round 1 (see the last section); implemented on branch `docs/trust-expiry-spec`.** Author: Orca-dispatched subagent (Claude Opus 5.5), 2026-12-02, on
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
`resurrect keep` (sets 0.3 / `resurrect_trust` 0.4; no production row carries either value outside the tag caps — see the reconstruction below — so it has not changed any row). Every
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

### 1.3 Two adjacent defects found while measuring

- **`last_touched_at` is 0 on 16,901 of 17,369 live rows** (19,037 rows of any state on the 2026-12-02 copy).
  `cmd/save.mjs:113` (since `1f0ec69c`, 2026-06-12): `Number.isFinite(Number(lastTouchedAt)) ? Number(lastTouchedAt) :
  now` — `Number(null)` is `0`, which is finite, so every caller that omits `lastTouchedAt` stores epoch 0. All those
  rows share the same recency factor (≈1e-103), so the stable-section rank among them is decided by
  `type × frequencyFactor × trust` — trust **does** rank them, and a new row with a real timestamp outranks all of them.
  Readers that `ORDER BY last_touched_at` (dedup candidates, weekly-synthesis batches, the LIKE fallback, `list`) see
  ties. **Fixed in this change** (controller decision 4, §2.7). Part B dates from `created_at`, never `last_touched_at`.
- **`half_life_days` is NULL on every live row**, so half-life decay (`daily-maintenance.mjs:47-55`) never fires and
  `temporary` (1,058 live rows) never decays. Out of scope (controller decision 3).

## 2. Design A — trust is derived, feedback is recorded only

### 2.1 The rule

`trust_score` is a **derived value**, recomputed, never accumulated:

```
deriveTrust({source, tags}) = min( tags ∋ 'orca-correction' ? 0.8 : getSourceInitialTrust(source),
                                   tags ∋ 'quarantine_at_write' ? 0.3 : 1,
                                   tags ∋ 'dangerous_command'   ? 0.6 : 1 )
```

`getSourceInitialTrust` reads `trust.sourceInitial` from config (`trust.mjs:12-16`), and falls back to 0.5 for an
unknown source (the §1.1 SQL used 0.3 for `external`, which is the table value, not the unknown-source fallback). The
measured "18,897 / 18,897 rows equal `base`" holds for the **default** config; a person who overrides
`trust.sourceInitial` gets trust recomputed to their values on the next maintenance run, which is the intended meaning of
that key.

One function in `trust.mjs`, used by `insertMemory` (which loses its `trust` parameter: orca-correction's 0.8 is now its
tag; the contradiction merge `resurrect.mjs:312` inserts a `cron_consolidated` row at 0.85 like every consolidation) and
by the daily re-derivation (§2.4). Explicit events (forget, supersede/replace, contradiction resolution, synthesis merge,
quarantine, expiry) keep acting through `status` / `decay_status`; no event→trust mapping is added.

### 2.2 Writers

- `adjustTrust` is deleted. `applyOutcomeToSubset` keeps only its `memory_feedback` write (`outcome = <x>_partial`,
  `outcome_locked = 1`). Every feedback path still records outcome and evidence in `memory_feedback` (never pruned).
- `helpful_count` / `unhelpful_count` are **frozen** — no writer increments them; values stay as history.
- `resurrect` keep paths (quarantine keep, cross-scope `keep_project`) stop writing `trust_score`; they keep their status
  change and audit row. `security.quarantine.resurrect_trust` becomes dead and is deleted.

### 2.3 Readers

| Reader | Change |
|---|---|
| retrieval tie-breaks, LLM prompts that show `trust`, display | none |
| `priority.mjs` | `frequencyFactor` deleted; priority = `type base × recency × max(trust, 0.2)` |
| trust-floor archive (`daily-maintenance.mjs:70-74`, `tier15.mjs:91-95`) | **deleted** (unreachable: `base` ≥ 0.3; it was the main destructive path) |
| tier-1.5 low-trust cluster quarantine (`tier15.mjs:126-190`) | **deleted**; config block `security.tier1_5_security` deleted |
| security-audit pool A (`trust 0.2–0.5` joined to `unhelpful` feedback by `LIKE '%'||id||'%'`, which also matches `12` inside `123`) and pool C (`unhelpful_count >= 3`) | **deleted** with keys `security.audit.pool_a` / `pool_c`; pool B (same-day source cluster) stays. The LLM prompt no longer shows `helpful` / `unhelpful` (the LLM can quarantine, and the counters are frozen regex noise). `diagnose` and `admin` stop printing pool A/C yields |
| `resurrect --grey` (0.1–0.2) | **deleted**. Bare `ccmem resurrect` (which ran grey mode, `cli.mjs:393`) becomes a usage error listing the remaining modes; `commands/resurrect.md` follows. `stats` drops `grey_zone` (`stats.mjs:125`, `cli.mjs:1760`) |
| `helpful_count = 0` decay guards | none (frozen; one row differs) |

### 2.4 Daily re-derivation (invariant, every run)

In one `BEGIN IMMEDIATE`: for every row with `ABS(trust_score - deriveTrust(row)) > 1e-9`, set `trust_score =
deriveTrust(row)` **without touching `updated_at`** (it drives `candidate_expire → archived` after 30 d; the audit row
records when). One `writeAuditMany(db, 'trust_rederived', ids, {count, prev})` per run with changes, `prev` mapping id →
old value. A second run changes nothing and writes nothing.

### 2.5 One-time repair (runs once, gated)

Runs at the start of daily maintenance only while `config_kv` lacks `repair.trust_expiry_v1`:

1. `createMigrationBackup(getDbPath(), db)` (`db.mjs:143`) — a verified `global.db.bak.<epoch>` under the existing
   naming and pruning. If it throws, the repair is skipped, `repair_trust_expiry_error` is audited, and the next daily run
   retries. No DDL.
2. In one `BEGIN IMMEDIATE`, **before** the re-derivation (it reads the stored, pre-repair trust; `0.5 − 0.1 × 4` is stored
   as `0.10000000000000003`, so the test is the stored `trust_score < 0.1`, not a recomputed formula):
   - **Floor-archived rows come back**: `status='active' AND decay_status='archived' AND expire_reason IS NULL AND
     unhelpful_count > 0 AND trust_score < 0.1`, **and** every audit row targeting it has an action in the allow-list
     {`summarize_pending_applied`, `summarize_skip_duplicate`, `synthesis_dedup_merged`, `contradiction_detected`,
     `cross_project_detected`, `security_alert_emitted`, `revalidation_flagged`}, **and** no acknowledged
     `contradiction_alerts` / `cross_scope_alerts` row names it. (An allow-list, because several human and rule archive
     paths write no audit row or write one this design does not know: contradiction `keep_a`/`keep_b`, cross-scope
     `forget_both`, stale-check, fast-expire, orca-correction supersede.) Set `decay_status='active'`; audit
     `trust_floor_archive_reverted {previous_decay_status:'archived'}`. Measured on the 2026-12-02 copy: the audits on
     the 468 candidates are only `contradiction_detected` (12), `summarize_skip_duplicate` (53),
     `synthesis_dedup_merged` (59); no acknowledged alert names any of them.
   - **Low-trust-cluster quarantines are released**: rows whose latest `security_quarantine_in` has reason
     `tier1_5_heuristic_cluster`, with no `security_quarantine_resurrect` after it, currently either `quarantine`, or
     `archived` with a later `security_quarantine_sunset` as their latest archiving audit (the sunset fires at 30 d, so
     rows quarantined 2026-11-20 reach it mid-December). Each is re-scanned with `tier1Scan`, `secretScan` (global
     scope) and `evaluateTier2` (`force_demote` = hit) as revalidation does. Clean → `decay_status='active'`,
     `quarantined_at=NULL`, audit `security_quarantine_released {reason:'premise_removed', previous_decay_status}`. Hit →
     left unchanged; the pattern is listed in the summary audit.
   - **`last_touched_at` backfill**: `UPDATE memories SET last_touched_at = created_at WHERE last_touched_at = 0`
     (exactly 0).
   - Write the marker, commit, audit `repair_trust_expiry_applied {backup, restored, released, kept_quarantined,
     touched_backfilled}`.
3. Rebuild every injection cache (global and each project key with a cache row or a memory).

Running once is what makes these steps safe: as a daily rule over frozen counters they would un-archive rows that a
later stale-check, fast-expire or human verdict archived without an audit row.

### 2.6 Schema

**None.** `base` is a function of `source`, `tags` and config; counters stay; evidence lives in `memory_feedback` and
`audit_log`; the marker lives in `config_kv`.

### 2.7 `last_touched_at` at insert

`insertMemory` stores `now` when `lastTouchedAt` is null/undefined, the given value otherwise. With the frozen counters,
no "touched on use" writer remains (`trust.mjs:37,50` were the only ones), so recency is age since insert. Retrieval
evaluation baselines (`scripts/analysis/retrieval-eval.mjs:167` inserts without `lastTouchedAt`) shift once.

### 2.8 What shows it is working

`admin diagnose` gains `trust.derived_drift`: count of live rows whose `trust_score` differs from `deriveTrust`, and count
of live rows below 0.3. Both 0 after the first run and stay 0; non-zero means a new writer (regression). Usefulness of
memories is the recall report's job (#570 follow-up, reading `memory_feedback`), plus a re-run of the frozen-corpus
retrieval evaluation on a copy.

## 3. Design B — every time-bound row gets a date; expiry is a reversible status change

### 3.1 Rule and basis

A row with `temporal_type = 'time-bound'` has an `expires_at`, unless it is pinned. `expire_reason` records the basis
**when the date is set**:

| `expire_reason` | Set by | `expires_at` |
|---|---|---|
| `NULL` (explicit) | `ccmem save --expires` (unchanged: it writes no reason) | the given date |
| `model` | extraction emitted `expires_in_days` | `created_at + clamp(expires_in_days, 1, 365)` days |
| `default_ttl` | neither | `created_at + expiry.time_bound_default_days` (default 30) |
| `kept` | maintenance, for a pinned time-bound row | NULL |

The existing archive step changes `SET expire_reason = 'explicit'` to `SET expire_reason = COALESCE(expire_reason,
'explicit')` — the 2026-11-30 spec's M8 ("archive-time marker only") is superseded; no production row has a reason (0).
The `memory_expired` audit gains `previous_decay_status`, and the whole archive step is one transaction.

### 3.2 Write path

- `insertMemory({temporalType:'time-bound'})` with no `expiresAt`: `expiresInDays` given → clamp, `model`; else
  `default_ttl` when the TTL > 0. Pinned inserts get `kept`. Other temporal types get no date; `permanent` + date stays
  refused.
- Schemas `summarize-pending.mjs:41` and `weekly-synthesis-v2.mjs:28` gain optional integer `expires_in_days`; the
  weekly prompt's temporal line says what it means. Callers forward it only when `temporal_type === 'time-bound'`.
- Config: `expiry.time_bound_default_days` (30). 365 is a constant, not a key.

### 3.3 Daily dating pass (invariant)

One transaction, no `updated_at` writes:

1. `kept`: `temporal_type='time-bound' AND pinned=1 AND (expire_reason IS NULL AND expires_at IS NULL OR expire_reason IN
   ('default_ttl','model'))` → `expires_at=NULL, expire_reason='kept'`; if the row's latest audit is `memory_expired`,
   `decay_status` returns to that audit's `previous_decay_status` (audit `memory_expiry_reverted`).
2. When TTL = 0 (switch-off): every `default_ttl` row → `expires_at=NULL, expire_reason=NULL`, with the same restore rule.
   When TTL > 0: backfill `temporal_type='time-bound' AND expires_at IS NULL AND expire_reason IS NULL AND pinned=0` →
   `expires_at = created_at + TTL, expire_reason='default_ttl'`.

The existing archive step then archives passed dates. The read paths already exclude a passed date
(`injectable.mjs:19`, `retrieval.mjs`, the stable reader `context-file.mjs:226-233`). The backfill has no status term:
39 superseded time-bound rows get dated too, and `ccmem revert` (`revert.mjs:83`) of such a row brings it back
archived — correct, it is past its date.

### 3.4 Keeping one row

`ccmem pin <id>` → next maintenance marks it `kept` and restores it if expiry archived it. Unpin later: `kept` is outside
the backfill predicate, so it stays undated. Pinning also forces the row to the top of the stable section; production has
0 pinned rows today. Explicit (`--expires`) dates are never touched by pin.

### 3.5 First run

With 30 days, the first run archives every live time-bound row older than 30 days: 777 of 977 (551 at 60 d, 407 at 90 d),
and dates the rest. The sample shows mostly stale status snapshots; mislabelled durable rows (estimated 10–17 %) come back
by pin or switch-off without loss (controller decision 2: 30 days).

### 3.6 Diagnose

`temporal.time_bound_without_expiry` uses the backfill predicate exactly, is suppressed when TTL = 0, and prints
`<count>` plus the first 20 ids (`… and N more`). Its advice: maintenance dates these; non-zero after a run means
maintenance is not running (`ccmem admin daemon status`).

## 4. Alternatives rejected

| Alternative | Why not |
|---|---|
| Keep the accumulator, fix the positive matcher | Two noisy signals do not cancel into a true one; 842 of 900 penalties come from a keyword list on the next prompt. |
| Keep the accumulator, shrink the step | Same feedback loop (most injected → most penalised), slower; not self-repairing. |
| Map forget / contradiction / merge into trust deltas | They already act on status; a second channel is a new accumulator. |
| One-off manual SQL repair | Needs a human; leaves the 267 floor-clamped rows unrepairable. |
| Restore / release as a daily rule | Un-archives rows a later unaudited path archived (review #1). |
| Store `base_trust` (schema 25) / repurpose `trust_summary` | Base is a function of `source` + `tags`; a migration buys nothing; a misnamed column is debt. |
| Keep pool A without the feedback join | Selects every auto row (all 0.5); meaningless. |
| B: explicit dates only (2026-11-30 decision) | Leaves 977 inert labels; expiry is now a reversible archive. Supersedes that spec's alternatives 1–2 and Risk 3 (its text stays). |
| B: model emits an absolute date | Mis-anchored dates; a clamped day count from `created_at` cannot land decades out. |
| B: LLM review of each legacy row | ~977 non-reproducible judgments for what a rule decides; stale-check stays as a weekly complement. |
| B: stagger the first run / date from `last_touched_at` | Same end state later / column was 0. |

## 5. Rollout (no human step)

The daemon self-restarts on code change. The next `daily_maintenance` runs, in order: one-time repair (§2.5, once) →
trust re-derivation (§2.4) → dating pass (§3.3) → expiry archive → existing steps. Hooks stop writing trust at once.
Nothing is deleted; every changed row has an audit row with its previous value; the one-time step is preceded by a
verified backup.

## 6. Reversibility

- Trust: `trust_rederived.prev`; counters frozen, so the legacy value is recomputable. Restores/releases each carry
  `previous_decay_status`. The one-time backup restores everything before the repair.
- Expiry, one row: pin. All defaults: `expiry.time_bound_default_days: 0`. Restores go back to the recorded
  `previous_decay_status` (a quarantined row that expired returns to quarantine).
- Code: `git revert`.

## 7. Acceptance criteria

Tests run in the isolated runner. Each mutation is applied in a `git clone --local` copy and seen red.

| # | Criterion | Mutation that must turn it red |
|---|---|---|
| A1 | Each feedback path (neg keyword, self-correction, verbatim reference, L1 cosine) leaves the injected `memories` rows byte-identical and records the outcome | (a) re-add a `trust_score - 0.10` UPDATE in the unhelpful path; (b) re-add a trust UPDATE in `applyOutcomeToSubset` |
| A2 | Re-derivation: `{auto, 0.2}` → 0.5, `{auto, 0}` → 0.5, `quarantine_at_write` row stays 0.3, `orca-correction` row stays 0.8, `updated_at` unchanged; second run writes no row and no audit | drop the `quarantine_at_write` cap; set `updated_at` in the UPDATE; make it additive |
| A3 | One-time restore: archived `{unhelpful 6, trust 0}` with only harmless audits → active; one with a `forget` audit stays; one named by an acknowledged contradiction stays; one with `unhelpful 4`, stored `0.10000000000000003` stays | remove the allow-list check; remove the acknowledged-alert check; compare a recomputed formula instead of stored trust |
| A4 | The repair runs once: a row archived after the marker exists (same shape as A3's restorable row) stays archived on the next run, and the next run writes no repair audit | drop the marker check |
| A5 | Cluster release: clean quarantined row → active; one with a tier-1 hit stays quarantined; a sunset-archived cluster row → active; a cluster row with a later `security_quarantine_resurrect` untouched | skip the re-scan; drop the sunset branch |
| A6 | Floor and cluster rules are gone: with config `trust.sourceInitial.auto_inferred: 0.05`, a row at 0.05 survives `runDailyMaintenance` and `maybeRunTier15` un-archived and un-quarantined | re-add the `trust_score < 0.1` archive UPDATE |
| A7 | `computePriority` is equal for two rows that differ only in `unhelpful_count` | reinstate `frequencyFactor` |
| A8 | `last_touched_at`: insert without it stores ~now; one-time repair sets 0 → `created_at` and leaves non-zero rows alone | revert `save.mjs:113`; drop the backfill |
| A9 | Security audit candidates are pool B only; the prompt has no `helpful`/`unhelpful` | restore the counters in the prompt |
| A10 | Bare `ccmem resurrect` exits non-zero with the mode list; `stats` has no `grey_zone`; deleted keys load and are reported unknown (`deleted-config-keys.test.mjs`) | restore the bare-resurrect grey branch |
| A11 | `diagnose` drift = 0 after re-derivation, 1 after a hand-set trust | compute drift against stored trust |
| B1 | Insert time-bound → `created_at + 30 d`, `default_ttl`; other types NULL | delete the default branch |
| B2 | `expires_in_days` 0 → 1 d, 10,000 → 365 d, `model`; with `permanent` it is ignored and the insert succeeds | remove the clamp; forward regardless of type |
| B3 | Dating pass: undated 10-d and 40-d rows dated, 40-d archived same run; an explicit-dated row (NULL reason) untouched; pinned undated row → `kept`; second run writes nothing | drop `expire_reason IS NULL` from the backfill (explicit row re-dated); drop `pinned = 0` |
| B4 | Expired `default_ttl` row keeps its reason; `memory_expired` records `previous_decay_status` | restore `SET expire_reason = 'explicit'` |
| B5 | Pin restores a `default_ttl`-archived row as `kept`; after unpin the next run leaves it undated; TTL 0 restores a `default_ttl` row and leaves an explicit one archived; a quarantined row that expired returns to `quarantine` | omit `kept` from the backfill exclusion; restore to `active` regardless |
| B6 | Diagnose with 25 fixtures prints 25, exactly 20 ids, `and 5 more`; with TTL 0 it prints nothing | revert to `rows.join(', ')` |
| B7 | A dated row whose date passed is absent from `retrieveMemories` and `selectStableRows` before the archive step | remove the expiry term from `injectable.mjs` |

## 8. Open questions — resolved by the controller (2026-12-02)

1. Empty selectors: deleted (§2.3). 2. TTL 30 d, model clamp 1–365 hard-coded. 3. `temporary` / `half_life_days`: out of
scope. 4. `last_touched_at`: fixed here with backfill and cache rebuild (§2.5, §2.7).

## Revision 1 — review round 1 (2026-12-02)

Independent review findings and resolution (body above updated in place; the spec was not yet on `main`).

| # | Finding | Resolution |
|---|---|---|
| 1 | Restore/release as daily rules would un-archive later legitimate archives | Run once behind `config_kv` marker `repair.trust_expiry_v1` (§2.5); only re-derivation and dating are daily |
| 2 | Float boundary in legacy-trust formula | Stored `trust_score < 0.1`, evaluated before re-derivation (§2.5 step 2); A3 fixture |
| 3 | Exclusion list incomplete / excluded human keeps | Allow-list of audit actions + acknowledged-alert check; measured on a copy (§2.5) |
| 4 | Release not idempotent; missed sunset rows | Once only; sunset-archived cluster rows included; human resurrect excluded (§2.5) |
| 5 | Backup before bulk rewrite | `createMigrationBackup()` first; failure skips and retries (§2.5) |
| 6 | Expiry reversal lost prior state | `memory_expired.previous_decay_status`; restore when the latest audit is `memory_expired` (§3.1, §3.3) |
| 7 | Derived writes touched `updated_at` | Re-derivation and dating never write `updated_at` (§2.4, §3.3) |
| 8 | Diagnose predicate ≠ backfill; pinned rows | Same predicate; suppressed at TTL 0; pinned → `kept` (§3.3, §3.6) |
| 9 | Pool A feedback join, counters in prompt, LIKE substring bug | Pools A and C deleted; counters out of the prompt (§2.3) |
| 10 | Selector deletion scope | Bare resurrect usage error, stats grey_zone, pool displays, dead keys incl. `resurrect_trust` (§2.3, A10) |
| 11 | `last_touched_at` needs backfill + cache rebuild; §1.3 claim wrong | One-time backfill + rebuild (§2.5, §2.7); §1.3 corrected |
| 12 | Criteria that could not fail / missing | §7 rewritten: A4, A5, A8–A10, B3 explicit fixture, B5 unpin, B7 `selectStableRows` |
| 13 | Config dependence; unknown-source fallback | Stated in §2.1 |
| 14 | `model_max_days` key; TTL 0 semantics | Constant 365; TTL 0 specified as switch-off (§3.3) |
| 15 | Transaction; superseded rows | Archive step in one transaction; superseded rows stated (§3.3) |
| 16 | Evidence wording; pin flow | "No resurrect use" rests on the trust reconstruction (§1.1); 0 pinned rows; pin → unpin flow (§3.4) |

## Implementation record (2026-12-02, Orca-dispatched session, Claude Opus 5.5)

Commits `91b39e6`, `7ac43c7`, `1663af6`, `1ecacbe` on `docs/trust-expiry-spec` (based on `main` `dbd7744`). No DDL.

**Full suite** at `1ecacbe`: `env -u CCMEM_CONFIG_PATH CCMEM_INSTALL_NODE_PATH=/usr/local/bin/node
NODE_OPTIONS=--no-warnings TMPDIR=/tmp npm test` → `tests 1298 / pass 1298 / fail 0 / cancelled 0 / skipped 0 / todo 0`,
exit 0.

**Mutations** (each in a `git clone --local` copy of `1ecacbe`; worktree `git diff` and `git diff --cached` 0 bytes before
and after): all 27 rows of §7 went red. 26 failed at the named assertion; A5a (re-scan skipped) is caught by
`trust-expiry-repair.test.mjs:134` (`kept_quarantined` empty), not `:128` — the hit row ends up quarantined anyway
because revalidation later in the same maintenance run re-quarantines it, so `:128` alone could not catch it.

**Deviations from the body:** floor restore and cluster release write `updated_at` (they are real status changes; the
no-`updated_at` rule applies to re-derivation and the dating pass). A sunset-archived cluster row is released only when
the sunset is its latest audit. `pinned = 0` in the backfill is redundant (the `kept` step runs first in the same
transaction), so its §7 mutation cannot be red. The B2 "forward regardless of type" guard is enforced in `insertMemory`;
the callers' own guard is untested. `resurrect` `--bottom`/`--tag` are gone; other modes use `--limit`.

**Rehearsal on a copy of production** (`sqlite3 -readonly ~/.claude/ccmem/global.db ".backup <scratch>/copy/global.db"`,
copy's `daemon_lock` row deleted; ran `runTrustExpiryRepairOnce` → `rederiveTrust` → `runDatingPass` → the archive step,
then all three again; copy deleted afterwards). Took 23.7 s including the backup.

| Quantity | Before | After |
|---|---|---|
| live trust < 0.3 (status active, decay active/probation) | 168 | 0 |
| live trust buckets | <0.1: 21, 0.1–0.2: 48, 0.2–0.3: 99, 0.3–0.5: 786, 0.5–0.7: 16,192, ≥0.7: 267 | 0.5–0.7: 16,800, ≥0.7: 316 |
| floor-archived restored (`trust_floor_archive_reverted`) | — | 468 (13 of them, time-bound, then expired) |
| cluster quarantines released | — | 27 (0 kept quarantined) |
| rows re-derived (`trust_rederived`) | — | 1,539 |
| `last_touched_at = 0` | 19,037 | 0 |
| undated time-bound (backfill predicate) | 1,199 | 0 (1,199 dated `default_ttl`) |
| archived by expiry (`memory_expired`) | 0 | 835 (fact 456, episode 300, rule 79; previous state active 798, candidate_expire 37) |
| status active / decay active | 17,413 | 17,116 |
| second pass | — | repair skipped (`already_applied`), 0 re-derived, 0 dated |
