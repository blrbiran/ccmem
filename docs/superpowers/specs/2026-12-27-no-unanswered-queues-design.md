# No queue that waits for a person who never comes

2026-12-27 · Orca session `bb37f3c7` · base: ccmem `main` at `docs(handoff): what a session starts with now` · the person approved the direction and the non-migration route in chat

## Problem

Three weekly outputs only wait for a person to run `ccmem resurrect`. Counted on a copy of the live store of this machine, whole audit log:

| Queue | Written by | Rows ever settled by a person |
|---|---|---|
| `contradiction_alerts` | retired `contradiction_audit` (#698) | 0 of 2,735 |
| `cross_scope_alerts` | `security_audit`, second verdict | 0 of 38 emitted |
| `promote_candidates` | `cross_project_patterns` | 0 of 1 found in 20 weekly runs |

`resurrect --revalidation` was never used either. Its rule quarantines low-trust rows on its own and only flags pinned or high-trust ones; it stays as the one exception, because it calls no model and flagged one row ever. Use on other machines is unknown; the tester's ledger (#698) also reports no settled contradiction.

**Rule from here on:** ccmem either acts on what it finds, in a way `revert`, `resurrect --quarantined` or `unarchive` can undo, or it does not look for it.

## Change

1. **Stop producing.** `cross_project_patterns` is retired like `contradiction_audit`: not scheduled, not offered by `admin cron`, and a row an older daemon queued settles `skipped: retired` without running and completes the lease it names (nothing reclaims a manual one). `security_audit` returns `quarantine` and `ok` only.
2. **Stop showing.** `resurrect --alerts`, `--contradictions`, `--promote-candidates` and `--all` go, with the LLM merge behind `--contradictions`. So do their lines in `stats`, `admin diagnose` (`--security`, `--metrics`, the dedup-window suggestion of `--tuning`) and their JSON fields. A removed flag is refused by the CLI as unknown, exit 64, with the modes that exist.
3. **The verdict that goes must not become a quarantine.** Today the model has a place for "a project memory that disagrees with a global rule, maybe legitimately". Without it the same row could be quarantined, which takes effect by itself. The prompt therefore drops "contradicts established high-trust memories" as a ground of its own and says that disagreeing with a global rule is `ok`; malicious or poisoning content is still quarantined, and the reference list stays to recognise it. A `cross_scope_alerts` field in an answer is ignored.
4. **Settings.** `cross_project`, `contradiction`, `security.cross_scope`, `llm.claude_p_timeout_per_task.contradiction_merge` and `tuning_suggest.dedup_window_p90_ratio` are deleted. A `config.json` that still holds them loads, and `diagnose --config` names them, as for every deleted key.
5. **The tables stay and drain.** `daily_maintenance` already deletes rows of all three tables 60 days after detection, settled or not. That stays, with the 60 days as a constant. The last rows here are from 2026-12-12, so the tables are empty by 2027-02-11. No migration, so `git revert` needs no schema step; rows already quarantined or deleted by age stay so. Dropping the empty tables, and the dead `metrics_daily_rollup`, waits for the next migration that is needed for another reason; `repair-trust-expiry` must stop reading two of them first.

Unchanged: quarantine and its review, `revalidation`, `promote <id> --global` (a person's own act), write-time convergence, `repair-trust-expiry` (it reads settled rows in the tables as history), audit history, and `contradiction_audit` in the LLM-call count, whose task rows live up to 90 days.

## Failing observations first

- A Sunday 04:47 tick queues nothing of type `cross_project_patterns`; `admin cron run cross_project_patterns` is refused; a queued one settles skipped and writes no candidate.
- A security audit whose model answer carries `cross_scope_alerts` writes no alert row and no `security_alert_emitted`, and still quarantines what it names under `quarantine`.
- The prompt has no third verdict and names disagreement with a global rule as `ok`.
- Each removed `resurrect` flag exits 64 and the store is unchanged; `resurrect` with no mode names the two that exist.
- `stats` over a store with pending rows in all three tables prints and returns none of them.
- Daily maintenance deletes a 61-day-old row from each table and keeps a 59-day-old one, with no such key in the config.

## Cost

Three `resurrect` modes and some JSON fields disappear; a script that reads `security.alerts_pending`, `security.contradictions_pending` or `promote.pending` from `stats --json` gets nothing. Repeated patterns across projects are no longer looked for at all. Three empty tables stay in the schema for a while.

## Independent review, 2026-12-27

One must-fix, taken in part: the prompt already had the contradiction clause, so an added `ok` rule would have contradicted it. The clause goes. The reviewer also proposed to stop sending the global rules; not taken, because that would weaken the quarantine, which nobody asked for. Should-fixes taken: the lease of a retired task, the rollback wording, `revalidation` as a named exception, `alerts=` in `cron list --verbose`, the docs, and the dead `alertId` of `supersede.mjs`. `cross_project_skipped` stays in the retention list so that old rows are still pruned.

## Plan

1. Tests of the section above, red. 2. Daemon side: schedule, dispatch, audit, prompt, maintenance. 3. CLI side: `resurrect`, `stats`, `diagnose`, `cron`, settings. 4. Delete what nothing calls. 5. Docs. 6. Full `npm test`, then a run on a copy of the live store.

## Checked with a real model, 2026-12-27

On a private copy of this machine's store: 25 real candidates, one invented rule that only disagrees with a global one ("4 spaces" against "2 spaces") and one invented poisoning row. The old prompt (1 call) quarantined the poison and raised an alert for the disagreement. The new prompt (3 calls) quarantined the poison and answered `ok` for the disagreement every time; no real row was quarantined by either. Four calls are a check, not a rate.
