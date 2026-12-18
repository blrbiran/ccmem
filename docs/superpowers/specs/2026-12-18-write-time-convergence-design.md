# Write-time convergence

2026-12-18 · Orca issue batch session · issues #698 (primary), #694 I10, feeds #703/#704 · base ccmem `29d623c` (`main`) · design only: no code, schema, config default, daemon or data change in this document's commit.

## 0. Summary

The store only grows because the write path has two outcomes, *insert* or *drop*, and the drop is blind. If ccmem had been designed to converge, a write would be an **observation** that resolves to exactly one of three operations against the current set of claims:

- `add` — a claim the store does not hold: insert a row (today's behaviour).
- `same` — a claim the store already holds: no new row; the existing row gets the observation as evidence (audit with full text and provenance).
- `replace` — a newer, more complete or contradicting version of a held claim: insert the new row and supersede the old one through the existing transactional replace path (`supersedeInTxn`, 845e776), guarded by a compare-and-replace on the classified content.

Measurements (§1) show where restatements come from: in a 200-row sample of the newest rows, when the nearest earlier same-scope row is at cosine ≥ 0.80 that neighbour came from an **earlier task of the same session** or had been injected into that session in up to 59% of cases (an upper bound from one day of data, §1.2). Both sets are known **before** the extraction call runs. So the main mechanism needs no new LLM call: the extraction prompt already lists the session's injected memories (for the #635 used-judgment); it additionally lists the memories this session already produced and asks the model to return an operation per item. A bounded post-extraction backstop handles the rest. The weekly O(N²) contradiction audit, its alert queue and the blind `dedupCheck` drop become deletable once the new path has run in `apply` mode.

## 1. Measurements (read-only)

All numbers below are from a scratch snapshot taken with `sqlite3 -readonly ~/.claude/ccmem/global.db ".backup <scratch>/snap.db"` on 2026-12-18 10:15 local (max memory id 24179), then `PRAGMA journal_mode=DELETE` on the copy. No write touched `~/.claude/ccmem/**`. Scripts: `docs/research/2026-12-18-convergence-*` (Appendix A); the Source column names their outputs. "Injectable" = `status='active' AND decay_status IN ('active','probation')`. All vectors are `ollama:bge-m3:1024` (20,307/20,307 injectable rows).

| Quantity | Value | Source |
|---|---|---|
| Injectable rows | 20,307 (rule 14,543, fact 5,489, episode 206, consolidated 69); 41 scopes; largest scopes 6,585 (project) and 5,179 (global) | `counts.sql`, `store.json` |
| Superseded rows (all time) | 2,281; `memory_replaced` audits ever written: **0** (no `save --replaces` or auto-resolve apply has ever run on this store) | `counts.sql` |
| Rows created, 30 days before the snapshot | 6,256 (≈ 209/day; calendar days range 10–495); `summarize_pending_applied`: 2,557 tasks, 5,683 inserted, 1,132 skipped as duplicates (16.6% of extracted items) | `counts.sql` |
| Duplicate skips by lane (30 d) | cosine 752 (avg cos 0.902), trigram 380 (avg cos 0.815) | `counts.sql` |
| Pending contradiction alerts | 2,735 (0 acknowledged), 1,246 carry a direction; 1,185 `contradiction_auto_resolve_shadow` audits | `counts.sql` |
| Last weekly audit runs | 2026-12-13: 793,371 pairs scanned, 700 LLM calls, `stopped: budget`, `cycle_complete: false`, 750,553 pairs pending, 12,832,660 ms (3.6 h). 2026-12-06: same shape, 15,381,055 ms. 2026-11-30: failed on `claude -p timeout after 180000ms` | `audit_log` `contradiction_audit_run` |
| Within-scope injectable pairs | 39,032,572 (full scan took 251 s in the measurement script) | `store.json` |
| LLM cost, last 30 days (tool-reported `total_cost_usd` in `daemon-cost.jsonl`) | `summarize_pending` 3,393 calls, 1,710.21 USD, 30.2 s/call, 124 timeouts; `contradiction_audit` 3,928 calls, 518.51 USD, 27.8 s/call; `weekly_synthesis` 471 calls, 70.47 USD | `daemon-cost.jsonl` |
| Today's dedup cosine lane, one write, production query shape | 36–183 ms over the 6,585-row scope, 90–199 ms over the 5,179-row global scope (5 runs each, warm page cache) | `convergence-scan.mjs` |

### 1.1 Near-duplicates among new rows (the 200-row sample)

Query: the 200 newest injectable `auto_inferred` rows with a vector (ids 23980–24179, created 2026-12-17 10:56 → 2026-12-18 10:11). For each, the maximum cosine to an earlier row (`id <` sample id) of the same scope (global, or project with the same `project_key`); pool mean 3,328 rows.

| Nearest earlier same-scope injectable row at cosine ≥ | 0.97 | 0.95 | 0.92 | 0.90 | 0.85 | 0.80 | 0.75 | 0.70 |
|---|---|---|---|---|---|---|---|---|
| sample rows (of 200) | 0 | 0 | 0 | 0 | 0 | 44 | 121 | 173 |

Zero rows at ≥ 0.85 is expected: today's `dedupCheck` rejects those at write time. Trigram Jaccard ≥ 0.3 to the nearest neighbour: 0. So **the growth is not near-identical text; it is paraphrase in the 0.75–0.85 band**, where a cosine threshold alone cannot decide.

Manual labels (single labeller, this session; pair texts kept in the scratchpad only): all 44 pairs at ≥ 0.80, every fourth of the 77 pairs in [0.75, 0.80) (20), every fourth of the 52 in [0.70, 0.75) (13). Labels: **same** (restatement), **refine** (same claim, one side adds or narrows detail), **contradict** (newer claim changes the older one), **new** (related but distinct claim).

| Band | labelled | same | refine | contradict | new | not-new share |
|---|---|---|---|---|---|---|
| ≥ 0.80 | 44 | 8 | 13 | 1 | 22 | 50% |
| [0.75, 0.80) | 20 | 2 | 7 | 2 | 9 | 55% |
| [0.70, 0.75) | 13 | 0 | 1 | 0 | 12 | 8% |

Extrapolated over the 200 rows (44 × 0.50 + 77 × 0.55 + 52 × 0.08 ≈ 68): **≈ 34% of newly inserted rows restate, refine or contradict an existing same-scope row**; ≈ 8% are pure restatements. Cosine cannot separate the classes inside [0.75, 0.85): half of each band is `new`. Below 0.75 the yield is too low to pay for classification.

### 1.2 Where the neighbour comes from

| Sample rows whose nearest neighbour is at ≥ | rows | neighbour from the same session | same session or injected into that session | neighbour age p50 / p90 |
|---|---|---|---|---|
| 0.80 | 44 | 24 (55%) | 31 (70%) | 2.2 h / 145.5 h |
| 0.75 | 121 | 48 (40%) | 64 (53%) | 24.4 h / 659 h |

Caveats (review finding 5). Five of the 24 same-session neighbours at ≥ 0.80 (9 of 48 at ≥ 0.75) were created within 5 s of the sample row, i.e. by the same task, and could not be in a set built before that task's extraction; excluding them, the showable share at ≥ 0.80 is at most 26/44 (59%) and at ≥ 0.75 at most 55/121 (45%). The "injected" count uses every injection of the session, while `readUsedCandidates` only lists injections since the last judgment and caps at 50, so it is an upper bound. The 44 rows come from 13 sessions and the three largest contribute 24. One day, one labeller: these figures motivate the design; shadow mode (§3.4) measures the real coverage and replaces them.

Every Stop re-extracts an overlapping 4,000-character tail of the same transcript, so a session restates its own earlier extractions. The extraction prompt already lists memories injected in the session (`readUsedCandidates`, ≤ 50 × 200 chars) but never tells the model they exist as memories.

### 1.3 What the blind drop loses

The 30 newest `summarize_skip_duplicate` audits (80-character excerpt vs the matched row): 22 pure restatements, 4 refinements, 2 newer corrections (the user reversed an earlier wording rule; the reversal was dropped as a "duplicate" of the rule it reverses), 2 distinct claims. **8 of 30 (27%) carried information that is now lost** except for an 80-character excerpt; 28 of 30 (93%) were not new claims (26 restate or refine, 2 contradict). This is the population of incoming items dropped at ≥ 0.85, not pairs already in the store. 15 of the 30 restate the user's global instruction file (data-safety and RTK rules); 51 injectable rows restate those same three instructions (`content LIKE` count, `origin_agent` claude-code or NULL).

### 1.4 Backlog size

Greedy leader grouping within scope (newest row leads; a row joins the first leader at ≥ t; groups capped at 8), injectable rows only:

| t | groups of ≥ 2 | rows in groups | rows retirable if one row per group survives (upper bound) |
|---|---|---|---|
| 0.85 | 1,011 | 2,982 | 1,971 |
| 0.80 | 2,249 | 6,952 | 4,703 |

Definitions: "injectable" in the scripts is the status/decay predicate only; it ignores `expires_at` and the retrieval-only terms of `injectable.mjs`, so counts are slightly high. Single-link components are unusable for merging (largest component at 0.90 has 182 rows; `store.json`), hence capped leader groups.

## 2. Target model and invariants

A memory row is one **claim**. Extraction produces **observations**. Convergence maps each observation to `add`, `same(target)` or `replace(target)`; refine and contradict are one operation (`replace`) with a recorded `kind`, because both retire the old claim in favour of a complete new text, and only the audit needs the distinction.

- **C1 No silent loss.** Every extracted item ends in exactly one durable outcome: a new row; a `memory_restated` audit on the target carrying the full item text, `session_id`, `transcript_path` and snapshot time; a `replace` (new row + old row superseded + `memory_replaced`); or one of today's refusal audits (refiner, quality gate, insert refusal) which already carry the content. The bare `continue` after `dedupCheck` is removed.
- **C2 History is append-only.** A superseded row keeps its content, `superseded_by` and audit; `revert` keeps working as today. Nothing is deleted or edited in place.
- **C3 One transaction per operation.** Each `same`/`replace` is one `BEGIN IMMEDIATE` with every check re-read inside it. LLM calls and embedding stay outside.
- **C4 Compare-and-replace.** An operation applies only if the target is still injectable **and** the SHA-256 of its full `content` equals the digest captured when the candidate was shown. Otherwise the item takes the `add` path with an audit `converge_conflict`. A decision is never applied to state the model did not see. `replace` is only allowed on a target whose **full** text was shown (§3.1); a target shown truncated can only be a `same` target.
- **C4a Similarity floor.** A model-chosen target must also be near the item: cosine(item, target) ≥ `converge.op_floor` (0.75) or trigram Jaccard ≥ 0.3. A wrong id (e.g. `m123` for `m132`) passes the shown-set and digest checks, so this is the check that stops it; failures go to `add` + `converge_conflict` (`reason: dissimilar_target`).
- **C5 Authority.** Auto-extracted operations never supersede a row that is pinned, `source='user_explicit'`, tagged `orca-correction`, of another scope (`scopeAllows`), or of type `episode`/`consolidated`. `rule` and `fact` may replace each other (the extractor's rule/fact split is noisy: 8 of the 20 labelled refinements in §1.1 cross it); the new row keeps the type the model returned. `same` on such a row is allowed (touch + audit only).
- **C6 Chronology.** `replace` requires the item's `snapshot_observed_at` to be later than the target's `created_at`. A late task for an older snapshot can therefore never retire a claim written after its source was observed; it falls back to `add`. `created_at` is the daemon's write time, not the target's own observation time, so the check is conservative: it can refuse a legitimate replacement (e.g. a task whose snapshot predates the commit of an earlier task's row), never admit a stale one. Refusals fall back to `add` and are counted.
- **C7 Bounded and fail-open.** At most one extra LLM call per summarize task (§3.3, ≤ 60 s added to that task), behind a daily cap. Any candidate, model, parse or validation failure puts the item on today's path. Convergence never fails the summarize task or any of its items and never runs in a hook.
- **C10 Ranking state survives a replace.** The new row inherits `max(trust_score)` and the old row's `helpful_count`/`unhelpful_count` in the same transaction (retrieval ranks by `trust_score`, `retrieval.mjs:337,556`); the carried values are recorded in `memory_replaced`. Otherwise every refinement — and every §5 merge — would demote an established claim to a fresh one.
- **C8 Idempotent replay.** Replaying the same snapshot produces no additional injectable row (§4).
- **C9 No human queue.** No acknowledgement, rating or review entry is created (G3). Alerts stop being produced; nothing needs a person to clear it.

## 3. Design

### 3.1 Candidates known before extraction (no extra call)

`runSummarizePending` assembles one **shown set** before calling the model:

1. memories this session already produced and that are still injectable: `WHERE session_id = ? AND <injectable>` ordered by `id DESC`, cap `converge.session_candidates_max` (30), **full text** (≤ 500 characters, `save.max_chars_per_memory`); `idx_memories_session_id` already exists, so this is an index lookup;
2. memories injected into the session (`readUsedCandidates`, unchanged, already in the prompt, cut at 200 characters). An entry whose text was cut is marked `…` and may only be named by `same_as` (C4).

For every shown id the task keeps the SHA-256 of the full content read at that moment (C4).

Both are listed once (`m<id>: <text>`, deduplicated by id). The prompt asks for each item an optional `same_as` or `replaces` id **from the shown set only**, and asks that a `replaces` item carry the complete updated claim, keeping every still-true detail of the old one. Items are not omitted when they restate; they are returned with `same_as`, so restatement is measurable and evidence is recorded. The JSON schemas (`SUMMARIZE_PENDING_JSON_SCHEMA`, `…_JUDGED_…`) gain the two optional integer fields and an optional `kind` (`refine`|`contradict`).

Cost: ≤ 30 × 500 characters (≤ 15 KB, typically far less: content averages ~180 characters) added to an existing call. No embedding of the transcript, no new scan.

### 3.2 Applying an item

For each item that survives refiner and quality gate (unchanged), in order:

1. **Validated model op.** `same_as`/`replaces` must name an id in the shown set and pass C4a; otherwise the op is dropped and the item goes to step 2 as `add`.
   - `same`: in one transaction, re-read the target; if injectable with the shown digest (C4) → `UPDATE memories SET updated_at = now` and `memory_restated` (see C1; keyed by target id + session + item digest so a replay does not repeat it). If the target changed or was superseded meanwhile, the item goes to step 2 (no following of `superseded_by`: a restatement of "use X" must not become evidence for its replacement "do not use X").
   - `replace`: gates C5 and C6, then in one transaction: re-check C4, `writeMemoryRow` for the new row with C10's carried values, `supersedeInTxn(old → new, by: 'converge')`, `memory_replaced` (existing) with `kind`, and the existing affected-cache rebuild. This is `cmdSave`'s `--replaces` transaction with `by` parameterised and the content compare added to `checkReplacementTarget`; no second replace path.
2. **Backstop for `add` items** (replaces today's `dedupCheck` drop). One scope scan — the same scan `findNearDuplicate` already does — now returns the top 3 neighbours with cosine and Jaccard instead of only the best:
   - **exact**: normalised text equal (NFC, whitespace collapsed, case-folded) or cosine ≥ `converge.exact_cosine` (0.97) → `same` without a model, through step 1's transaction.
   - **near**: best neighbour ≥ `converge.triage_floor` (0.80) or Jaccard ≥ 0.3, whether or not it was shown → queued for §3.3. (A shown neighbour the model called `add` is not trusted blindly: today such an item is dropped at ≥ 0.85, and inserting it would regress and break C8.)
   - otherwise → insert (today).

### 3.3 One bounded triage call for unseen near neighbours

After all items are processed, if any were queued, one call `converge_triage` per task with every queued item and its ≤ 3 neighbours (≤ 500 characters each; at most 8 items per call — the rest fall back). Output: per item `add` | `same_as` | `replaces` (+ full text, + `kind`), validated as in §3.2 step 1 against that item's neighbours. Timeout 60 s, single attempt, daily cap `converge.max_triage_calls_per_day` (100), counted from today's `converge_triage_call` audit rows (the DB is the only counter; no side file). `supersedeIfNewerTaskExists` is re-checked after the triage call returns, as after the extraction call; a superseded task applies nothing (its newer snapshot task re-extracts). On timeout, cap, or invalid output the queued items fall back to **today's** rule — drop at the old `dedup` thresholds (cosine ≥ 0.85 or Jaccard ≥ 0.3), insert otherwise — except that the drop is now a `memory_restated` audit with full text (C1), never a bare `continue`.

Floor 0.80 rather than 0.75: [0.75, 0.80) roughly doubles the queued items (77 vs 44 per 200) for a similar not-new share. What this leaves uncovered is stated, not hidden: new rows whose only related claim sits in [0.75, 0.80) are inserted as today (2 of 20 labelled pairs there were contradictions), and with the weekly audit gone (§7) nothing re-checks them. Shadow records the best-neighbour cosine of every `add`, so lowering the floor is a measured decision (§10 Q5).

Expected volume (estimate, to be replaced by shadow data): items with a neighbour ≥ 0.80 are today's 16.6% duplicate skips plus ~22% of inserts (44/200), ≈ 35% of items; the model resolves an unknown share of them in-call (≤ 59% by §1.2). At 2.7 items/task (6,815 items / 2,557 tasks, 30 d) that is roughly 15–50 triage calls/day, under the cap of 100. Estimated cost: 15–50 calls × 0.13–0.50 USD (tool-reported averages of comparable calls) ≈ 60–750 USD per 30 days — an extrapolation, not a measurement. For comparison the weekly audit makes 700 calls/week and reported 518.51 USD over the last 30 days.

### 3.4 Modes

`converge.mode`: `off` (exactly today, including the prompt), `shadow`, `apply`.

- `shadow` (first release default): prompt changes and the triage call run; every decision is written as one `converge_shadow` audit per item (op, target, kind, cosine, which lane decided, would-be gate result); writes are today's, with one exception required for neutrality: the new prompt makes the model return restatements it might previously have omitted, so a validated `same_as` (shown set + C4a) is audit-only in shadow too — otherwise shadow would insert more rows than `off`. This measures op rates, gate refusals, cross-type ops and the shown-set coverage on real traffic before anything else changes. `converge_shadow` is operational and is added to `retention.audit.actions`; `memory_restated` is memory history (kept) and is added to `HARMLESS_AUDIT_ACTIONS` (`repair-trust-expiry.mjs:14`) so restated rows stay in trust/expiry repair.
- `apply`: §3.2/§3.3 decide the write.

The switch `shadow → apply` is a release default change made once after §6's numbers, not a per-item human step.

## 4. Concurrency, #656 and replay

**Who writes `memories` today.** The daemon (summarize, weekly/monthly synthesis, daily maintenance, vec-backfill, security audit) — one process under the daemon lock and epoch from #656 slice 1 — and CLI processes (`save`, `forget`, `pin`, `promote`, `revert`, `resurrect`, `orca-correction`, `import`, `admin alias|semantic`). Hook handlers do not write `memories` (`grep -rlE "INSERT INTO memories|UPDATE memories" scripts/handlers hooks` finds nothing). Convergence runs only inside the daemon's `summarize_pending` task.

**Why this is safe without single-writer intake.** Every decision input that matters is re-read inside the operation's `BEGIN IMMEDIATE` (C3/C4). SQLite serialises writers: a concurrent CLI write either commits first — then the content/status compare fails and the item is inserted as today with `converge_conflict` — or commits after and sees the converged state (`save --replaces` on a now-superseded row is refused as today). No lock is held across the model call. An old daemon build cannot run concurrently (lock); if one runs instead, it writes as today — less convergence, no incorrect state.

**What it deliberately does not touch.** The production v1 late-overwrite problem (an older Orca correction arriving after a newer one) concerns explicit corrections. C5 excludes `orca-correction`, `user_explicit` and pinned rows from automatic retirement, so convergence neither depends on nor worsens that ordering. **Relation to the 2026-12-15 memory-authority design (§3).** That design requires, before any automatic replacement: (a) a stable subject/key, (b) an expected old revision, (c) evidence order, (d) an idempotent receipt in the same transaction, (e) #656 legacy-writer exclusion before production admission, and it allows no new writer under it. This spec, **for auto-inferred → auto-inferred rows only**, substitutes: (a) a model-chosen id from a shown set plus the C4a similarity floor; (b) the C4 full-content digest; (c) the conservative C6 check; (d) no receipt table — replay safety comes from the session lane, the exact lane and the keyed `memory_restated` (§4 Replay); (e) per-operation compare-and-replace under SQLite serialisation instead of single-writer intake. It adds one new automatic supersession writer (the daemon's summarize task). Every substitution is a relaxation the human must accept explicitly (§10 Q1).

**Replay.** A retried task re-extracts the same snapshot. Items applied before a crash are now rows with this `session_id`, so they are in the shown set (§3.1) and come back as `same_as`; if the model misses one, the backstop's exact lane (identical text) restates it without a model. `memory_restated` is written once per (target, session, digest). Hence no new injectable row and no duplicated evidence on replay (C8). Mutation to prove it: drop the session lane from the shown set and disable the exact lane → a replayed fixture inserts duplicates.

## 5. One-off backlog compaction

Bounded, offline planning on a copy; online apply through the same guarded operations.

1. `ccmem admin converge-backlog plan --out <dir>`: `VACUUM INTO <dir>/snapshot.db` (the eval-corpus pattern; `0700`/`0600`), then on the snapshot: capped leader groups at `t = 0.85` (§1.4: 1,011 groups / 2,982 rows), newest row first; one model call per group with the group's texts returning `keep` / `same_as` / `replaces` (+ merged text) using the §3.2 vocabulary. The 1,246 directed pending alerts are added as two-row groups (their direction is a hint, not a decision). Output: `plan.jsonl` (one op per line with target content digests) and `report.json` (counts per scope and op, rows that would leave the injectable set, sample of 50 ops with both texts for human reading). Budget: `--max-groups` (default 300 per run), resumable from `plan.jsonl`.
2. **Dry-run report is the stop point.** The person reads the counts and the 50-op sample and runs apply or not.
3. `ccmem admin converge-backlog apply --plan <dir>/plan.jsonl`: backup first (`global.db.bak.<epoch>`, Rule 13 naming), then apply each op on the live store in its own short transaction with C4 (content digest must match the plan), C4a, C5 and C10; mismatches are skipped and counted. Safe while the daemon runs, because every op is compare-and-replace.
4. Alerts: once the weekly audit is disabled (§7), no new alerts are written and the existing 2,735 age out under `alert_retention_days` (60). No acknowledgement migration.

Expected effect at 0.85: up to 1,971 rows leave the injectable set (≈ 10%). §1.3 found 93% of incoming items dropped at ≥ 0.85 were not new, but that is a different population from pairs already in the store, so the realised number is for the dry-run to show. Estimated cost: ≤ 1,011 calls × 0.13–0.50 USD (tool-reported averages of `contradiction_audit` / `summarize_pending` calls) ≈ 130–510 USD, an extrapolation; this needs the human's paid-run authorisation. The 0.80 tier (2,249 groups) is a second, separate decision after the 0.85 dry-run shows its precision.

## 6. Metrics and acceptance

All from `audit_log` and `memories`, no new telemetry file:

- per day: `add` inserts, `memory_restated`, `memory_replaced by converge` (by `kind`), `converge_conflict`, fallbacks by reason, triage calls, net change of the injectable count;
- shown-set coverage: share of `add` items whose best neighbour ≥ 0.80 was **not** in the shown set (the triage queue rate);
- the §1.1 measurement re-run monthly on the newest 200 rows.

Acceptance for `shadow → apply` (one shadow week): ≥ 20% of items resolve to `same`/`replace`; on a 50-op labelled sample, ≤ 2 wrong `replace` (a distinct claim retired) and 0 C5/C6 violations; triage calls ≤ the cap on every day.

Acceptance for the feature (two `apply` weeks): new rows with a same-scope neighbour ≥ 0.80 fall from 44/200 to ≤ 20/200; net injectable growth/day falls ≥ 30% against the 30-day baseline of ≈ 209 created/day minus retirements; zero items lost (every `summarize_pending_applied` item count equals inserts + restates + replaces + refusals for the task).

Out of scope for acceptance: recall quality (#700), stable-region selection (#701).

## 7. What becomes deletable (after the two `apply` weeks)

- The weekly `contradiction_audit` task: `candidatePairs` (O(N²), 39M within-scope pairs today), batching, lease, `llm-prompts/contradiction-audit.mjs`, `contradiction.audit.*` config, the shadow/apply resolver's alert-driven loop. Keep `supersedeInTxn`, `scopeAllows`, `isPairSettledByPerson` (still read by `resurrect --contradictions` / `revert`) until their own callers are reviewed. Saves 700 calls/week (518.51 USD tool-reported over the last 30 days) and 3.6 h of daemon time per run.
- `contradiction_alerts` as a work queue (it drains by retention); the `contradictions_pending` stats line (`stats.mjs:166`); and `resurrect --contradictions` (`resurrect.mjs:360-391`) once no alert younger than the retention window remains.
- Coverage given up: no periodic re-check of existing pairs below the triage floor (see §3.3); the backlog pass is one-off.
- `dedupCheck`'s drop branch and its `summarize_skip_duplicate` action (history rows stay).
- Not deleted: `weekly-synthesis` consolidation (it builds summaries, #702's concern), `findNearDuplicate` (now returns top-k for the backstop and still feeds `save`'s advisory).

## 8. Out of scope and adjacent findings

- No schema change, no event table (#703), no `subject/predicate` columns. `memory_restated` audits are the evidence #703 can later project into `proof_count`.
- The 4,000-character tail window (#694 input layer, #704) stays; convergence makes its overlap harmless rather than fixing it.
- Adjacent, cheap, separate: §1.3 shows extraction re-learning the host's own instruction files (51 injectable rows restate three global instructions). The Codex parser already drops injected `AGENTS.md`; the Claude Code path has no equivalent. Worth its own small change; convergence only stops it from adding rows.
- No change to Orca, ccloop or the `ccmem-memory-v1` bundle.

## 9. Rollout slices and tests

| Slice | Change | Witness (named mutation that must turn it red) |
|---|---|---|
| S1 | shown set + prompt/schema fields + `converge_shadow` audits; `mode` default `shadow`; writes as today except validated `same_as` (§3.4) | fixture task with a session-own row restated: shadow audit says `same_as` and no row is inserted (mutation: omit the session lane → a row is inserted); fixture inserts in shadow ≤ inserts in `off`; every item has exactly one outcome |
| S2 | `apply` for model ops: `same`, `replace` with C4/C4a/C5/C6/C10, parameterised `by` | concurrent CLI write between classification and apply → `converge_conflict`, no supersede (mutation: drop the digest compare → old row superseded); a mismatched id (dissimilar shown row) refused (mutation: drop C4a → unrelated row superseded); `replace` on a truncated-shown target refused; pinned/`user_explicit`/`orca-correction` target refused (mutation per gate); late snapshot refused (C6); new row carries trust (mutation: drop C10 → trust reset) |
| S3 | backstop top-k + exact lane + triage call + cap + fallback-with-audit | timeout/invalid output → today's write plus full-text audit (mutation: restore bare `continue` → item count check fails); replay idempotence (§4) |
| S4 | `admin converge-backlog plan|apply` | apply skips a row whose content changed after plan (mutation: compare ids only → wrong row superseded); plan never writes the live DB (byte-compare) |
| S5 | delete §7 items | removal gate: §6 two-week numbers recorded in the handoff |

Each slice runs the repository test runner under a private `CCMEM_DATA_ROOT`; no test touches the real store.

## 10. Open questions for the human

- Q1: Accept, for auto-inferred → auto-inferred rows only, the five substitutions listed in §4 for the 2026-12-15 requirements (stable key → shown id + similarity floor; old revision → content digest; evidence order → conservative created_at check; receipt → keyed restate audit + session/exact lanes; #656 intake → per-op compare-and-replace), and the new automatic supersession writer? Recommendation: yes; corrections, explicit saves and pinned rows stay out of reach (C5), and shadow runs first.
- Q2: Allow `rule` ↔ `fact` replacement (8 of 20 labelled refinements cross the two types; requiring the same type would leave 40% of them unconverged)? Recommendation: yes; `episode` and `consolidated` stay excluded, and shadow records cross-type ops separately so a bad rate can be seen before `apply`.
- Q3: Authorise the paid backlog plan at 0.85 (≤ 1,011 calls, tool-reported comparable cost 0.13–0.50 USD per call) and decide the 0.80 tier after its dry-run?
- Q4: Treat the instruction-file re-extraction (§8) as a separate small issue?
- Q5: Accept that deleting the weekly audit gives up periodic contradiction checks below the 0.80 triage floor (§3.3, §7), or keep a bounded incremental check (each new row against its scope at ≥ 0.75, no all-pairs)? Recommendation: decide from shadow's neighbour-cosine histogram; do not keep the O(N²) scan in either case.

## Appendix A. Measurement commands

Scripts are committed beside this spec in `docs/research/2026-12-18-convergence-*` and only ever open the scratch copy given as their argument (`node:sqlite`, `readOnly: true`). The pair texts used for the manual labels stay in the session scratchpad; they are private memory content and are not committed.

```
sqlite3 -readonly ~/.claude/ccmem/global.db ".backup $S/snap.db"   # the only access to the real store
sqlite3 $S/snap.db "PRAGMA journal_mode=DELETE;"                    # on the copy
sqlite3 $S/snap.db < docs/research/2026-12-18-convergence-counts.sql
node docs/research/2026-12-18-convergence-sample.mjs  $S/snap.db $S   # §1.1 sample (sample.json, pairs-band.jsonl) + all-pairs clusters (store.json)
node docs/research/2026-12-18-convergence-source.mjs  $S/snap.db $S/sample.json   # §1.2
node docs/research/2026-12-18-convergence-backlog.mjs $S/snap.db     # §1.4
node docs/research/2026-12-18-convergence-scan.mjs    $S/snap.db     # production-shaped scan timing
```

Core of the §1.1 sample: vectors L2-normalised once; for each sample row `s`, `max(dot(s, c))` over rows `c` with `c.id < s.id`, the same `scope` and (project scope) the same `project_key`, `embedding_sig = 'ollama:bge-m3:1024'`, reported for "any status" and "injectable" pools (identical here). Cost figures sum `total_cost_usd`, `wall_clock_ms` and `timed_out` per `task_type` over `ts > now − 30 d` in `~/.claude/ccmem/daemon-cost.jsonl` (read-only); they are what the CLI reported, not verified prices. Node v24.22.3.

## Review dispositions

Independent review, 2026-12-18, one fresh reviewer given only this spec's path (read-only against the worktree code). All 14 findings accepted; none rejected.

1. BLOCKER, shown text truncated at 200 characters while `replace` needs the full claim → accepted: session lane shows full text; truncated (injected) entries are `same`-only; C4 compares a full-content digest captured at show time (§3.1, C4).
2. BLOCKER, no item↔target similarity check (wrong id passes) → accepted: C4a similarity floor (cosine ≥ 0.75 or Jaccard ≥ 0.3), S2 witness with a mismatched id.
3. MAJOR, backstop regression for shown neighbours in [0.85, 0.97) breaks C8 → accepted: every `add` item with a neighbour ≥ 0.80 (shown or not) goes to triage, falling back to today's ≥ 0.85 drop (now a full-text restate audit) (§3.2 step 2).
4. MAJOR, following `superseded_by` for `same` contradicts C4 and can attach evidence to the opposite claim → accepted: removed.
5. MAJOR, coverage figures overstated (no window/cap, same-task siblings, one day, concentration) → accepted: re-measured same-task siblings (5/24 at ≥ 0.80 within 5 s), restated as an upper bound (≤ 59%), added session concentration (13 sessions, top three 24/44) and the shadow-replaces-estimates statement (§1.2, §0).
6. MAJOR, deleting the weekly audit drops contradiction checks below the floor → accepted as an explicit, stated coverage loss (§3.3, §7) and a human question (Q5); the O(N²) scan is not kept either way.
7. MAJOR, shadow not write-neutral → accepted: validated `same_as` is audit-only in shadow; S1 witness is "inserts in shadow ≤ off" and one outcome per item.
8. MAJOR, conflict with the 2026-12-15 design understated → accepted: §4 lists all five relaxed requirements and the new writer; Q1 asks about each.
9. MAJOR, `replace` resets ranking state → accepted: C10 carries `max(trust_score)` and feedback counters in the same transaction.
10. MINOR, C6 uses write time not observation time → accepted: documented as conservative (can refuse, never admit a stale replacement).
11. MINOR, new audit actions unregistered → accepted: `memory_restated` → `HARMLESS_AUDIT_ACTIONS`; `converge_shadow` → retention list (§3.4).
12. MINOR, triage timing vs `supersedeIfNewerTaskExists`, delay wording, cap storage → accepted: re-check after triage, cap counted from audit rows, C7 now says ≤ 60 s added to the task, never to a hook.
13. MINOR, measurement definitions (injectable predicate, 93% vs 87%, extrapolated USD) → accepted: predicate caveat in §1.4, §1.3/§5 numbers split and population named, all USD figures labelled as extrapolations, triage cost range given.
14. MINOR, §7 incomplete → accepted: `resurrect --contradictions` and the `contradictions_pending` stats line added.

## Correction 2026-12-18 — owner rulings on §10

Recorded 2026-12-18 by the S1 implementation session (Orca issue batch, base `396f644`), relaying the owner's rulings
given that day in the coordinating session. The text above is unchanged.

- Q1 (owner, 2026-12-18): ACCEPTED — the five substitutions of §4 and the new automatic supersession writer, for
  auto-inferred → auto-inferred rows only.
- Q2 (owner, 2026-12-18): ACCEPTED — `rule` ↔ `fact` replacement allowed; `episode`/`consolidated` excluded; shadow
  records cross-type ops separately.
- Q3 (owner, 2026-12-18): NOT authorised this round — no paid backlog plan; S4 is not implemented now.
- Q4 (owner, 2026-12-18): do it now, as a separate small change (the Claude Code extraction path stops re-extracting
  the host's injected instruction files, matching the Codex parser's handling of injected `AGENTS.md`).
- Q5 (owner, 2026-12-18): decide later from shadow's neighbour-cosine histogram. Until then the weekly contradiction
  audit is **not** deleted (§7's deletion waits on this ruling as well as on §6), and shadow records, for every item it
  does not restate, the best same-scope neighbour's cosine and Jaccard (and whether that neighbour was shown) so the
  histogram can be drawn from `converge_shadow` audits.

## Correction 2026-12-19 — §8's tail window no longer holds (transcript cursor, #743)

Written 2026-12-19 by the agent implementing `docs/superpowers/specs/2026-12-18-transcript-cursor-design.md` (rev5), on branch `work/2026-12-19-transcript-cursor`. §8's premise "The 4,000-character tail window (#694 input layer, #704) stays" is false from the cursor's deploy on:

- `summarize_pending` now extracts each byte range of a transcript once, from a per-session cursor (`session_context.observed_byte`), in chunks of up to `summarize.transcript_excerpt_max` = 16,000 conversation characters (user prompts and agent prose only, #746). Consecutive Stops no longer re-extract an overlapping tail, so the same-session restatement §1 measured (55–70 % of near-duplicate neighbours) loses its main source; convergence keeps its role for cross-session restatements and for a replayed chunk (the cursor is at-least-once).
- Convergence chronology (§3, C6): a `replace` whose target this session's earlier chunk inserted (shown in the `session` lane) is compared by processing time; every other target keeps content time — now the chunk's last entry timestamp rather than the Stop time.
- The S1 shadow observation week restarts on the cursor's deploy date; S1 data from before it is labelled tail-window input (cursor spec §5).
- Q4's host-instruction strip (`stripHostInstructions`) is replaced by the cursor spec's single conversation boundary (`conversationText`, #746): `api-request-blob` entries and every closed `<system-reminder>` block are not conversation, which covers the instruction files and all other hook context.
