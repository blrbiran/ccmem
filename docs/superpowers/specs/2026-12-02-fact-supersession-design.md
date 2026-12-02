# Fact Supersession: One Retire Path, Contradiction Backlog Resolved by Code

Status: design, not implemented. Written 2026-12-02 by a subagent of Orca session b1bc857e, against ccmem `772ee44`.
Scope: CCMEM-GAP.md gap 1 / CCMEM-IMPL.md §1 ("two conflicting facts coexist; retrieval returns both").
**No schema migration.** CCMEM-IMPL §1.3 proposes `relation`/`replaced_by` columns (migration 024); this design
needs neither: migration 022 already gave us `superseded_by`, and #567 already uses it for fact replacement.

## 0. Measured state (snapshot, not the live db)

Command: `sqlite3 'file:~/.claude/ccmem/global.db?mode=ro' ".backup <scratch>/snap.db"`, then read-only queries on the copy
(schema version 24, 2026-12-02). Numbers below are what those queries returned; nothing is estimated.

| What | Count |
|---|---|
| `contradiction_alerts` rows / unacknowledged / ever acknowledged | 1,198 / 1,198 / 0 |
| oldest / newest alert | 2026-10-17 / 2026-11-29 |
| both sides still live / one side already dead | 1,178 / 20 |
| duplicate alerts for an already-alerted pair (re-detected after the 30-day window) | 70 |
| live pairs `auto_inferred`↔`auto_inferred` / newer `cron_consolidated` vs older `auto_inferred` | 1,176 / 2 |
| distinct memories in pending alerts (730 rule, 117 fact, 4 episode, 1 consolidated); highest degree | 852; m3795 in 68 alerts |
| pairs whose two rows were created < 7 days apart / in the same session | 509 / 0 |

Reading a random sample of 8 plus m3795's alerts: most pairs are one git/push policy restated as it evolved (older "never
commit" vs newer "commit locally, never push") — the newer row is the current rule. But some flagged pairs are
complementary, not contradictory (alert 1200: "never push for the user" vs "delete merged branches with `-d`"); retiring
the older row there would drop a live rule. So "newer wins" alone is wrong often enough to matter, and the source
gate alone discriminates nothing here (99.8 % of pairs are same-source).

## 1. Q1 — Is a superseded row already excluded everywhere? Yes, for every agent-facing path.

