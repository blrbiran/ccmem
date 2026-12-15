# Evidence to Recall Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** Qualify a closed evidence window, revision-safe replacement and next recall, and compare the actual consumption paths before any default ranking or writing change.

**Architecture:** Keep an isolated qualification adapter at the existing offline eval entry. Bind source before processing, reuse the ordinary synchronous row insert and fenced replacement, then observe the existing hook and ranked export. Use the existing Orca bundle consumer in the paired evidence.

**Tech Stack:** Node 22/24, SQLite, existing ccmem CLI, Orca TS consumer, optional isolated real Pi.

**Spec:** `docs/superpowers/specs/2026-12-16-evidence-to-recall-design.md`, independent review disposition controls.

## Global Constraints

No provider access in either offline path. No production database, config, writer, added migration, default ranking change, or frozen envelope and pin change. Only the named default creation-time defect changes production defaults. Protect contents of private artifacts. Baseline, candidate and merged revisions are separate evidence.

## Review Focus

- A future or exact-expiry row remains physically present during recall; Task 1 checks both bounds on both readers and checks old `0.7` separately.
- A different source/revision or same-length consumed prefix rewrite cannot move a cursor; Task 2 checks both from another connection.
- An incomplete final line including a split UTF-8 character is never consumed before LF; Task 2 checks resumed append.
- Owner turnover or receipt failure after the SQL effect leaves a single valid current row; Task 2 observes DB and audit from another connection and retries.
- Main hook lexical selection, full Orca baseline, ranked bundle, off-topic output and named refusal are distinct; Task 3 exercises the real consumers, separate from a provider arm.

### Task 1: Current at the declared instant

**Files:** `scripts/lib/{injectable,retrieval}.mjs`, `scripts/lib/cmd/export.mjs`, `tests/integration/run-memory-export.test.mjs`.

**Interfaces:** `currentVisibleMemoryWhere(alias)` is SQL with parameters `(projectKey, asOf, asOf)`. It qualifies the exact scope, active/probation, created <= instant, expired > instant. It leaves ranking, caps and tags at their callers.

- [ ] Add a red fixed-asOf test of `cmdRunMemoryExport` and `cmdTaskMemoryExport` with the same exact identifier across earlier, equal, future, expiry-equal and superseded rows. Expect `[earlier, equal]` in both, with a project correction included. Prove the legacy `cmdExport` continues seeing those dates.
- [ ] Run `sh scripts/run-tests.sh tests/integration/run-memory-export.test.mjs`. See the future row in the default arm.
- [ ] Use the shared predicate in both reads. Re-run the export/applicable/eval integration tests under Node 22 and 24 using the repository runner.

### Task 2: Bounded closed evidence qualification

**Files:** `scripts/analysis/{lexical-fixture,lifecycle-fixture}.mjs`, `scripts/lib/cmd/save.mjs` and its synchronous row insertion module, `tests/integration/eval-lifecycle.test.mjs`.

**Interfaces:** `ccmem eval replay --bundle <file> --json` accepts `ccmem-lifecycle-fixture-v1` after ordinary strict input reading. A case declares synthetic stream project/session/generation, records with one fact per upsert and explicit prior source revision, a query, and per-stage independently expected text/record IDs. `openLifecycleReplica` owns a private SQLite/transcript and exposes a single synchronous consume operation scoped to that known identity; fixture/controller methods are confined to the eval adapter. Both live and fixture saves use the same prepared-row SQL. The fixture never opens ambient config or data.

- [ ] Add an end-to-end CLI red: an unrelated beginning and ending plus mid-source assertion and correction, both real ordered effects from an empty replica. Ranked and interactive selection return A then B, policy-visible history counts remain stable across a same-source replay and wrong-scope/off-topic cases stay empty.
- [ ] Run the exec fixture; old CLI refuses the version. Implement validated bounded ordinary and lifecycle dispatch, reader and synchronous transaction, with sole current ID from history joined to active memories within project/fact, version and CAS validated, and atomic receipt. Keep prior lexical JSON and exit semantics. Cross-platform modes are private.
- [ ] Add runnable negative witnesses for changed prior bytes, mismatched source/generation, invalid UTF-8 and LF split, B before A, receipt collision, stale owner, and scope, plus an SQLite trigger failing receipt after the effect. Check both readers using a second DB connection. Mechanically mutate each critical guard in a local clone and verify the intended red.
- [ ] Run full existing lexical replay, scoped recall, owner and save regressions alongside the new CLI and transaction integration tests on two Node versions.

### Task 3: Paired consumer evidence

**Files:** Reuse `scripts/analysis/lexical-fixture.mjs` and Orca `src/memory/bundle.ts`; add a repository-owned synthetic acceptance witness only if needed to reproduce the pair, with private case inputs/evidence kept in this plan workspace.

- [ ] Prepare actual CLI and prompt hook on a private data root. Freeze an input snapshot and independently label required/forbidden/no-match entries before selection. Include natural paraphrase and short Han limitations, explicit issue/error target, scope and current revision. Run interactive default lexical vs replacement and actual `produceMemoryBundle` default vs ranked by toggling only the pertinent setting. Record stable delivery separately, compare per consumer and report empty vs unavailable separately. Prove deterministic verdict repeat, immutable old bundle sha, and store readback; record timings separately. Avoid private data or paid calls in this witness.
- [ ] Follow evidence on a specific recall defect only if it warrants a new small isolated RED/GREEN change using the existing selector. Otherwise document the diagnosed deficiency and explicit re-open condition. Keep default, migration and wire boundaries.

### Task 4: Real-host qualification where admitted

**Files:** Private evidence only. Prefer Pi 1.7.0 and a known local Linux image if their runtime and input packaging can be verified.

- [ ] Prove descendant allowed local TCP, denied other endpoints/host data, and no ambient credentials. Then drive actual interactive mode against a synthetic streaming endpoint. Verify off and stock file route including the real tool-result correlation in the next request. If any condition does not pass, stop this arm and retain its failure. Cache arms require genuine comparable counters and the stated matching conditions; a synthetic endpoint provides placement proof only.

### Final gate

- [ ] Review the complete branch independently, act on verified Critical/Important findings and re-run witnesses. Run candidate and actual merged isolated `npm test -- --test-concurrency=1 --test-reporter=spec` under Node 24 using the existing repository runner. Run targeted runtime Node 22 and the absolute CLI/Orca pair. Only fast-forward verified work. Update three bounded handoffs; use `ls-remote` as the publication observation.
