# Session-scoped recall: deliver each memory once, in the conversation, by one score — design

Status: revised after independent review (24 findings; the answers are in §9). Author: Orca session `9204b9d7` (Claude Opus 5.6), 2026-12-24, on ccmem main
`0bbb546`. Tester ledger: #701, #795, #796, #798 (and #795's dead half-life rule, done separately with #799).
Human, 2026-12-24: 「都按你的建议走」「这一轮批准改写所有必要的判据」「允许必要的付费真跑」.

## 1. Problem, measured

All numbers are from this machine's own data, read-only.

1. **What retrieval selects mostly never reaches the model.** Injection is file-based: each prompt rewrites
   `.ccmem/context-<hash>.md` and a sentence at session start asks the model to read it, and to read it again every five
   turns. Over the last 14 days of Claude Code transcripts (235 sessions, 1,374 prompts typed by a person), the file was
   read during 88% of first prompts, 21% of prompts 2–5 and 8% of later ones: 27% overall.
   It matters where the model has no reason to suspect a memory exists. In a live 17-turn session with planted facts
   ("write callBilling with a timeout"; the memory says 8300 ms), the shipped file delivery answered 1, 5 and 5 of 10
   correctly in three runs; main with the existing `inline_bounded: true` switch answered 8, 8 and 8 at 0.18 USD a session
   against 0.21. When the question itself asked for project knowledge, the file worked too (9 of 9, one run): the loss is
   in the silent cases.
2. **The same rows are selected again and again.** Of 21,457 rows selected in the last 30 days, 8,278 (39%) had already
   been selected earlier in the same session. With a file the hook cannot tell whether the model has them, so it cannot
   skip them.
3. **The lexical half of the score contributes nothing.** FTS5 AND matches no row for 647 of 647 real prompts (every one
   contains Chinese; 95.6% of Chinese words are two characters, the trigram index needs three). The LIKE fallback then
   offers the most recently touched rows holding any word. Ranking by cosine alone has the same labelled precision as
   the shipped fusion (0.520 against 0.517).
4. **Every slot is filled whatever its quality.** The predicted probability of being relevant (a three-term logistic fit,
   cross-validated by session) is calibrated: rows predicted 0.1–0.3 are relevant 15–26% of the time, rows predicted
   above 0.8 are relevant 83–97%.

## 2. Invariants

- **I1 Delivery is by construction.** What the hook records as delivered is text it put into the conversation. No step
  depends on the model choosing to read something.
- **I2 Not repeated while it is recent.** A memory delivered in this conversation within the last 20 prompts is not sent
  again. After the host drops the conversation (compaction, `/clear`, a new session) it may be sent again. When the hook
  cannot know, it repeats rather than hides: every wrong "delivered" record heals within 20 prompts.
- **I3 One score.** One function ranks memories for a prompt, with or without an embedding. No modes.
- **I4 Bounded.** Session start adds at most 4,096 bytes of stable rules; a prompt adds at most `inject.max_per_prompt`
  rows in 8,192 bytes, below every host's limit (§8). Nothing unbounded is inlined.
- **I5 A hook never fails or delays a prompt because of this**: budgets, the circuit breaker and the frozen
  (pending-migration) read stay as they are.

## 3. Delivery

### 3.1 What is sent

| Hook | `additionalContext` |
|---|---|
| SessionStart | the stable section (`buildStableSection`, unchanged selection and 4 KiB cap), then the backend-switch notice when one is waiting; after a compaction, also the rows last delivered (the newest distinct ones, up to `max_per_prompt`, within 8,192 bytes together with the stable section), so a run that compacts midway keeps them |
| UserPromptSubmit | the rows selected for this prompt that this window has not had; `''` when there are none |

One line introduces the rows: they are background from earlier sessions, may be out of date, and the prompt wins. Each row
reads `[m<id>, <created date>] <content>`. The id lets the person and the feedback matcher name a row; the date lets the
model weigh an old fact against a new one. The type and scope words are dropped: they were engineering telemetry.