Every path filters `status = 'active'`: retrieval candidates `scripts/lib/retrieval.mjs:86-92` (df), `:199-211`
(`loadRowsByIds`), `:225-231` (FTS), `:250-254` (LIKE), `:272-276` (legacy), `:671-678` (vector scan); the stable-section
writers `injection-cache.mjs:14-20,37-44` and readers `context-file.mjs:225-234`, `handlers/session-start.mjs:45` share
one predicate `injectable.mjs:11-27` (#585), so even a stale cache naming a superseded id does not inject it. Daemon
inputs also filter it (`weekly-synthesis.mjs:39,52,64,79,91`, `monthly-meta-synthesis.mjs:22,33,44`,
`cross-project-patterns.mjs:19,34,51`, `dedup.mjs:38`, `contradiction-audit.mjs:38,49`), so a retired fact is not merged
back. **The leak is not retrieval: it is that nothing retires the loser.** Gaps found on the way:

- `save --replaces` (`cmd/save.mjs:256-285`) inserts and retires in two statements outside a transaction, and never checks
  that the replaced row is in the same scope/project — a session in project B can retire project A's row.
- Retire is not reversible: `cmd/revert.mjs:22-26` refuses anything that is not a synthesis merge version, so a
  `--replaces` row cannot be brought back except by hand.
- `resurrect --contradictions` keep_a/keep_b (`cmd/resurrect.mjs:385-400`) archive the loser via `decay_status` with no
  pointer to the winner and no per-row undo; its merge (`:320-323`) sets `status='superseded'` with no `superseded_by`.
- The backlog regenerates: the audit dedups a pair only for 30 days (`contradiction-audit.mjs:72-88`, config
  `dedup_window_days`), maintenance deletes alerts after 60 days (`daily-maintenance.mjs:148-151`), and the pending
  count/list (`cmd/stats.mjs:165-169`, `resurrect.mjs:370-376`) include dead-side and duplicate alerts.

## 2. Q2 — One retire function, one undo

`scripts/lib/supersede.mjs` exports `supersedeMemory(db, { oldId, newId, by, alertId = null })`, the only writer of
fact supersession. In one `BEGIN IMMEDIATE`: guarded `UPDATE memories SET status='superseded', superseded_by=?,
updated_at=? WHERE id=? AND status='active'` (0 changes ⇒ rollback, `CCMEM_REPLACES_REFUSED`); refuse `oldId === newId`,
a non-active `newId`, or a scope mismatch (both global, or both project with equal `project_key`); `writeAuditMany(db,
'memory_replaced', [old, new], { replaced_id, replacement_id, by, alert_id })` — the action #567 already writes, kept so
history stays one series; commit; `rebuildInjectionCache` for the old row's scope. `by` ∈ `user` | `resurrect` |
`contradiction_audit`. Callers: `save --replaces` (insert first, then this), new verb `ccmem supersede <old> <new>` for
two existing rows, `resurrect` keep_a/keep_b (replacing the archive), and the auto-resolver (§3).

Undo: `ccmem revert m<old>` gains a second branch, taken only when the target is `status='superseded'`, has
`superseded_by`, and its newest `memory_replaced` audit names exactly (target, superseded_by). It restores the target
(`status='active', superseded_by=NULL`, guarded), leaves the replacement as is, writes `memory_replacement_reverted`
{replaced_id, replacement_id}, rebuilds the cache. The merge branch is unchanged. `memory_replaced` and the new action are
memory history, not in `retention.audit.actions` (`config.mjs:312-332`), so the undo record is durable.

## 3. Q3 — Backlog: the model judges direction in the call it already makes; code decides

The audit already spends one `claude -p` call per batch of ≤ 30 pairs (`contradiction-audit.mjs:161-170`). Extend that
call, not add one: the pair JSON (`llm-prompts/contradiction-audit.mjs:81-92`) gains each row's created date; each
`contradictions` item gains `direction: "a_replaces_b" | "b_replaces_a" | "conflict"` ("replaces" = the same subject,
restated as it changed; "conflict" = both claim to be current, or they are about different things). Stored in the existing
`evidence` JSON. The model classifies (Rule 5); routing is code. A pair is auto-resolved only if **all** hold:

1. direction names a replacer, and the replacer is the **newer** row by `created_at` (model and clock must agree);
2. `deriveTrust` of the newer ≥ the older's (`trust.mjs:4-11,41-48`) — `user_explicit` is never retired by inferred rows;
3. the older row is not `pinned`, not tagged `orca-correction`, and both rows are still injectable;
4. same scope (§2), and no person has settled this pair: no `memory_replacement_reverted` for it, and no
   `contradiction_acknowledged` with `keep_both` for it, in `audit_log`.

Then `supersedeMemory(by: 'contradiction_audit', alertId)` and every unacknowledged alert of that pair is marked
`acknowledged_action = 'keep_a'|'keep_b'` (values the CHECK already allows, `db.mjs:531-545`). Everything else stays for
a person. Pairs settled by a person (rule 4) are skipped **before** the LLM call, and their open alerts acknowledged
`keep_both` — so a revert is final and stops costing calls.

Mode `contradiction.auto_resolve.mode`: `off` | `shadow` (default) | `apply`. Shadow writes
`contradiction_auto_resolve_shadow` {alert_id, replaced_id, replacement_id, direction} and changes no `memories` row.
`apply` is capped at `max_per_run` (default 100) supersessions; the rest wait for next week. The cap bounds how much of
the stable section one run can change, since 730 of the involved rows are rules.

Existing backlog: no backfill command. Alerts older than 30 days are re-sent with the new prompt on the next weekly run;
the rest within 5 weeks. Pending count and list keep only alerts whose both sides are injectable, one per pair.

Rejected: pure newer-wins by code (the sample shows complementary pairs it would wrongly retire; the source gate cannot tell
them apart here); an extra LLM call per pair (the batch call already exists); leaving it all to a person (0 of 1,198 handled
in 6 weeks); new relation columns (a migration takes memory off for every session until `admin migrate`, and the
daemon will not restart onto it (#581) — and `superseded_by` already carries the relation).

## 4. Q4 — Measuring it with the eval corpus (`.wt-ccmem-eval`, spec 2026-12-02)

The bundle carries the whole snapshot with real `status`/`superseded_by` (eval spec §2), so this is a replay:

- **Arm S** = arm A (`"and"`) on a copy of `snapshot.db` after: running the new audit prompt once over its live alert pairs
  (calls = ⌈pairs/30⌉, printed before running; cost = sum of reported `total_cost_usd`), then `supersedeMemory` for every
  pair that passes §3 (no cap).
- **Exposure** (code, needs no labels): cases whose top-6 hold both rows of one live alert pair; S must reduce it.
- **Recall@6, paired S − A**: lower 95 % bootstrap bound ≥ −0.02 (same method, seed recorded). Rows S surfaces that are not
  in the pool are judged with the same rubric into `labels-gap1.jsonl`, hashed into the report like `overrides.jsonl`;
  any left unjudged are printed as a count, not counted irrelevant.
- **Lost facts**: judged-relevant rows that S retired while their replacement is not in S's top-6 — listed per case.
- Rule: exposure ↓ and recall bound holds ⇒ `apply` qualifies; else stay `shadow`. Verdict printed by code.

## 5. Acceptance criteria (each red under the named mutation; fixtures under `CCMEM_DATA_ROOT` temp dirs)

| # | Criterion | Mutation that turns it red |
|---|---|---|
| 1 | After `supersede A B`, retrieval for A's own text returns B and not A; `injection_cache` member_ids omit A | drop the `status` write in `supersedeMemory` |
| 2 | Supersede of a non-active A writes nothing: no audit row, B untouched | drop `AND status='active'` from the guarded UPDATE |
| 3 | Cross-project supersede is refused, exit 64, both rows unchanged | delete the scope check |
| 4 | `save --replaces` where the retire fails leaves no `memory_replaced` audit (one transaction) | move the audit write before the guarded UPDATE / outside the transaction |
| 5 | `revert m<A>` restores A to the stable section read through `context-file.mjs`; B stays active | skip `rebuildInjectionCache` in the new branch |
| 6 | `revert` of a merge source with no `memory_replaced` audit is still refused by the new branch; merge revert tests unchanged | drop the audit-match check |
| 7 | Auto-resolver: one fixture per §3 condition (older named replacer; lower-trust newer; pinned older; orca-correction; other scope) ⇒ no supersede | remove that one condition |
| 8 | A pair reverted by a person: next audit run sends it to no LLM call (mock call count) and never re-supersedes it | remove the settled-pair check |
| 9 | `shadow`: `memories` rows byte-identical before/after (`SELECT * ORDER BY id` dump); shadow audits written | call the apply branch in shadow |
| 10 | `apply` with `max_per_run=2` and 3 eligible pairs: exactly 2 superseded, 3rd alert unacknowledged | remove the cap |
| 11 | Pending count = 1 for fixture {one live pair alerted twice, one alert with a dead side} | revert stats query to `acknowledged_at IS NULL` only |
| 12 | `resurrect` keep_a ⇒ loser `status='superseded'`, `superseded_by` = winner, and `revert` restores it | restore the `decay_status='archived'` write |
| 13 | No migration: `git diff --name-only main -- scripts/migrations` prints nothing | add any migration file |

## 6. Out of scope

Hook path: no change (`scripts/handlers/**` untouched; retrieval already filters). Version chains for display
(`ccmem show` listing a row's predecessors) and `--include-superseded` retrieval: not needed to close gap 1; later if asked.

## Revision 1 — review round 1 (2026-12-02, Orca session b1bc857e)

Written by the implementing subagent of Orca session b1bc857e against ccmem `772ee44`, answering the independent review
round 1 (scratchpad `reviews/review-gap1.md`). The text above is kept as written; where it disagrees with this section,
this section wins.

Human ruling recorded this session (relayed by the Orca session): the agent may switch the resolver from `shadow` to
`apply` once the code-decided criterion (R1.8) passes — the switch is a config value and reversible. This session ships
`shadow` and does not touch production config.

### R1.1 (MUST 1) Direction and landing are split

The weekly audit only **classifies**: each new alert's `evidence` JSON gains `direction` next to `llm_reason`. A separate
pure-code resolver, `resolveContradictions(db, cfg)` (`scripts/lib/contradiction-resolve.mjs`), runs at the end of every
`contradiction_audit` run, after the LLM pass. It scans **all** unacknowledged alerts that carry a direction, one decision
per unordered pair (the newest alert of the pair that carries a direction), applies the gates and the cap, and either
writes the shadow record or supersedes. Consequences: a pair cut by `max_per_run` is taken by the next run, not 30 days
later; switching `shadow` → `apply` acts on every already-classified pair at the next run; §4/R1.8 reuse the stored
directions with no new LLM call. Unknown `mode` values are treated as `off`.

### R1.2 (MUST 2) The model's direction is the risk, so it gets the full text and a measured gate

(a) The prompt sends each content up to 1,000 characters (was 200) plus each row's creation date. Batch size stays 30.
(b) The apply criterion is no longer the recall-only replay of §4. It is R1.8: an independent judge labels a sample of
shadow decisions and code decides. §4's replay stays as an optional exposure measurement, not the gate.
(c) A pair is auto-resolved only if both rows have the **same type** and that type is not `episode`.
Also: a missing or unknown `direction` is parsed as `conflict` (never as a replacer).

### R1.3 (MUST 3) A person's ruling survives alert deletion

`contradiction_acknowledged` audits now carry both memory ids in `affected_ids` and `details` {alert_id, alert_ids,
action, by, mem_id_a, mem_id_b}; `by` is `person` (resurrect) or `contradiction_audit` (resolver). "Settled by a person"
(§3 rule 4) is read from `audit_log` only — `memory_replacement_reverted` for the pair, or `contradiction_acknowledged`
with `keep_both` and `by` ≠ `contradiction_audit` — so the 60-day alert deletion does not erase it. 0 acknowledgements
exist in production today, so no backfill.

### R1.4 (MUST 4) `save --replaces` checks scope before it inserts

The scope rule (one rule, in `supersede.mjs`, used by every caller): same scope and same `project_key`, **or** the
replacement is global and the replaced row is project-scoped. Refused: project replacing global, and cross-project.
`save --replaces` applies it before `insertMemory`, so a refused save leaves no orphan row (criterion R1.9 #14).

### R1.5 (MUST 5) Gates are re-read inside the write transaction

The resolver opens `BEGIN IMMEDIATE` per pair, re-reads both rows and the person-settled audit inside it, evaluates
every gate there, and only then calls the in-transaction supersede. `supersedeMemory` itself has no JS precheck of the
old row's status: the guarded `UPDATE … AND status='active'` is the only status check.

### R1.6 SUGGEST decisions

- **6 adopted.** The replacement must be injectable (`injectableWhere`), not merely active. The revert branch reports
  the restored row's `decay_status` and says "restored, but not injectable (decay_status=…)" when expiry archived it.
- **7 adopted for export and list**, narrowed for the rest. `ccmem export` and `ccmem list` (no query) now filter
  `status = 'active'`, so an export→import round trip no longer revives a superseded row. `security-audit.mjs` and
  `revalidation.mjs` read superseded rows but inject nothing; out of scope. The claim in §1 is narrowed to: every path
  that injects or retrieves filters superseded rows.
- **8 adopted.** `resurrect --contradictions` lists only alerts whose both sides are injectable (one per pair, as the
  stats count), and a refused supersede is reported as `skip`, not thrown. The merge branch (`resurrect.mjs`, writes no
  `superseded_by`) is **out of scope**: it is a two-parent merge, not a one-to-one replacement, and `revert` already
  refuses it.
- **9 adopted.** Every acknowledgement maps keep_a/keep_b to each alert's own a/b orientation, and acknowledges all
  open alerts of the pair at once.
- **10 adopted.** Criteria rewritten in R1.9.
- **11 adopted as a statement, no code.** Steady state: pairs the model calls `conflict` (and any gated-out pair) keep
  being re-detected every 30 days at one LLM batch slot each, and alerts are deleted at 60 days, so about two open alerts
  per such pair remain for a person; the pending count (one per live pair) is the drain measure:
  `ccmem stats --json` → `security.contradictions_pending`. `compatible` verdicts are not acknowledged by code.
- **Dropped from the design:** the new verb `ccmem supersede <old> <new>`. `save --replaces` (new row) and
  `resurrect --contradictions` (alerted pair) already cover a person's paths; gap 1 does not need a third.

### R1.7 Shadow mode, exactly

Per run, per eligible pair, at most one `contradiction_auto_resolve_shadow` audit ever (skipped if one already names the
same replaced/replacement pair): `affected_ids` [replaced, replacement], details {alert_id, replaced_id, replacement_id,
direction}. No `memories` row and no alert is changed. The run's `contradiction_audit_run` audit gains
`auto_resolve` {mode, considered, eligible, shadowed, superseded, capped, skipped: {gate → count}}.

### R1.8 The apply criterion (decided by code)

`node --experimental-sqlite scripts/analysis/supersession-verdict.mjs --db <db> --dump > decisions.jsonl` prints every
shadow decision with both contents (read-only open). An independent judge (not the author of this code) labels a
uniformly random sample into `labels.jsonl`, one `{alert_id, label}` per line, `label` ∈ `correct` (same subject, the
replacement is the current statement and carries everything still true in the replaced row) | `wrong` (different
subject, or the older row is the current one) | `lost` (same subject, but the replaced row holds a still-true fact the
replacement lacks). Then `… --db <db> --labels labels.jsonl` prints the verdict and exits **0 only if**: every label names
a shadow decision in the db, n ≥ 40, `lost` = 0, and `correct` / n ≥ 0.95; exit 1 otherwise, 2 on bad input. Exit 0 ⇒ the
agent may set `contradiction.auto_resolve.mode` to `apply` (back up `config.json` first, per ccmem Rule 13).

### R1.9 Acceptance criteria (replaces §5)

| # | Criterion | Mutation that turns it red |
|---|---|---|
| 1 | After `supersedeMemory(A→B)`, `injection_cache` member_ids omit A and retrieval for A's text returns B not A | drop the `status` write |
| 2 | Supersede of a non-active A writes nothing (no audit; B untouched) | drop `AND status='active'` |
| 3 | Cross-project and project→global supersede refused; global→project allowed | delete the scope check |
| 4 | An audit-write failure inside supersede (test trigger) leaves A active | drop the transaction |
| 5 | `revert mA` restores A into the stable section; B stays active; `memory_replacement_reverted` written | skip `rebuildInjectionCache` in the new branch |
| 6 | `revert` of a merge source (superseded, no `memory_replaced` audit) is refused | drop the audit-match check |
| 7 | Resolver: one fixture per gate (older named replacer; lower-trust newer; pinned older; orca-correction older; non-injectable side; other scope; different types; episode; missing direction ⇒ conflict) ⇒ no supersede | remove that one gate |
| 8 | A person-reverted pair: next audit run makes 0 LLM calls for it and the resolver never re-supersedes it, also after its alerts are deleted | remove the settled-pair check |
| 9 | `shadow`: `memories` dump byte-identical before/after; one shadow audit per pair across two runs | call the apply branch in shadow / drop the shadow dedupe |
| 10 | `apply`, `max_per_run=2`, 3 eligible pairs: 2 superseded; a second run (no LLM) supersedes the 3rd | remove the cap / scan only this run's alerts |
| 11 | Pending count = 1 for {one live pair alerted twice, one alert with a dead side} | revert stats query to `acknowledged_at IS NULL` only |
| 12 | `resurrect` keep_a ⇒ loser `superseded`, `superseded_by` = winner, all alerts of the pair acknowledged per orientation, `revert` restores it | restore the `decay_status='archived'` write |
| 13 | Reversed duplicate alert acknowledged `keep_b` when the same winner is `keep_a` in the other | use the decided alert's action for all |
| 14 | `save --replaces` across projects: exit 64 and no new row | remove the pre-insert scope check |
| 15 | Audit prompt carries > 200 chars of content and created dates; direction lands in `evidence` | slice back to 200 |
| 16 | `export` and `list` omit superseded rows | remove the `status` filter |
| 17 | Verdict: 39 correct ⇒ 1; 40 correct ⇒ 0; 40 with one `lost` ⇒ 1; unknown alert id ⇒ 2 | change a threshold |
| 18 | No migration: `git diff --name-only main -- scripts/migrations scripts/lib/db.mjs` prints nothing | add any migration file |
