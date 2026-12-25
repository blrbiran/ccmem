# An Orca run gets its memories from the one ranking

Orca session `c0a392e9`, 2026-12-25, ccmem base `eae0971`, Orca base `2eaba65cd`. Direction approved by the person on
2026-12-25 (「都按你的建议走」). This is the contract for both repositories; Orca's own notes are in its spec of the same date.

## 1. What is wrong

Three rules choose memories for a text. The prompt hook has the one ranking of 2026-12-24. An Orca run asks for *every* current
row and Orca orders them by pin, trust and date, which has nothing to do with the task. A second selector, `task-recall.mjs`,
answers the same question behind a switch that is off (`ORCA_CCMEM_TASK_RECALL`), with its own words, evidence and limits.

Measured on this machine, 2026-12-25: the export for the Orca repository is 12,548 rows and 7.4 MB in about 165 ms, and Orca
keeps about a dozen. On 24 real prompts whose project has memories, counting project rows only:

| Selection | Rows | Relevant of labelled | Unlabelled |
|---|---|---|---|
| Trust order (now) | 294 | 8 of 120 | 174 |
| `task-recall` (switch) | 29 | 13 of 29 | 0 |
| The one ranking, with its minimum | 97 | 7 of 13 | 84 |

Labels exist only for rows earlier arms chose, so the last line proves nothing by itself; its 84 other rows were read by the
author, not blind, and most are on the topic. They are conversation prompts, not Orca goals: the 17 Orca goals in the set have no
project memory. No recorded run here since the project-only rule has received a memory. The case for the change is therefore one
rule instead of three and a small answer instead of the store, not a measured gain in task results.

## 2. Design

ccmem decides which memories fit a text. Orca sends the task's goal, puts the answer within its token budget and freezes it.

- **D1. The call.** `ccmem export --json --current-for-run --query-stdin`, the goal on stdin, the repository as cwd. The answer
  is `{ version: "orca-run-memory-v2", project_key, exported_at, total, memories }`. `memories` are full export rows, best first;
  `total` is how many current rows the project has, so an empty answer can say whether there was anything to choose from.
- **D2. The selection** is `rankMemories` and `selectRanked`: the same score, minimum, near-duplicate rule and number of rows
  (`inject.max_per_prompt`) a prompt gets. The one difference is the scope: only this project's rows. The scope is in the query,
  so global rows take no place in the pool of 60. `eval.disable_scope_isolation` does not widen it.
- **D3. No tag rule.** `retrieval_only` means "only when it fits the text at hand" (`retrieval-only.mjs`), which is what this
  asks. Orca's own exclusion existed because its order did not look at the text; it goes.
- **D4. The store** is opened as `ccmem list` opens it (`store: 'read'`): the goal's vector is cached, and a run may create an
  empty store. The cache and the circuit are bookkeeping: a write that fails, because another process holds the store, costs the
  entry and not the answer. While a migration is pending nothing is written.
- **D4a. The shared ranking is repaired for a process that has just started**, which is every run and every `ccmem list`:
  (1) the embedding's signature is read again after the provider loads, because an ollama model whose width is not configured has
  none before (it used to match no row and answer nothing); (2) a provider that fails to load counts as a circuit failure, as
  one that fails to embed does, unless it is only not set up (no credential, package not installed); (3) each request of a run's embedding may take 5 s, not the configured 30 s, because Orca waits
  30 s for the whole answer; after a failure the rows are ranked by words.
- **D4b. A new correction asks for its vector at once** (`orca-correction upsert` queues `vec_backfill`). The ranking sees only
  rows with a current vector, and the daily pass could be a day away.
- **D5. A bad call.** An empty goal, or one that is not UTF-8 text, exits 2 with a fixed line that does not repeat it. A long
  goal is cut the way a long prompt is (`retrievalQueryText`); stdin over 1 MiB is refused. Any other failure is one fixed line and
  exit 1, and the reason an embedding failed is left out, because a server's error can repeat the text it was sent.
- **D6. The minimum** exists only for the calibrated embedding (`ollama:bge-m3:1024`), as for a prompt. Without an embedding the
  ranking is by words: rows holding a word of the goal. With another model it is the nearest rows.
- **D7. Modes.** `off` and `shadow` stop hooks; as before, they do not stop a run's export. `inject.max_per_prompt: 0` does.

Removed in ccmem: `task-recall.mjs`; the whole-store run export and its bounded twin; `orca-run-memory-v1` and
`orca-task-memory-v1`; `currentVisibleMemoryWhere` and `hasMaintainedTrigramFts`; the private corpus that compared the two
(`eval-corpus.mjs` and its directory) with `ccmem eval build|judge|report`; the `applicable-v1` policy of `ccmem eval replay`; the
acceptance script's old arms. `history-eval` keeps the helpers it uses, now in its own directory, and the lifecycle fixture reads
through the one ranking. Last commit with the removed arms: `eae0971`.

Removed in Orca: the switch, the second parser, the trust order, the tag filter, `evalWorker.ts` and its builder.

## 3. Versions that do not match

A run never fails for its memory. Either side may be upgraded first:

| Orca | ccmem | Result, observed with both real programs |
|---|---|---|
| old | new | the old call has no `--query-stdin`: exit 2 at once, recorded as `ccmem-failed:2`, no memory |
| old, switch on | new | it gets a version it does not know: `ccmem-failed:ccmem-task-export-invalid`, no memory |
| new | old | the answer is `orca-task-memory-v1`: `ccmem-failed:ccmem-run-export-unsupported`, no memory |
| new | old, goal over 16 KiB | the old limit: `ccmem-failed:2`, no memory |

## 4. Invariants

- I1. One function ranks memories for a text (I3 of 2026-12-24 now holds for runs as well).
- I2. A run never receives a global row or another project's row; Orca refuses the whole answer if one is there.
- I3. The goal is never in argv, the environment, stderr or a recorded error.
- I4. Orca keeps ccmem's order, drops what does not fit the token budget, and the frozen bundle's wire is unchanged.
- I5. A ccmem failure is a recorded reason, never a failed run.
- I6. `ccmemBin` must be absolute: a relative one could be a file of the target repository.

## 5. Costs

- One embedding per run where one is configured. **With a remote provider (openai, jina) the goal of every run now goes to it**,
  as every prompt already does; before, a goal stayed on the machine.
- Until both sides are upgraded, runs get no memory.
- A dead embedding server costs a run up to 5 s until the circuit opens (three failures), then nothing.
- Local transformers have no timeout of their own here; Orca's 30 s is the only limit.
- A row dated in the future is no longer refused: the prompt ranking does not look for one either.

Measured 2026-12-25 on a copy of this machine's store (6,525 rows of the Orca project, bge-m3 through ollama, a new process each
time, load average 18): a new goal 264 / 283 / 291 ms (min, median, max of 5), a goal seen before 144 / 151 / 156 ms (10), the export
it replaces 140 / 145 / 149 ms (15); no failure. The answer is 1 to 4 KB instead of 7.4 MB. The difference for a new goal is the
embedding server's three requests.

## 6. Acceptance

- A test per invariant with its mutation seen red, each through the real command in a new process.
- Both real programs together on a synthetic store (`scripts/acceptance/memory-consumer-pair.mjs`), and the version table.
- No paid comparison: the previous order was by trust, and no run here receives memory today.

## Review

An independent review (2026-12-25) found the three faults of D4a, two wrong rows in the version table, the consumers this list had
missed, and the delay of D4b. All are taken in above; each was reproduced or read in the code before it was changed.