The context file, the read instruction, `injection.file_based`, `inline_bounded`, `inline_stable`, `inline_retrieved` and
the legacy `file_based: false` path are deleted, with the diagnose list of "low-quality injections" (a fixed 0.3 on the old score) and `context_write_log`/`context_snapshots` writing and the diagnose
readouts over them. `injection_cache.rendered_text` had one reader, the legacy path; it is written as `''` from now on
(1.4 MB of text rebuilt on each change on the real store). The tables and columns stay: dropping them would need an
irreversible migration that buys nothing now. Daily maintenance keeps pruning the two tables by age until they are empty.
Session start still deletes ccmem's own `context-*.md` files older than 24 hours in the session's directory, and the
`.ccmem` directory once empty, and each prompt deletes its own session's file, so a session still told to read it finds none.
The notice moves to session start (on a kept window it is sent alone); it is no longer refreshed on every prompt.

An old config that still names the removed keys loads as before; `admin diagnose --config` lists them as unknown.

### 3.2 The window

`recent_injections` already records what each hook delivered. It becomes the window's ledger; no schema change:

- A SessionStart that sends the stable section writes a row with the new source `window_start` (`prompt_idx` 0), even when
  it delivers nothing. The table's `UNIQUE(session_id, prompt_idx) ON CONFLICT REPLACE` gives it a new, larger `id`.
- Every prompt writes its row, an empty list included, so that 20 rows are 20 prompts.
- **The window is the `window_start` row and the rows after it, of which the last 20 prompts count** (the start row counts
  while fewer than 20 have followed). A prompt that finds no window (a session older than this change, a start the hook
  could not record) opens one, `window_opened_by_prompt`: its rows are not repeated either, and the next start still sends
  the stable rules, because this source says they were never sent.
