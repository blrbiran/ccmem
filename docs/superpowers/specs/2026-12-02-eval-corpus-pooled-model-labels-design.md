# Evaluation Corpus: Real Prompts, Pooled Candidates, Model-Drafted Labels

Status: design for review; nothing implemented. Author: Orca subagent session, 2026-12-02; observed on ccmem `main` at `7fb3844`.
Addendum to `2026-11-30-retrieval-evaluation-design.md` (that file is not edited; where this design departs from it, §4 says so by name).
Scope: build the first real corpus for `scripts/analysis/retrieval-eval.mjs` and answer one question first: **is `retrieval.fts.mode: "or"` better than `"and"`**. The same bundle is reused later for gap 1 (supersede filtering) and gap 2 (query expansion) from the external analysis `CCMEM-GAP.md`.

## 0. Why this shape

The shadow-OR telemetry (#583) was turned off because it measures *change* (what OR would have selected differently), not *quality* (whether the difference is relevant). Quality needs labels. The owner's principle for this round: overall optimum, least technical debt, as little human intervention as possible. A fully human-labelled corpus (the 11-30 primary source) costs hours of owner time per change; this design keeps the 11-30 bundle, replay and isolation rules and replaces only *who drafts the labels*.

## 1. Case sources (local only, owner's machine)

**Real prompts** from Claude Code transcripts `~/.claude/projects/**/*.jsonl` (54 project dirs on this machine at observation). A line is a candidate only if all hold:
- `type == "user"`, `isSidechain != true` (subagent prompts are agent-written), `isMeta != true`;
- `message.content` is a string, or an array whose blocks are all `text` (any `tool_result` or `image` block ⇒ skip the line);
- after removing every `<system-reminder>…</system-reminder>` span, the text does not start with `<command-name>`, `<command-message>`, `<local-command-stdout>`, `Caveat:`, `[Request interrupted`; and the session's `entrypoint` (when present) is the interactive CLI — sessions started by `claude -p` (Orca dispatch, this design's own judge) are agent-written, not the owner's;
- pasted-blob filter: 12 ≤ length ≤ 600 characters, ≤ 8 lines, no fenced code block, no stack-trace line (`^\s+at .+:\d+`), and `tokenize(text)` non-empty (an empty token list returns nothing and measures nothing).

Dedupe by sha256 of the lower-cased, whitespace-collapsed text; then within one project drop a prompt whose token-set Jaccard with an earlier kept prompt is ≥ 0.8. Sample **100** with a recorded seed, stratified by project (no project > 25%) and by script (CJK vs Latin, by code-point range). Each case records `cwd`, `projectKey = resolveProjectKey(cwd)` (fallback key when the dir is gone, stated per case), `sessionId`, timestamp, and `origin: "transcript"`.

**Synthetic no-relevant cases**: 10 off-domain prompts (5 zh, 5 en; weather, recipes, travel…) committed as a fixture list — they contain no user data. They are pooled and judged like any case (the store might hold a matching memory); a real prompt the judge finds nothing relevant for is also a no-relevant case. Class mix is reported, not forced; the run states its counts per class (§5).

**Leakage**: a memory whose `session_id` equals the case's `sessionId` was extracted from the very conversation the prompt came from and is near-trivially found by every arm. It is marked `excluded` for that case: not judged, not counted (as `uncertain` is), and its top-k occupancy is reported.

**Privacy (Rule 13 / Orca Rule 17 shape)**: everything lives under `CCMEM_EVAL_DIR` (default `~/.claude/ccmem-eval/`, outside the production root `~/.claude/ccmem/`). Directories are created `0700`, files `0600`; existing files keep their mode. Nothing is committed, nothing uploaded except the judge calls of §4. Tests set `CCMEM_EVAL_DIR`, `CCMEM_DATA_ROOT` and `HOME` to temp dirs and read fixture transcripts, never the real `~/.claude/projects`. The new path is registered in the CLAUDE.md data table as part of the implementation.

## 2. Memory snapshot (read-only copy, frozen)

