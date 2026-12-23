# Session-scoped recall: deliver each memory once, in the conversation, by one score — design

Status: draft for independent review. Author: Orca session `9204b9d7` (Claude Opus 5.6), 2026-12-24, on ccmem main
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
- **I2 Once per context window.** A memory whose text is still in the conversation is not sent again. After the host
  drops the conversation (compaction, `/clear`, a new session) it may be sent again.
- **I3 One score.** One function ranks memories for a prompt, with or without an embedding. No modes.
- **I4 Bounded.** Session start adds at most 4,096 bytes of stable rules; a prompt adds at most `inject.max_per_prompt`
  rows in 8,192 bytes, below every host's limit (§8). Nothing unbounded is inlined.
- **I5 A hook never fails or delays a prompt because of this**: budgets, the circuit breaker and the frozen
  (pending-migration) read stay as they are.

## 3. Delivery

### 3.1 What is sent

| Hook | `additionalContext` |
|---|---|
| SessionStart | the stable section (`buildStableSection`, unchanged selection and 4 KiB cap), then the backend-switch notice when one is waiting |
| UserPromptSubmit | the rows selected for this prompt that this window has not had; `''` when there are none |

One line introduces the rows: they are background from earlier sessions, may be out of date, and the prompt wins. Each row
reads `[m<id>, <created date>] <content>`. The id lets the person and the feedback matcher name a row; the date lets the
model weigh an old fact against a new one. The type and scope words are dropped: they were engineering telemetry.

The context file, the read instruction, `injection.file_based`, `inline_bounded`, `inline_stable`, `inline_retrieved` and
the legacy `file_based: false` path are deleted, with `context_write_log`/`context_snapshots` writing and the diagnose
readouts over them. `injection_cache.rendered_text` had one reader, the legacy path; it is written as `''` from now on
(1.4 MB of text rebuilt on each change on the real store). The tables and columns stay: dropping them would need an
irreversible migration that buys nothing now. Daily maintenance keeps pruning the two tables by age until they are empty.
Session start still deletes ccmem's own `context-*.md` files older than 24 hours in the session's directory, and the
`.ccmem` directory once empty, so existing installations clean themselves up.

An old config that still names the removed keys loads as before; `admin diagnose --config` lists them as unknown.

### 3.2 The window

`recent_injections` already records what each hook delivered. It becomes the window's ledger; no schema change:

- SessionStart always writes its row (`prompt_idx` 0), even when it delivers nothing. The table's
  `UNIQUE(session_id, prompt_idx) ON CONFLICT REPLACE` gives the new row a new, larger `id`.
- **The window is every row of the session whose `id` is at least that of the session's `session_start` row**; with no
  such row (a store older than this change, or a host that never ran the start hook) every row of the session.
- A start in a session that already has a start row keeps the window unless its `source` is `compact` or `clear`: the host
  replays the conversation, hook text included (`resume`; pi's `/reload`; an omp or pi process reopening a session, which
  report no reason or `startup`). It returns `''` and writes nothing.
- Every other start opens a new window. A fork has a new session id: it repeats what its copied history holds once.

A session that was open across the upgrade has rows recorded by the file delivery. They count as delivered until its next
compaction; telling them apart would need a schema change for a one-time case.

`recent_injections.max_per_session` (20) would silently forget the start of a long window; it is removed. The 14-day
retention stays and bounds the table.

The record is written before the hook answers. If the hook is killed in between, those rows count as delivered though they
were not, until the next window. The opposite order would repeat rows; both are rare and neither loses data.

### 3.3 Hosts

See §8 for the evidence per host. The rule for an adapter: call `session-start` when a conversation begins **and after the
host compacts it**, passing `source`; send the returned text as a hidden message; call `prompt-submit` for each prompt and
add its text to that prompt.

### 3.4 Readers of the ledger

- Extraction asks the model which delivered memories were used in the turns it reads. It offered only rows delivered
  since the previous judgment; a row delivered once and used ten prompts later would never be offered. It now offers the
  window's delivered rows, newest first, same cap.
- The Stop hook's reference matcher looks at the last delivery only; it now looks at the window, for the same reason.
- The L2.5 probe's `stale_injection` cohort is by definition "delivered earlier, still in context". Unchanged.

## 4. The score

For a prompt with tokens `t` and a candidate pool `P`:

```
lex(row)   = Σ idf(t) over tokens the row contains / Σ idf(t) over all tokens,   idf(t) = ln((|P|+1)/(df_P(t)+1))
score(row) = cosine(row) + LEX·lex(row) − AGE·ln(1 + age in days)
```

