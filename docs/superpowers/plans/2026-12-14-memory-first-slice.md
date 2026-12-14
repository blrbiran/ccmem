# Memory first slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver an offline fixture oracle, a conservative query-input improvement, and expiry-qualified memory for newly started Orca runs.

**Architecture:** One ccmem retrieval kernel, private in-memory SQLite replay, and one versioned export for run delivery. Keep default injection, existing export, and ccloop wire unchanged.

**Tech Stack:** Node 22/24, node:sqlite, node:test, TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-intent-and-memory-replay-design.md`, independent review disposition controls. Session `fe392bdd`.

## Global Constraints

No live install, real data mutation, corpus upload, production migration or additional provider invocation. Public fixtures contain only invented data. Candidate qualification before FF; actual merged gate separately. Negative criteria must fail before the fix (or in a clone mutation for existing behavior).

## Review Focus

Inherited data root and provider settings; validation before DB creation; lookahead using the fixture clock; gold labels influencing candidate generation; old reader ignoring a new flag; expiry at exactly the instant; unverified transcript visibility; tail terms behind lexical caps.

### Task 1: Fresh Orca bundle (independent of retrieval)

**Files:** ccmem `scripts/lib/cmd/export.mjs`, `scripts/cli.mjs`, `tests/integration/run-memory-export.test.mjs`; Orca `src/memory/{ccmemExport,bundle}.ts`, `tests/memory/bundle.test.ts`. Keep ordinary readers untouched.

**Interfaces:** `cmdRunMemoryExport(db,{projectKey, asOf=Date.now()})` returns `{version:'orca-run-memory-v1',project_key,exported_at,memories}`. `parseCcmemRunExport(stdout)` validates distinct version, closed rows and project scope. `produceMemoryBundle` requests only `export --json --current-for-run`; old format or failure returns `{bundle:null,error}`.

- [ ] Add real CLI test (private existing store, current/expired/other-project/inactive, date boundary using direct query and explicit fixed time); add Orca old-version refusal and qualify argv in the existing positive fixture while retaining IDs/hash. Run tests on old code and witness expired or legacy slip through.
- [ ] Add single physically read-only query with established row projection, status, literal `expires_at > asOf`, explicit cwd scope, deterministic rows. Do not pass through generic open/migration code. Parse strict response and retain existing Orca selection/render and soft failure.
- [ ] Run focused tests, cross-repo proof using real ccmem CLI, mutation removing expiry and mutation accepting legacy, then appropriate full ccmem / affected Orca gates. Add docs and commit after independent review.

### Task 2: Offline lexical oracle for testers

**Files:** `scripts/analysis/retrieval-eval.mjs`/a local fixture helper, `scripts/lib/retrieval.mjs`, `scripts/cli.mjs`, `tests/integration/eval-replay.test.mjs`, `docs/operations.md`; pure invented `ccmem-evals` fixture and README, no second runner.

**Interfaces:** `ccmem eval replay --bundle PATH --json`. Lexical fixture `{version:'ccmem-lexical-fixture-v1', asOf, memories:[{id,content,projectKey?,createdAt?,expiresAt?}], cases:[{id,prompt,projectKey,required?,forbidden?,empty?}]}`; missing/forbidden returns exit 1; invalid shape/refs/clock exit 2. Output versioned JSON includes returned, missing and unexpected source IDs. Reuse production `retrieveMemories` with `{forceLexical:true,relevanceFloor:true}` that exits before provider work. Explicit no-relevant case uses `empty:true`.

- [ ] Real CLI fixtures test exact cutoff, other-project exclusion, empty case and hidden answer leakage (an intentionally wrong required ID must fail rather than influence the result). Sentinel overrides point at private files; no mutation on valid or invalid input. Run new command test red.
- [ ] Strict validation using Node, no arbitrary provider/config fields. Use in-memory real schema and an as-of-projected seed; do not import transcripts or database snapshots. Use current lexical kernel with fixed time-independent seeded rows. Keep old vector command unchanged and report its independently observed signature limitation.
- [ ] Run both Node versions with isolated test runner. Add pure fixture/README separately and run exact command against it; no push of its repository. Record isolated test and build identities.

### Task 3: First conservative intent input

**Files:** pure `scripts/lib/recall-intent.mjs`; `scripts/handlers/prompt-submit.mjs`, `scripts/lib/config.mjs`, `config.default.json` if needed; eval fixture reader and `tests/integration/{eval-replay,prompt-submit-retrieval}.test.mjs`.

**Interfaces:** `planRecallIntent(prompt,{priorPrompt})` returns a bounded lexical alternative or null; exact self-contained continuation only if an explicit bound prior prompt is supplied by fixture. Live hook under `config.retrieval.intent.enabled === true` supplies no transcript or prior; it can try safe tail before existing prompt solely on a long prompt with a bounded substantive final line. A lexical no-hit falls back to exactly the previous prompt path; no new text is sent externally. Default false.

- [ ] Freeze positive continuation fixture, a short explicit task-switch, late identifier after an exhausted head, and no-tail/unrelated checks. Run old code red. Production red/green is on the actual prompt hook with an isolated cwd and stable=false fixture contents, not on prompt formatting.
- [ ] Implement one bounded planner for fixture and opt-in hook. Enable lexical gate for the new path; prove no provider lookup using inherited-provider sentinels. Keep current generation of additionalContext and context file. Do not read unverified transcript. Document production continuation deferral and why.
- [ ] Run focused and normative gates; inspect zero-network and no-persistence boundaries; record scope. Independent code review, FF and merged gates, then roll handoffs and current remote checks.