- A start in a session that has a `window_start` row keeps the window unless its `source` is `compact` or `clear`: the host
  replays the conversation, hook text included (`resume`; pi's `/reload`; an omp or pi process reopening a session).
- Every other start opens a new window. A fork has a new session id: it repeats what its copied history holds once.
- Reading the window, choosing the rows and writing the record are one `BEGIN IMMEDIATE` transaction after the embedding
  has returned, so two prompts of one session cannot take the same index.
- A handler whose budget has expired records nothing: its answer was already given as empty. `runWithBudget` hands the
  handler a `live()` test, checked inside that transaction.
- `off` and `shadow` send and record nothing. A frozen store (pending migration) sends and cannot record, so it may repeat.
  `eval.disable_scope_isolation` and a missing session id do the same.

`recent_injections.max_per_session` (20) would silently forget the start of a long window; it is removed. The 14-day
retention stays and bounds the table.

### 3.3 Hosts

See §8 for the evidence per host. The rule for an adapter: call `session-start` when a conversation begins **and after the
host compacts it**, passing `source`; send the returned text as a hidden message; call `prompt-submit` for each prompt and
add its text to that prompt.

### 3.4 Readers of the ledger

- Extraction asks the model which delivered memories were used in the turns it reads. It offered only rows delivered
  since the previous judgment; a row delivered once and used ten prompts later would never be offered. It now offers every
  row delivered in the session up to the chunk's time, newest first, same cap of 50. It is not tied to the window: a chunk
  is often read after the compaction that closed it.
- The Stop hook's reference matcher looks at the last delivery only and marks the newest feedback row
  whatever matched. It now looks at the window, marks the row that holds the matched memory, and matches `m12` as a word.
- The L2.5 probe's `stale_injection` cohort is by definition "delivered earlier, still in context". Unchanged.

## 4. The score

For a prompt with tokens `t` and a candidate pool `P`:

```
lex(row)   = Σ idf(t) over tokens the row contains / Σ idf(t) over all tokens,   idf(t) = ln((|P|+2)/(df_P(t)+1))
score(row) = cosine(row) + 0.24·lex(row) − 0.014·ln(1 + days since created_at)
```

`idf` is always positive. A prompt with no tokens selects nothing, as today.

- Pool with an embedding: the 60 highest cosines among eligible rows (from the resident index, as today).
- Pool without one (embedding off, failed, or circuit open): every eligible row holding at least one token, `cosine` 0, same
  formula and no minimum (§5). One read of the visible rows and a substring count: 22 ms p50, 45 ms
  p95 over 12,378 rows (40 real prompts).
- `search`/`list --query` use the same function over the union of both pools with no minimum, so an identifier or an exact
  phrase that cosine ranks low is still found.

The minimum score 0.60 and `same_cosine` 0.88 belong to `ollama:bge-m3:1024` and are stored per embedding signature as
`retrieval.calibration["<signature>"]`, replacing `min_cosine_by_signature`. A signature without a record uses the same
weights and applies neither, as today. The replay passes the clock (`now`), so ages are those of the day of the prompt.

**Correction, 2026-12-24 (issue 801), without an embedding only.** (a) ICU cuts a Chinese word its dictionary lacks (弹窗,
回滚, 派单) into single characters, which are no tokens; each run of single characters now also gives its two-character
pairs. (b) `idf` is 0 for a token no row of the pool holds: such tokens used to shrink every row's share, so that on a long
prompt age alone ranked. Measured on 200 labelled pairs of lists of equal length (real prompts, two separate judgements of
each row): useful rows per list +0.089 (95% interval 0.012 to 0.242), useless ones −0.131 (−0.329 to −0.059). With an
embedding the same two changes made it worse (useless rows per list +0.064, 0.005 to 0.126), so that path, the minimum
score and `search` with an embedding keep the formula above.

Why these three terms: cross-validated by session on 3,307 labelled rows, cosine alone gives precision 0.520; with the word
term and age 0.540 (these labels are the 2026-12-23 bundle's); "was it ever used" and "what is its type" add nothing (AUC change ≤ 0.001) and are not included. Usage
could not be trusted anyway: until this change 73% of prompts never saw their rows. Trust is constant for 98% of rows and
is not included.

Selection: drop rows in the window; walk by score; stop at the minimum or at `max_per_prompt`; skip a row whose cosine to an
already chosen or already delivered row is at least `same_cosine` (0.88 for bge-m3: 92% of such pairs were labelled the same
fact; it finds 16% of them). This last rule is deliberately narrow: restatements are fixed at the source (#698), not here.

The score object keeps `fused` and `semantic` and gains `lexical`; `fts` and `jaccard` go. Orca's list schema is strict, so
Orca accepts the new shape first (its own change, released before this one is merged). `total` for a query is the number
of rows scored, independent of the page.

Pinned rows lose their absolute priority in retrieval. They lead the stable section, which every session gets.

### What is deleted

`retrieval.weights`, `like_fallback`, `fts.*` (AND/OR, `max_df_ratio`, `shadow_or`), `gate.*`, `intent`, `applicable` in the
prompt hook, `min_cosine_by_signature`, `legacySubstringSearch`, `likeSearch`, `scoreCandidates`, the shadow readout, and the
tests and evaluation arms of those modes (`eval-corpus` keeps only Orca's own pair; ccmem `1f91e5b` is the last commit with the
others). Each switch was measured and lost: OR and CJK BM25 failed "not worse"; the
applicable cue and replacement were worse than the default twice (2026-12-18). FTS5 itself stays for write-time dedup and for
`export --current-for-run`, which Orca uses.

## 5. Validation

**Retrieval (historical replay, paid labels).** The frozen bundle and rubric of `history-eval`; 614 real prompts, the union
of the shipped list and the new ranking's first ten, one new judgment each (10.39 USD). No window applies in the replay.

The rule committed before the labels were scored (`a61f14b`): the lower 95% bound of useful, clustered by session, is at
least −0.10, **or** wasted falls by 25% with that bound at least −0.25; and precision rises. Weights and minimum were
fitted on half A of the sessions (343 prompts, 310 of them with a labelled row) and half B (304 prompts, 86 sessions) was scored once with them:

| half B, per prompt | shipped | new | difference [95%] |
|---|---|---|---|
| useful | 2.082 | 2.122 | +0.04 [−0.09, 0.21] |
| wasted | 1.836 | 1.349 | −0.49 [−0.60, −0.38] |
| useful − wasted | 0.247 | 0.773 | +0.53 [0.34, 0.76] |

It passes on the first clause, narrowly (−0.090 against −0.10), and precision rises from 0.439 to 0.505.

What this does not show. The *form* of the score (which three terms, the pool of 60, `same_cosine`) was chosen earlier on the
2026-12-23 labels of the same bundle, so half B is held out for the constants, not for the form. The review asked for one
primary clause and a bound on the difference; `useful − wasted` is reported for that, but it was picked after half B had
been seen and decides nothing. Five of the new ranking's half-B rows had no label and were left out; counted as wasted, the
difference is +0.51 [0.32, 0.74]. The labels are a model's; no person has checked them.

**The path without an embedding**, judged on 340 other prompts (170 per half, 124 sessions; two paid batches, 7.59 USD) by
the same rule. On half A every minimum share from 0.05 up lost more useful rows than the rule allows (lower bound −0.237 at
0.05, worse above) and 0 to 0.04 bought little, so there is no minimum and no setting. The grid was widened below 0.1 after
half A had been seen; half B was scored once, with no minimum:

| half B, per prompt | shipped | new | difference [95%] |
|---|---|---|---|
| useful | 1.612 | 1.841 | +0.23 [0.06, 0.40] |
| wasted | 3.106 | 2.571 | −0.54 [−0.72, −0.34] |

Precision 0.271 → 0.331. 63 of the new rows (0.37 a prompt) had no label and are left out; if all were wasted, wasted would
still be below the shipped 3.106. This path stays much noisier than the one with an embedding.

The finished code was checked read-only on the frozen store against the labels (same half-B differences to 0.01). A full
replay through `history-eval` with the finished code was not run.

**Delivery (live sessions, paid).** Real `claude` processes, an isolated data root, a small synthetic store with planted
facts and distractors, 17 turns with a compaction. Tasks have a plausible default answer and the memory has another, so an
exact string in the answer decides. Three arms, five sessions each, fixed in advance: file-based main, main with
`inline_bounded: true`, this branch. Merge when the branch's correct answers are not fewer than either arm's, in total and
after compaction; total cost is at most 10% above file-based; cache-read share is at most two points lower. Hook latency on
a copy of the real store: p50 and p95 not above main's.

Result (2026-12-24, sonnet, 5 sessions an arm, 10 scored answers each, no failed session):

| arm | correct | after compaction | mean cost | cache-read share |
|---|---|---|---|---|
| file-based main | 21 of 50 (5, 5, 5, 5, 1) | 21 of 30 | 0.218 USD | 0.961 |
| main, `inline_bounded` | 40 of 50 (8 each) | 25 of 30 | 0.184 USD | 0.953 |
| this branch | 45 of 50 (9 each) | 30 of 30 | 0.178 USD | 0.954 |

All three rules hold. The one question every arm missed (the debug port) was missed in every session. The sessions ran the
commit before the lexical minimum was dropped; that path was not in use there.

Latency, in-process handlers with a resident index on two copies of the store, 60 real prompts interleaved, machine under
heavy load (load average above 100), no errors: prompt p50 115 ms against 208, p95 357 against 583. Without an embedding, CPU
time over 81 prompts: p50 33 ms for both, **p95 77 ms against 53**, so on that path the p95 rule is missed by 24 ms. It is accepted: the
new path reads every row's text once, the hook's budget is seconds, and the old path matched no Chinese word by index.

**Codex and omp**: one real session each showing the stable section and one retrieved row in the model's context.

## 6. Risks

- Noise now really reaches the model (today about 850 characters are selected per prompt, mostly unread). The minimum score and the window cut
  both the count and the waste; §5 measures it.
- Text injected per prompt stays in history. It is appended after the cached prefix, so it does not invalidate the cache.
- Rewinding (Claude Code: 19 times in 30 days here; pi and omp `/tree`) removes delivered text under the same session id, and
  an omp run started by another extension keeps its text only while the process lives. The rows heal within 20 prompts; the
  stable section after a rewind to before the first prompt does not, until the next compaction.

## 7. Rollback

No migration. `ccmem admin release rollback`, or a revert, restores the file-based path; the ledger rows it finds are valid
for both. A `rendered_text` left empty is rebuilt by the old code on the next cache rebuild (any save), and is only read
with `file_based: false`.

## 8. Host evidence

Read 2026-12-24 from the documentation, the source at the installed version's tag, or the installed package; compaction on
Codex, omp and pi was not run live.

| | Claude Code 2.1.357 | Codex 0.176.1 | omp 19.4.1 | pi 1.7.0 |
|---|---|---|---|---|
| After compaction | SessionStart `compact`, text placed after the summary | SessionStart `compact`, run before the next model request | extension event `session_compact` | `session_compact` |
| `/clear` | SessionStart `clear`, new id | SessionStart `clear`, new id | `session_clear`, **same id** | none (`/new`: new id) |
| Resume | `resume`, same id, hook text replayed | `resume`, same id | `session_start` or `session_switch`, same id | `session_start`, same id |
| Per-prompt text on later turns | kept in the transcript | kept as a developer item | kept as a custom message (typed prompts); in memory only for a run another extension started | kept as a custom message |
| Limit | 10,000 characters; over it a path and a preview | about 2,500 tokens, estimated from bytes; over it a preview | none found | none found |

So Claude Code and Codex need no adapter change. The omp and pi extensions today send the start text once per session id and
never after a compaction, which is a defect of the file delivery too. They now call `session-start` with `source: compact`
on `session_compact` (omp also `clear` on `session_clear`) and send the text without waiting for the next prompt, because a
compaction can happen in the middle of a run. Their own "already instructed" bookkeeping (a set in omp, a marker entry in
pi) is removed: the ledger answers it.

The two installed loaders import the extension from `<data root>/current`, so an installation picks this up without
`ccmem install`.

## 9. Review

Independent review 2026-12-24, 24 findings. Taken as proposed: 1, 4–8, 10–14, 16, 17, 19, 22, 24. Answered differently:
2, 3, 23 (records that outlive the text) by the 20-prompt bound instead of one mechanism per host; 9 in
part (constants held out, the rest stated as a limit in §5; the committed OR rule was kept, not rewritten afterwards); 15 by changing Orca's schema instead of keeping two dead numbers; 18
is accepted (kept-tail rows may repeat); 20 by moving the notice to session start; 21 (three separate steps) by two commits
with separate evidence, merged together, because the file path is what makes both halves complicated.

The paper (`ccmem_paper`) reproduces from ccmem `0bbb546`, the last commit with the arms `no-trust` and `touched`.

## Correction, 2026-12-26: a global row a model inferred is not standing

Replaces "unchanged selection" in the SessionStart row of §3.1. The person approved it on 2026-12-26 (「都按你的建议走」).

A window starts with this project's rows, and with the global rows a person pinned or saved (`source = 'user_explicit'`).
Every other global row reaches a window only through a prompt that matches it. One predicate, `STANDING_WHERE`
(`scripts/lib/injectable.mjs`), used by the cache writers and the reader.

Why, on this machine's store (read-only, 2026-12-26; extraction's own judgement of which delivered rows were used):

| delivered by | judged | used | |
|---|---|---|---|
| session start, global | 1,129 | 9 | 0.8% |
| session start, project | 1,011 | 125 | 12.4% |
| a matching prompt, global | 4,670 | 585 | 12.5% |

The same rows are useful when something asks for them. There were no pinned and no saved rows, so the global half of the
section was entirely rows nobody chose, ranked by a constant trust score.

Costs: a general rule is unseen until a prompt matches it. "Used" is a model's judgement on the first 200 characters of a
row and may miss a rule that is followed silently. The byte cap, the 2 KiB project share and their order stay: they still
arbitrate between a person's global rules and the project's. The last fill step (project rows beyond their share, in the room
the globals left) goes: it would have put 2 KiB of lower-ranked project rows where the global ones were. So the project half
is what it was, and the section of a project with no global rule of a person's is about half as long.
On a copy of the store: Orca 4,093 to 2,106 bytes and 12,598 to 7,169 rows read; ccloop 4,082 to 2,110 bytes, 6,560 to 1,131 rows. Caches written before this name more rows until their next
rebuild; the reader drops them. Rollback is a revert: no migration, and the next rebuild fills the caches again.