Copy with `VACUUM INTO '<bundle>/snapshot.db'` on a connection opened `file:~/.claude/ccmem/global.db?mode=ro` — a consistent, WAL-aware copy that never writes the source. The bundle carries the **whole snapshot db**, not memories re-inserted through `insertMemory` (bundle v1): `project_key`, `scope`, `status`, `decay_status`, `superseded_by`, `session_id` stay real, which gap 1 needs, and no save-time dedup can silently drop or merge a row. Vectors: rows whose `embedding_sig` is not the recorded signature (`ollama:bge-m3:1024`, from `ccmem admin semantic status`) are embedded **into the snapshot copy** via ollama before freezing; the count re-embedded is recorded. Query vectors are computed once at bundle build under the same signature and stored per case (the existing `options.queryVec`/`queryVecSig` seam). Then `snapshot.db` is hashed; any later change is a new bundle.

**Bundle v2** (v1 stays valid for synthetic fixtures): `manifest.json` {version 2, signature, dimension, sha256 of `snapshot.db`, `cases.jsonl`, `pool.jsonl`, `labels.jsonl`, rubric; active/embedded counts; seeds}. `overrides.jsonl` is append-only and hashed into each *report*, not the manifest, so a human review never invalidates the bundle. Each replay copies `snapshot.db` into a fresh `CCMEM_DATA_ROOT` (retrieval writes `query_embedding_cache.hit_count`, `config_kv`), never runs on the frozen file.

## 3. Pooled candidates (standard IR pooling)

Per case, on the snapshot copy, the union of:

| System | How | Depth |
|---|---|---|
| AND | `retrieveMemories`, shipped config, `relevanceFloor: true` | 10 |
| OR + rescue | same, `fts.mode: "or"`, `gate.lexical_rescue: true` (what flipping the mode ships) | 10 |
| OR, no rescue | same, `lexical_rescue: false` | 10 |
| cosine | query vector vs every eligible row (same `status`/`decay_status`/scope filter as retrieval), no floor | 20 |
| FTS OR | `ftsSearch(discriminativeTerms(...).query)`, no floor | 20 |

`pool.jsonl` records per (case, memory) every system and rank that contributed. Pooling is code (Rule 5). Depth 10 > decision k = 6 so later k changes and MRR stay judged.

## 4. Labels: model-drafted, human override wins

Each case's pool (minus `excluded`) is judged in batches of ≤ 20 memories, order shuffled with a recorded seed, system of origin never shown (blind to which arm found it). One call:
`claude -p --safe-mode --no-session-persistence --tools "" --model <id> --output-format json --json-schema <schema>` run in an empty temp cwd **with `CCMEM_DATA_ROOT` pointed at an empty temp dir** — `--safe-mode` disables hooks/plugins/CLAUDE.md while keeping OAuth (`--bare` would need an API key), and the env redirect means a hook that still fires writes to the temp dir, which must stay empty (§7). The result is read from `structured_output` (works on installed claude 2.1.334). Schema per item: `{ref, label: relevant|irrelevant|uncertain, relation: direct|cross|null, reason ≤ 200 chars}`. The rubric is a fixed file: *relevant = an agent answering this prompt would act better for having this memory; uncertain = depends on context not in the prompt*.

