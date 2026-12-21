# Memory Consumer Witness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan. Steps use checkbox syntax for tracking.

**Goal:** Repair one stale synthetic acceptance expectation and pin the project-only rule at the actual Orca producer boundary.

**Architecture:** Leave the existing six-case recall probe intact. After it, add a pinned and query-matching global row to the generated fixture and compare the actual ccmem export to the Orca-produced bundle in both arms.

**Tech Stack:** Node with `node:sqlite`, Orca's existing `tsx`, ccmem's real CLI, and a synthetic SQLite fixture.

**Spec:** `docs/superpowers/specs/2026-12-22-consumer-faithful-replay-design.md`, Independent review disposition only.

**Basis:** 2026-12-22 · session `1222-feedback` · ccmem local base `ee1de8341` and Orca source `fbd66039e`.

## Global constraints

- Modify only the acceptance witness and its design/plan; no production logic, main integration, installed products, private corpus, provider calls, or default change.
- Run the tracked acceptance script directly from an Orca dependency workspace with the absolute path to the ccmem candidate and the exact Orca source tree. Capture the complete output and exit status.

## Review focus

- An unrelated ranked goal is a successful `none-selected`, not an unavailable or unnamed empty result.
- A global, pinned correction is present in both legal wire responses, yet absent from both actual delivered bundles; a project row still arrives and ranked export stays under the six-row cap.
- The actual reads leave the fixture DB unchanged; existing exact/late/off-topic/short-Han/unavailable observations still run.

### Task 1: Qualify the acceptance witness

**File:** Modify `scripts/acceptance/memory-consumer-pair.mjs` only.

- [x] From the existing Orca dependency workspace, run `node --import tsx "$CCMEM_CANDIDATE/scripts/acceptance/memory-consumer-pair.mjs" "$CCMEM_CANDIDATE" "$ORCA_SOURCE"` with absolute roots. Confirm the existing unrelated ranked assertion reports actual `{bundle:null,none:'none-selected'}` versus expected `{bundle:null}`.
- [x] Correct only that expectation. Re-run the same command to confirm six existing cases execute before adding a new fixture assertion.
- [x] After the six-case comparisons, add one active, pinned global correction with ID `8`, no project key, and the existing exact cue `SHELF_ORDER_821`. Invoke the real ccmem CLI in each arm; assert that both wire responses contain IDs `1` and `8` and ranked contains no more than six rows. Call `pack` for the same goal: assert delivered IDs `[1,3,7]` (default) and `[1]` (ranked), and that bytes remained unchanged after the reads. Include the export-versus-delivery IDs in the JSON result.
- [x] To verify sensitivity, bypass the project scope predicate one arm at a time in an independent local Orca clone (not either working tree). In each run the corresponding delivered-ID assertion must fail for the injected global ID. Restore the clone and verify zero unstaged/staged diff bytes. Re-run green against the original checkout, and run the isolated ccmem replay integration file as a regression check if feasible. Report any larger suite not run.