- Pool with an embedding: the 60 highest cosines among eligible rows (from the resident index, as today).
- Pool without one (embedding off, failed, or circuit open): every eligible row holding at least one token, and
  `score = lex − AGE·ln(1+age)`, kept when the row holds at least two of the prompt's tokens, or all of them. One read of the visible rows
  and a substring count: 22 ms p50, 45 ms p95 over 12,378 rows (40 real prompts).
- `search`/`list --query` use the same function over the union of both pools with no minimum, so an identifier or an exact
  phrase that cosine ranks low is still found.

`LEX = 0.28`, `AGE = 0.011` and the minimum score are calibrated for `ollama:bge-m3:1024` and stored per embedding
signature as one record, replacing `min_cosine_by_signature`. A signature without a record ranks by the same formula and
applies no minimum, as today.

Why these three terms: cross-validated by session on 3,307 labelled rows, cosine alone gives precision 0.520; with the word
term and age 0.540; "was it ever used" and "what is its type" add nothing (AUC change ≤ 0.001) and are not included. Usage
could not be trusted anyway: until this change 73% of prompts never saw their rows. Trust is constant for 98% of rows and
is not included.

Selection: drop rows in the window; walk by score; stop at the minimum or at `max_per_prompt`; skip a row whose cosine to an
already chosen or already delivered row is at least `same_cosine` (0.88 for bge-m3: 92% of such pairs were labelled the same
fact; it finds 16% of them). This last rule is deliberately narrow: restatements are fixed at the source (#698), not here.

Pinned rows lose their absolute priority in retrieval. They lead the stable section, which every session gets.

### What is deleted

`retrieval.weights`, `like_fallback`, `fts.*` (AND/OR, `max_df_ratio`, `shadow_or`), `gate.*`, `intent`, `applicable` in the
prompt hook, `min_cosine_by_signature`, `legacySubstringSearch`, `likeSearch`, `scoreCandidates`, the shadow readout, and the
tests and evaluation arms of those modes. Each switch was measured and lost: OR and CJK BM25 failed "not worse"; the
applicable cue and replacement were worse than the default twice (2026-12-18). FTS5 itself stays for write-time dedup and for
`export --current-for-run`, which Orca uses.

## 5. Validation

**Retrieval (historical replay, paid labels).** Same frozen bundle and rubric as `history-eval`; 614 real prompts, the
union of the shipped list and the new ranking down to 0.58, one new judgment per prompt. Merge when, on per-prompt means
with a session-clustered bootstrap: useful is not worse than −0.10 (lower 95% bound) **or** wasted falls by at least 25%
with useful not worse than −0.25; and precision rises. The minimum score is chosen on half of the sessions and confirmed on
the other half. The implementation's replay must reproduce the evaluated lists.

**Delivery (live sessions, paid).** Real `claude` processes with the hooks of each tree, an isolated data root, and a small
synthetic store: planted facts that exist nowhere else, plus distractors. One session asks for facts across ten turns, does
unrelated work in between, compacts, then asks again. Success is an exact string in the answer, so no judge is needed. Arms:
file-based main and this branch, at least five sessions each, alternated. Merge when: correct answers not fewer; after
compaction not fewer; total cost not more than 10% higher; cache-read share not lower by more than two points.

**Codex and omp**: one real session each showing the stable section and one retrieved row in the model's context.

The §1 pre-check used main's own switch; the numbers that decide are taken again on the finished branch.

## 6. Risks

- Noise now really reaches the model (today about 850 characters are selected per prompt, mostly unread). The minimum score and the window cut
  both the count and the waste; §5 measures it.
- Text injected per prompt stays in history. It is appended after the cached prefix, so it does not invalidate the cache.
- A host that compacts without telling the hook would leave rows marked as delivered. §8 lists each host's event.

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
| Per-prompt text on later turns | kept in the transcript | kept as a developer item | kept as a custom message | kept as a custom message |
| Limit | 10,000 characters; over it a path and a preview | about 2,500 tokens, estimated from bytes; over it a preview | none found | none found |

So Claude Code and Codex need no adapter change. The omp and pi extensions today send the start text once per session id and
never after a compaction, which is a defect of the file delivery too. They now call `session-start` with `source: compact`
on `session_compact` (omp also `clear` on `session_clear`) and send the text without waiting for the next prompt, because a
compaction can happen in the middle of a run. Their own "already instructed" bookkeeping (a set in omp, a marker entry in
pi) is removed: the ledger answers it.

The two installed loaders import the extension from `<data root>/current`, so an installation picks this up without
`ccmem install`.