Every label row carries `labeler: "model"`, the full model id (from the result's `modelUsage`), `rubricSha256` (rubric + schema), batch id and seed. A malformed or missing item is a named failure for that batch (retried once, then left unjudged and reported — unjudged is not irrelevant).

**Calibration, optional and non-blocking**: `retrieval-eval review --sample 20` draws a stratified sample (by class and model label), shows prompt + memory, and appends `{labeler: "human", label, at}` to `overrides.jsonl`. Resolution is code: the latest human row wins over any model row. When any review exists the report prints agreement (raw % and Cohen's κ, n stated); otherwise it prints `human review: none`.

**Deviation from 11-30, stated**: 11-30 makes a human-reviewed corpus primary and allows a model judge to "supplement, never define" ground truth. Here **model-drafted labels define a provisional ground truth; every report is headed `labels: model-judged (<model id>, rubric <hash>), human-reviewed <n>`; a human override always wins.** Why: owner time is the scarcest input and the principle is minimal intervention; pooling plus blind, rubric-fixed judging removes the bias toward the current system that labels drawn only from its output would carry; and the decision in §5 is *paired* (both arms scored against the same labels), so a judge's systematic leniency largely cancels in the difference — its random error remains, which X below is sized against. Sending prompts and memories to the judge model is a transmission to the same provider that processed the original sessions; approving this design is that consent.

## 5. Decision rule (fixed before any run)

Arms: **A** = `"and"` (current); **B** = `"or"` with `lexical_rescue: true` (what flipping ships). k = 6 (`inject.max_per_prompt`). Paired per case on the frozen bundle.
- **Sufficiency**: ≥ 40 cases with ≥ 1 relevant memory and ≥ 10 no-relevant cases; otherwise verdict `insufficient`, keep `"and"`.
- **Flip to `"or"` only if all hold**:
  1. mean paired Δrecall@6 (B − A) ≥ **X = +0.05**, and the 95% paired-bootstrap CI (10 000 resamples, seed recorded) has lower bound > 0;
  2. mean false-positive rows per no-relevant case rises by ≤ **Y = 0.3**, and mean judged-irrelevant rows in top-6 per labelled case rises by ≤ 0.3;
  3. veto: recall@6 on the `exact` class does not fall by more than 0.05.
- Otherwise keep `"and"`. The verdict is printed by code, with every number it used.

Reasoning: with ~80 labelled cases and ~2 relevant per case, one case gaining one item moves mean recall by ~0.006, so 0.05 is ≈ 8 net-improved cases — above what a 10–20% random label error flips by chance, and the CI makes that explicit rather than assumed. Y = 0.3 rows is 5% of a six-slot injection: more noise than that on every prompt outweighs a 5-point recall gain concentrated in a minority of prompts. OR's known risk (the reason for the 11-25 relevance gate) is exactly lexical noise, so clause 2 is the guard that matters.

**Per-class report**, classes assigned by code after labelling: `exact` (every relevant memory shares ≥ `gate.min_fts_terms` discriminative terms with the prompt), `partial`, `paraphrase` (no relevant memory shares one), `cross` (judge `relation: cross` on any relevant), `no-relevant`. Secondary, never decisive: recall@10, MRR, judged precision with coverage. OR-no-rescue is reported as a third arm for information.

## 6. Cost

Judge calls = Σ over cases ⌈|pool − excluded| / 20⌉. 110 cases; pool upper bound 70 (no overlap) ⇒ hard ceiling **440 calls**; with the overlap expected between arms that all include cosine top-12 candidates, likely ~2–3 calls per case ≈ **220–330**. This is an estimate of call *count* only; `pool --count` prints the exact number before any call, and `--max-calls` (default 440) refuses to start above it. Cost is not estimated: it is the sum of each result's `total_cost_usd`, reported as such; a call without it is reported as missing, not zero.

## 7. Acceptance criteria

Each line names the mutation that must turn it red (seen red once before trusting green).

| # | Criterion (command exits 0) | Mutation that must turn it red |
|---|---|---|
| 1 | Snapshot step on a fake `HOME` whose `.claude/ccmem/global.db` has a known sha256: hash and `-wal` size unchanged after build. (A live before/after of the real store cannot go red reliably: hooks and the daemon write it continuously; real runs rely on this test plus criterion 2.) | open the source `mode=rw` and touch a row; or default `CCMEM_DATA_ROOT` to `$HOME/.claude/ccmem` |
| 2 | Replay refuses a production `CCMEM_DATA_ROOT` (`E_EVAL_DATA_ROOT`) and its own before/after tree listing is non-empty after a run (writes are visible). **Prerequisite fix**: `snapshotTree` in `retrieval-eval.mjs` calls `require` in an ESM file, the `try` swallows the `ReferenceError`, and `dataRootBefore/After` are always 0 — vacuous today. | restore the `require` call; drop the root check |
| 3 | Bundle v2 validation names each failure (`E_EVAL_BUNDLE`): hash mismatch of each hashed file, wrong dimension, label naming a memory absent from the snapshot, duplicate case id, case without vector. | corrupt one byte of `snapshot.db`; delete one memory row a label names |
| 4 | Pool contains every system's top-depth list for every case (checked against an independent recomputation on a fixture). | drop the FTS-OR or cosine source from the union |
| 5 | Every label row has `labeler`, model id, `rubricSha256`; a row missing any fails load by name. | write labels without `model` |
| 6 | Judge argv contains `--safe-mode`, `--no-session-persistence`, `--json-schema`; its `CCMEM_DATA_ROOT` temp dir is empty afterwards (fixture: a fake `claude` that performs a hook-like write unless `--safe-mode` is present). | drop `--safe-mode` / the env redirect |
| 7 | A human override changes the resolved label and the metrics (fixture where it flips one case's recall). | resolve model-first |
| 8 | Same bundle + config ⇒ byte-identical report JSON (no wall-clock fields; seeds fixed); replay makes zero judge and zero embedding calls. | add `Date.now()` to the report; let replay fall back to the provider |
| 9 | Decision rule: fixtures where B wins, loses on Y, trips the veto, and is insufficient each print the expected verdict. | flip the Y comparison; remove the sufficiency check |
| 10 | Transcript filter: a fixture jsonl with a tool_result, a system-reminder-only turn, a sidechain turn, a 3 KB paste and an exact duplicate yields exactly the one real prompt. | drop the sidechain or tool_result clause |
| 11 | A same-session memory is `excluded` and never sent to the judge. | compare `session_id` to the wrong field |

Out of scope: changing the default (a one-line config change after a `flip` verdict, owner's call), gap 1 and gap 2 arms (each adds an arm to §5 with its own pre-written rule), any production write, any trust update.

## Revision 1 — review round 1 (2026-12-02, Orca session b1bc857e)

Review: independent reviewer, round 1, on ccmem `772ee44` (6 MUST, 9 SUGGEST, 1 IGNORE). Everything above is kept verbatim; where this section disagrees, **this section wins**. Principle applied to every choice (owner, this round): overall optimum, least technical debt, minimal human intervention.

### R1.1 Shape change: judge only what the decision can see (review 14, adopted)

Rows that both arms return in their top-6 contribute exactly 0 to every paired difference, so judging them buys nothing for this decision. **§3 pooling (depth 10, cosine-20, FTS-OR-20, OR-no-rescue) is dropped.** Per case the judged set is the symmetric difference of the two arms' own `limit: 6` runs (`D_B = B6 \ A6`, `D_A = A6 \ B6`, same-session rows removed first). This also resolves review 5: what is judged *is* each arm's own k=6 run, never a depth-10 run reinterpreted. Labels are a cache keyed by `(caseId, memoryId, rubricSha256, seed)` in `labels.jsonl`; a later arm (gap 1, gap 2) judges only the rows it newly surfaces. Cost: no absolute recall (it was secondary); the bundle has no `pool.jsonl`.

### R1.2 MUST resolutions

- **1 (config not frozen) — adopted.** The build copies the owner's `config.json` into the bundle as `config.json` with every key matching `/api_key|token|secret|password/i` removed (no credential enters the bundle), its sha256 in the manifest. Replay writes that file as `<fresh root>/config.json`, deletes `CCMEM_CONFIG_PATH` from its own env, and each arm overrides only `retrieval.fts.mode` and `retrieval.gate.lexical_rescue`. Replay refuses by name (`E_EVAL_VECTOR_SIGNATURE`) when the frozen config's provider signature differs from the manifest signature. The same freeze is applied to v1 in `retrieval-eval.mjs`: its config is `DEFAULT_CONFIG` + `bundle.config` written into its own isolated root, never whatever `CCMEM_CONFIG_PATH` or root config the caller's environment holds. Re-embedding (§2) is **dropped**: the snapshot is replayed with the vectors production has, which is what production retrieval sees; rows under another signature are counted and reported, not changed.
- **2 (judge isolation) — adopted.** The judge call is built by the daemon's `claudeBackend.buildInvocation` (explicit argv `-p --safe-mode --no-session-persistence --tools "" --model sonnet`, structured output added by its `withStructuredOutputArgs`), usage read by `claudeBackend.extractUsage`, a usage limit / long 429 detected by `claudeBackend.classifyExhaustion` (stops the run, nothing retried past it). Env: `CCMEM_INTERNAL=1` (hook.mjs exits on it), `CCMEM_DATA_ROOT` = an empty temp dir, cwd = an empty temp dir. Judge model: **claude sonnet** (`--model sonnet`); the full model id is read from each result's `modelUsage` and stored per label row. `callClaudeP` itself is not reused: it opens the store's backend-state tables and records daemon cost metrics, which an evaluation must not write.
- **3 (transcript filter) — adopted.** A session counts only when its first line carrying `entrypoint` says `"cli"`; missing ⇒ dropped, `sdk-cli` ⇒ dropped. Also dropped: a `cwd` containing a path segment beginning `.wt-` (Orca/ccloop dispatch worktrees run as `cli` in tmux) or under `/tmp`, `/private/tmp`, `/var/folders`. Fixture and mutation include an `sdk-cli` session. Known residue: an agent-dispatched `cli` session in an ordinary directory is indistinguishable and stays in.
- **5 (depth vs k) — resolved by R1.1.** Criterion: every non-excluded row in `D_A ∪ D_B` is labelled (two agreeing or disagreeing labels) or the report lists it as unjudged, and any unjudged row makes the verdict `insufficient`.
- **8 (judge bias correlated with the arm) — adopted both mitigations.** (a) Every judged row is judged **twice**, in two batches shuffled with two recorded seeds; a row counts only when both labels agree; disagreement is reported and counted as neither (like `uncertain`). Self-agreement (raw %, n) is printed; below 0.70 the verdict is `insufficient (judge unstable)`. (b) **Asymmetric human step**: a `keep` verdict needs no human. A `flip-recommended` verdict lists for the owner every differing row judged relevant (B-only and A-only), prompt + memory, expected ≲ 20 rows; **the tool never changes the default** — flipping stays the owner's one-line config change after reading them. The §4 claim "a judge's systematic leniency largely cancels" is withdrawn: an overlap-favouring judge pushes toward `or`, which is why (b) sits on the flip side only.
- **11 (criterion 6 tautological) — adopted.** Kept as a unit test (argv and env of the built invocation, fake `claude`), plus a **real canary smoke**, run once per real run and recorded in the report: `claude -p` with `--settings` naming a `UserPromptSubmit` hook that touches a canary file, temp cwd, temp `CCMEM_DATA_ROOT`, `CCMEM_INTERNAL=1`; with `--safe-mode` the canary must be absent, without it present. If the without-arm does not produce the canary the smoke is `inconclusive` and the run stops before judging.
- **15 (unnamed deviations from 11-30) — named.** In addition to §4's: (i) 11-30:42 "do not retain raw conversation content by default" — `cases.jsonl` stores up to ~110 short prompt texts, local only under `CCMEM_EVAL_DIR` (0700/0600), never committed; approving this design is the owner's opt-in. (ii) 11-30:52 "a human-labelled pilot is reviewed … before any score is used to change defaults" — replaced by R1.2-8(b): no default changes without the owner reading the flip rows; a `keep` changes nothing and so needs no review. (iii) 11-30:19 "hold out cases for final comparison" — no holdout: nothing here is tuned on the corpus (X, Y, k and the rule are fixed below before the run); the first tuned arm (gap 1/2) must split one. (iv) 11-30:19 "a human-reviewed private corpus is the primary source" — model labels are primary for this decision (§4, unchanged).

### R1.3 SUGGEST decisions

- **4 snapshot — adopted.** `createMigrationBackup`'s approach: `new DatabaseSync(src, { readOnly: true })`, `VACUUM INTO` under `umask 0o077`, file then chmod `0600`; the manifest records `schema_version`; replay refuses a newer schema by name (`E_EVAL_BUNDLE`).
- **6 expiry — adopted.** At build, `asOf = now` is recorded and rows with `expires_at <= asOf` are deleted *from the snapshot copy* (the copy is ours; Rule 13 §7 is about the production store); the count is recorded. A row expiring between build and replay is a named residual nondeterminism.
- **7 projectKey — adopted.** The case's project key is the `project_key` of a memory saved by the same `session_id` in the snapshot (most frequent non-null); else `resolveProjectKey(cwd)` when the dir exists; else the case is dropped and counted.
- **9 no-relevant from real transcripts — adopted in the diff-only form.** Synthetic off-domain cases (10) are a separate class in the report; the noise clause is computed over all cases and also printed per class (real / synthetic). A minimum-n veto is replaced by the loss veto below.
- **12 criterion 1 mutation — adopted** (the realistic mutation: run the expiry delete against the source instead of the copy).
- **13 missing criteria — adopted** (0700/0600 including the `VACUUM INTO` file; `--max-calls` refusal; unjudged listed; a label naming an unknown case is a named failure).
- **16 secrets — adopted.** A prompt for which `secretScan` (threat-scan.mjs) returns any match is skipped and counted.
- **10 — ignored** (as the reviewer marked it).
- **§1 sample size — kept at 100 real + 10 synthetic.** Human review (`review --sample`, `overrides.jsonl`) — **dropped** (Rule 2): with R1.2-8 the only human step is reading the flip rows, which needs no tooling beyond the report.

### R1.4 Decision rule v2 (replaces §5; fixed before any run)

Arms: **A** = frozen owner config (`fts.mode "and"`); **B** = same with `fts.mode "or"`, `lexical_rescue: true`. Both `limit 6` (`inject.max_per_prompt`), `relevanceFloor: true`, the case's frozen query vector. Per case c, over agreeing labels only: `gain_c = rel(D_B) − rel(D_A)`, `noise_c = irr(D_B) − irr(D_A)`, `lost_c = [rel(D_A) ≥ 1]`.
- **insufficient** (keep `"and"`) if: < 80 real cases replayed; or any differing row unjudged; or self-agreement < 0.70.
- **keep (no difference)** if no case has a non-empty symmetric difference.
- **flip-recommended** only if all hold: mean gain ≥ **0.10** rows/case (≈ the 11-30-era X = +0.05 recall at ~2 relevant per case) and its 95% paired-bootstrap CI lower bound > 0 (10 000 resamples, seed 20261202); mean noise ≤ **0.3** rows/case (Y unchanged); loss veto: share of cases with `lost_c = 1` ≤ **0.05**.
- otherwise **keep**. The verdict and every number it used are printed by code.

### R1.5 Acceptance criteria (replace §7; each names the mutation that must turn it red)

| # | Criterion | Mutation |
|---|---|---|
| 1 | Snapshot on a fake HOME: source sha256 and `-wal` size unchanged; expired row gone from the copy only; snapshot file 0600, bundle dir 0700 | run the expiry delete on the source |
| 2 | v1 runner: its tree listing is non-empty after a run (writes visible); an inherited `CCMEM_CONFIG_PATH` does not change the result | restore `require`; restore `loadConfig()` from env |
| 3 | v2 replay refuses a production root, a snapshot hash mismatch, a newer schema, a signature mismatch, each by name | skip the hash check |
| 4 | Replay arms differ only in mode/rescue and use the frozen config (fixture where A and B top-6 differ) | override nothing for B |
| 5 | Judged set = symmetric difference minus same-session rows; a same-session row is never sent | compare `session_id` to the wrong field |
| 6 | Judge invocation argv has `--safe-mode`, `--no-session-persistence`, `--json-schema`; env has `CCMEM_INTERNAL=1` and an empty temp `CCMEM_DATA_ROOT` that stays empty (fake claude) | drop `--safe-mode` / the env |
| 7 | Label cache: a second judge run makes 0 calls; `--max-calls` below need refuses before any call | ignore the cache |
| 8 | Two seeds: disagreeing labels count as neither; self-agreement printed | count seed-1 labels only |
| 9 | Decision fixtures: flip, keep-on-noise, keep-on-veto, insufficient, no-difference each print the expected verdict | flip the noise comparison; drop the sufficiency check |
| 10 | Transcript filter fixture yields exactly the real prompt(s) (tool_result, reminder-only, sidechain, paste, duplicate, `sdk-cli` session, `.wt-` cwd, secret) | drop the entrypoint or sidechain clause |
| 11 | Same bundle ⇒ byte-identical report JSON | add a wall-clock field |
