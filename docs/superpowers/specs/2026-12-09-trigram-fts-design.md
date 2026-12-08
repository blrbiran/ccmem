# LIKE fallback and the trigram FTS index: measured, and what to do instead

Orca issue #644, round seven · 2026-12-09 · session `43877970` (Orca session "2026-12-09 round seven") ·
base: ccmem `main` at `8883821 docs(handoff): Orca entry -- warm hook service on by default, measured and live`.
Spec only: no code in this commit. Every number below names the script that produced it and the `uptime` around it;
the scripts are in the session scratchpad (`/private/tmp/claude-501/s/717317115717/scratchpad/fts/`) and their
query shapes are written out in Appendix A so they can be rebuilt if the scratchpad is gone.

## 0. Headline (read this first)

1. **The trigram FTS index is already there. Using it needs no schema migration.** `memories_fts` is already
   `fts5(content, tokenize='trigram')`, kept in sync by the triggers `memories_ai` / `memories_ad` / `memories_au`
   (re-created by migration 024; `reconcileFtsArtifacts` repairs them only on `admin migrate` or a new store — on a
   normal open of an existing store `ensureSchema` only drops the triggers when the FTS5 module is missing,
   `scripts/lib/db.mjs`). On a `.backup` copy of the live store (schema version 24), the FTS content equals
   `memories.content` for all 22,458 rows (§2.4). The warm-hook spec §10 and the Orca master spec §9.11 "Decided without
   a slice" say it needs "a schema migration, so a person's `admin migrate`". That is wrong (§9).
2. **The trigram index can't speed up this fallback, measured on real prompts.** 613 of the 860 LIKE tokens
   (71%) are 2 characters long: CJK words cut by `Intl.Segmenter`. A trigram index can't serve a pattern with fewer than
   3 characters. Only **1 of 110** real prompts has every token at ≥ 3 characters. Every FTS-backed variant returned the
   same rows as today but ran **slower** (p50 ×1.1 to ×3.7, §3.2). The cost is CPU: the LIKE runs on every in-scope row.
   It is not the I/O that an index would save.
3. **What does help is a one-word change with no schema impact: drop `LOWER()`.** With no ICU loaded, SQLite's `LIKE`
   already ignores ASCII case and `lower()` only changes ASCII. So `LOWER(content) LIKE p` and `content LIKE p` are the
   same predicate (0 differences in 200,000 fuzzed pairs, §3.1). Today `lower()` copies every row's content once for each
   token. Measured on 110 real prompts: **p50 38.6 → 26.7 ms, p90 77.4 → 44.4 ms, 110 of 110 identical** at the
   caller's limit and at ∞ (§3.2).
4. **Recommendation:** ship the `LOWER()` drop (§3.3), with an explicit `id` tie-break first. Do **not** build a
   trigram path for this fallback. Neither change adds a migration file, so neither freezes the hooks (§4).

## 1. Why

`prompt-submit` runs ~3,471 times a week (warm-hook spec §1). Inside the warm service, one prompt's handler spent
~33 ms in the LIKE fallback (warm-hook spec §10): `LOWER(content) LIKE ?` over every in-scope row of `memories`. Of the
110 real prompts in `~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl`, the fallback fires on **110** (§2.3).
The default `fts.mode` is `"and"`. In that mode the FTS query quotes each whitespace-separated word as a phrase.
An unspaced CJK prompt is one long "word" that no memory contains. So FTS returns fewer than 3 rows and `likeSearch` runs.

## 2. Current behaviour — the equivalence oracle

### 2.1 Where

`scripts/lib/retrieval.mjs`, `likeSearch(db, prompt, projectKey, limit, disableScopeIsolation, maxTerms)`. It has three
call sites, all with the same trigger: `retrieval.like_fallback.enabled !== false`, and either `!useFts` or fewer FTS
rows than `trigger_when_fts_below` (default 3).

- `lexicalRetrieve` (path B: no embedding / circuit open / embed failure);
- `retrieveMemories` path A (embedding on), before the vector query;
- `shadowOrSelection` (#583 shadow; only when `retrieval.fts.shadow_or` is on).

The limit passed in is `useFts ? max(3·limit − ftsRows, limit) : 3·limit` (`limit` = `inject.max_per_prompt`, default
6). `maxTerms` = `retrieval.like_fallback.max_terms`, default 10.

### 2.2 Exact semantics (the new query must reproduce these row for row, in order)

- **Tokens:** `extractShortTokens(prompt, maxTerms)` takes the first `maxTerms` of `tokenize(prompt)`. `tokenize`
  applies JS `toLowerCase()` (full Unicode) and splits on whitespace and `,。、!?;:!?,;：；"'“”‘’【】（）()[]{}`.
  Segments shorter than 2 UTF-16 units are dropped. CJK segments (U+3400–U+9FFF) are split by
  `Intl.Segmenter('zh-Hans')` into word-like pieces of ≥ 2 units. Duplicates are removed. A token can contain `_` and
  `%`.
- **Pattern:** `%token%` with no `ESCAPE`. So `_` and `%` inside a token are **wildcards** (`foo_bar` matches
  `fooXbar`). This is a latent quirk. Any new query keeps it, because equivalence comes first; fixing it is a separate
  behaviour change.
- **Case:** `LOWER()` is SQLite's built-in (ASCII only). Premise, which every equivalence claim below depends on: **no
  ICU and no `PRAGMA case_sensitive_like`**. ccmem never sets the pragma or loads an extension (`grep` over `scripts/`
  and `hooks/`); the independent review found no ICU in the 4 node runtimes a hook can resolve on this machine
  (SQLite 3.50.4–3.54.1), so this holds for every node the hooks actually use, not only the one measured here. `LIKE` ignores ASCII case.
  Non-ASCII characters compare exactly: the token `été` (from the prompt `ÉTÉ`) does **not** match the content `ÉTÉ`.
- **Filter:** `(scope = 'global' OR project_key = ?)` unless `eval.disable_scope_isolation` is set; `status = 'active'`;
  `decay_status IN ('active','probation')`; `expires_at IS NULL OR expires_at > now_ms`; at least one token matches
  (OR).
- **Order and cut:** `ORDER BY pinned DESC, last_touched_at DESC LIMIT ?`. Ties are **not** broken explicitly. The plan
  is `SCAN memories` + `USE TEMP B-TREE FOR ORDER BY`, so in practice ties come out in rowid order. Among eligible rows
  the live copy has 35 tie groups on `(pinned, last_touched_at)`, so tie order can show at the `LIMIT` boundary.
- **Columns:** `id, type, content, scope, pinned, trust_score, last_touched_at, 0 AS rank`.
- **Merge:** callers run `dedupeMerge(ftsRows, likeRows)` (FTS rows first; the first occurrence wins). LIKE rows have no
  FTS score (`ftsScore` 0). On path A the merged ids are unioned with the cosine top `2·limit`, re-read by
  `loadRowsByIds`, and fused. Any replacement only changes the list `likeSearch` returns, so merge and fusion stay as
  they are if that list is identical.

### 2.3 Real-prompt profile (copy of the live store, 110 cases; `bench.mjs`)

| measure | value |
|---|---:|
| cases / cases with CJK | 110 / 105 |
| fallback fires (`ftsSearch(sanitizeFtsQuery) < 3`) | 110 |
| LIKE tokens total | 860 |
| tokens of 2 chars / 3 / 4 / 5 / ≥ 6 | 613 / 67 / 71 / 19 / 90 |
| cases whose tokens are **all** < 3 chars | 30 |
| cases whose tokens are **all** ≥ 3 chars (the only ones a trigram index can serve completely) | 1 |
| rows matching the LIKE (no limit), p50 / p90 / max | 213 / 2,707 / 7,435 |

### 2.4 The FTS table on the live store (copy; `sqlite3 -readonly store.db` with `dbstat`)

| object | bytes | pages (4 KiB) |
|---|---:|---:|
| `memories` | 112,132,096 | 27,376 |
| `memories_fts_data` | 25,796,608 | 6,298 |
| `memories_fts_content` | 7,909,376 | 1,931 |
| `memories_fts_docsize` | 237,568 | 58 |
| `memories_fts_idx` + `_config` | 61,440 | 15 |
| `sum(length(content))` over 22,458 rows | 6,762,894 | — |

Sync check: rows whose FTS content differs from `memories.content`: **0**. FTS rows with no matching memory: **0**.
The ~34 MB index and its write cost (three triggers) are **already paid** on every write.

## 3. Options

### 3.1 Facts that decide the design (measured on `node:sqlite` 3.54.1, node v24.22.3; CLI `sqlite3` 3.51.0)

- Trigram needs SQLite ≥ 3.34; both versions qualify. ccmem uses only `node:sqlite` (no better-sqlite3). `supportsFts`
  already probes for `fts5(…, tokenize='trigram')` in a temp table and falls back to LIKE when the probe fails.
- `memories_fts` was created without `case_sensitive`, so it runs with `case_sensitive 0`. In that mode FTS5 serves
  `LIKE` (with `case_sensitive 1` it would serve `GLOB` instead).
- **`memories_fts.content LIKE ?` returns exactly the rows `lower(content) LIKE ?` returns** (`semantics.mjs`,
  `sem2.mjs`). The test covered 30 synthetic tokens: ASCII case, `_`/`%` wildcards, 2- and 4-char CJK, emoji, `ß`, Greek,
  Turkish dotted I, the Kelvin sign, a ligature and a combining accent. There were 0 differences. FTS5 re-checks
  candidates with SQLite's own LIKE.
- **`MATCH` is not equivalent:** it matched `ÉTÉ` for `été` and `ΣΟΦΙΑ` for `σοφια` where LIKE does not. It also treats
  `_`/`%` as literal characters and matches nothing shorter than 3 characters.
- A pattern without 3 consecutive non-wildcard characters can't use the trigram index, so FTS5 scans its content
  instead. On the FTS table, `a LIKE ? OR b LIKE ?` plans as `MULTI-INDEX OR`, which is **one FTS pass per branch**.
- **`lower(c) LIKE p` ≡ `c LIKE p` when `p` comes from a JS-lowercased token** (`sem3.mjs`): 200,000 random pairs over
  an adversarial alphabet (`A a Z z _ % É é ß İ i K k 数 据 😀 Σ σ ς`, space, combining acute, `ǅ ǆ @ [` and a backtick)
  gave 0 differences. This holds under the premise in §2.2 (no ICU, no `case_sensitive_like`); with
  `PRAGMA case_sensitive_like = ON` the two differ (`'FOO' LIKE '%foo%'` → 0, `lower('FOO') LIKE '%foo%'` → 1;
  review script `rv/csl.mjs`). The shipped test keeps a seeded fuzz as a runtime canary for that premise (§6).

### 3.2 Candidates and their measured cost

Every FTS variant has the form `SELECT … FROM memories WHERE id IN (<prefilter>) AND <today's scope/status/decay/expiry
filter> AND (<today's LOWER(content) LIKE ? OR …>) ORDER BY … LIMIT ?`. The outer LIKE is the oracle's own predicate,
so the result can differ only if the prefilter **misses** a row. The outer filter removes any extra candidate.

| variant | what changes |
|---|---|
| old | nothing (today's `likeSearch`) |
| v1 | prefilter `SELECT rowid FROM memories_fts WHERE content LIKE ? OR …` (uses the index when a token is ≥ 3 chars; multi-index OR) |
| v2 | prefilter `… FROM memories_fts WHERE lower(content) LIKE ? OR …` (one FTS content pass, no index) |
| v3 | v1 when every token is ≥ 3 chars, else v2 |
| v4 | prefilter `SELECT id FROM memories_fts_content WHERE lower(c0) LIKE ? OR …` (the shadow table directly) |
| v5 | prefilter `SELECT id FROM memories WHERE LOWER(content) LIKE ? OR …` (no FTS: checks whether the outer filter was the cost) |
| v6 | v1 when every token is ≥ 3 chars, else old |
| **v8** | **old, with `content LIKE ?` in place of `LOWER(content) LIKE ?`; nothing else changes** |

Each row of the table below comes from one run. Each number is the median of 3 or 5 repetitions per prompt after one
warm-up, then p50/p90 over 110 prompts. "Identical" means the same ids in the same order, both at the caller's limit
and with no limit.

| run (script, `uptime` load at start → end) | variant | identical | p50 ms | p90 ms |
|---|---|---:|---:|---:|
| `bench.mjs`, 141.97 → 149.09 | old | — | 57.16 | 118.06 |
| | v1 | 110/110 | 117.10 | 246.74 |
| `bench2.mjs`, 149.97 → 141.97 | old | — | 48.96 | 117.67 |
| | v2 | 110/110 | 183.39 | 480.76 |
| | v3 | 110/110 | 179.86 | 471.74 |
| | v4 | 110/110 | 168.32 | 357.18 |
| | v5 | 110/110 | 159.52 | 391.00 |
| `bench3.mjs` (variants interleaved per prompt), 151.22 → 106.68 | old | — | 38.60 | 77.42 |
| | **v8** | **110/110** | **26.74** | **44.44** |
| | v6 | 110/110 | 39.49 | 71.46 |
| | old, the 1 prompt with all tokens ≥ 3 | — | 57.35 | — |
| | v6, the same prompt | — | 68.24 | — |

How to read the table: the machine's load average was 100–180 throughout (other agents' work), so absolute numbers move
by ~1.5× between runs. Compare only within one run. In each run the direction is the same.

- The prefilter variants (v2/v4/v5) all evaluate every LIKE on **every** row, including rows the scope filter would
  have skipped. Then they look up the candidates by rowid. That is more work than today's single filtered pass. Even v5,
  which never touches FTS, loses by ×3. So the cost is CPU (LIKE × tokens × rows), not page reads.
- v1 uses the index only where it can. Any 2-char token forces an FTS scan, and the OR runs one scan per branch.
- v6 only differs from old on 1 of 110 prompts, and on that prompt it was slower (one sample, so this is weak evidence).

### 3.3 Choice

**v8: in `likeSearch`, replace `LOWER(content) LIKE ?` by `content LIKE ?`.** The predicate is the same (§3.1). It
saves one `lower()` copy of each row's content per token, which is 10 copies a row at the default `max_terms`.
Measured −31% p50 and −43% p90 on the fallback query, with identical rows on 110/110 real prompts.

Before it, as a separate commit: add `, id ASC` to `likeSearch`'s `ORDER BY`. This makes the tie order not depend on the
plan, following the precedent of warm-hook spec §9 finding 5. With today's plan ties already come out in rowid order, so
criterion 3 must show 110/110 unchanged across that commit.

Rejected:
- **A trigram prefilter in any form (v1–v6):** slower on this population (§3.2). The population is 71% 2-char CJK
  tokens, and only 1 prompt in 110 is fully servable by trigrams.
- **`MATCH` instead of `LIKE`:** not equivalent (Unicode case folding, `_`/`%` literal, nothing shorter than 3 chars).
- **A bigram index for the 2-char tokens:** FTS5 has no built-in bigram tokenizer, and `node:sqlite` can't register a
  custom one. A hand-maintained `(bigram, id)` table needs a new table and triggers. That is a migration, so a frozen
  hook until `admin migrate`, plus roughly as many index rows as content characters (~6.7 M) of write amplification.
  The best it could save is the ~27 ms that v8 leaves. Not worth a migration and a person's step. If it is ever wanted,
  it needs its own spec with the migration, rollback and human step written out (ccmem CLAUDE.md Rule 13 iron rule 3).
- **Reading `memories_fts_content` directly (v4):** couples to FTS5 shadow-table internals, and it is slower anyway.

## 4. Can it ship without `admin migrate`? Yes; evidence below

- **What freezes the hooks:** `openDb({ readStale: true })` → `openFrozen` → `migrationPlan(db)`. A store counts as
  "populated and pending" when `scripts/migrations/` holds files numbered above `schema_meta.version`
  (`latestMigrationVersion()` reads that directory). Then the hooks get a read-only connection (if every pending
  migration is additive) or a `MigrationRequiredError` (if not). Nothing else in `db.mjs` causes a freeze.
- **v8 and the tie-break change one SQL string in `scripts/lib/retrieval.mjs`.** They add no file under
  `scripts/migrations/`, no `CREATE`, no trigger and no table. The live store is at version 24, and the highest file
  is `024_pi_agent_attribution.sql`. After the change both are still 24, so there is no pending plan and no freeze.
- **Old code reading the store afterwards** isn't affected: no schema object changes.
- **Deploying:** a code change under `scripts/` makes the warm service refuse (code stamp, warm-hook spec §9 finding 2)
  and the daemon restart onto the new code (`2026-11-30-daemon-code-freshness-design.md`). The hook runs inline in the
  meantime. A person has no step to run. It is still a retrieval change on every prompt, so per this round's brief it is
  merged only while a person is awake to see it go live, but nothing in it freezes.
- **For the record (§0.1):** if a future design does want a trigram path, the table it would read already exists on
  every supported store and the triggers keep it in sync without a migration (repair of missing triggers happens only on
  `admin migrate` or a new store, not on a normal open — such a design must gate on trigger health, below). That design would also be additive in the same sense. It
  could be gated per connection on `hasUsableFts(db) && ftsDiagnostics(db).trigger_health === 'ready'`, with today's
  query used otherwise.

## 5. Rollback, failure residue, write cost

- **Rollback:** revert the commit. Nothing was written, so there is nothing to undo. No config switch is proposed: the
  predicate is identical, so a switch would only add a branch to test (Rule 2).
- **Failure residue:** none. The query is read-only, with no temp table and no file.
- **Write amplification:** **zero added**. The FTS triggers and index are untouched and already paid; v8 reads less.

## 6. Equivalence criteria (each runnable; exit 0 = pass)

All of these run on a copy or a temp store, never on `~/.claude/ccmem/global.db`. Tests use `CCMEM_DATA_ROOT=<tmp>`.
Revised after the independent review (§11).

1. **Unit, synthetic** (new `tests/unit/like-search-lower.test.mjs`). It keeps today's query inline as the oracle
   (`LOWER(content) LIKE`, with the `id` tie-break). For a fixed token table it asserts that `likeSearch` returns
   identical `[id, …]` at `limit` 1, 3, 18 and ∞. The table covers: ASCII case, `_`, `%`, 2-char CJK, 4-char CJK, emoji,
   `ß`, `ÉTÉ`/`été`, Greek, dotted I, Kelvin, a combining accent, pinned, expired, archived, other-project and global
   rows. Plus:
   - **tie order:** the test store gets `CREATE INDEX … ON memories(decay_status)` and three rows tied on
     `(pinned, last_touched_at)` where the `probation` row has the smallest id. With that index the planner reads
     `decay_status = 'active'` rows first, so without `id ASC` the tied rows come back as `[2,3]` instead of `[1,2]`
     (review script `rv/red.mjs`, plan `SEARCH memories USING INDEX i_decay`);
   - **premise canary:** a 20,000-pair fuzz of `lower(c) LIKE p` vs `c LIKE p` with a **fixed seed** over the §3.1
     alphabet. It is not a proof; it fails loudly if a runtime with ICU or a connection with `case_sensitive_like`
     ever breaks the §2.2 premise.

   Command: `node --test tests/unit/like-search-lower.test.mjs`
   Mutations that must be seen red (in a `git clone --local` copy): (a) `PRAGMA case_sensitive_like = ON` on the test
   connection (red on ASCII upper case and in the canary); (b) drop `, id ASC` (red on the tie case above); (c) replace the predicate by `MATCH` on
   `memories_fts` (red on `été` and `_`).
2. **Tie-break commit is a no-regression check, not a criterion that can fail on today's data.** On the real corpus
   there are 0 cases with a tie at the `LIMIT` cut (review `rv/ties.mjs`: 41 of 110 have ties somewhere in the full list,
   0 at the cut, 110/110 same in order with and without `id ASC`). So commit 1 is checked with criterion 3:
   `--save-baseline` before, `--baseline` after, 110/110 equal. Its real guard is criterion 1(b).
3. **Real prompts** (new `docs/research/2026-12-09-like-lower-bench.mjs`; exits 1 on any difference). On a `.backup`
   copy, for every case in `~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl`, at the caller's limit and at ∞:
   - `--save-baseline <file>`: writes today's `likeSearch` id lists per case (run on the pre-change tree);
   - `--baseline <file>`: compares the current `likeSearch` against that file, exit 1 on any difference;
   - without either: compares `likeSearch` against the inline `LOWER(content) LIKE … , id ASC` oracle and prints old/new
     p50/p90 with `uptime` at start and end.
   `node docs/research/2026-12-09-like-lower-bench.mjs --store <copy> --cases <cases.jsonl> [--baseline f] > out.json; echo $?`
   Pass: exit 0 (110/110).
4. *(Removed after review.)* The warm-hook bench compares inline against service on the same tree, has no baseline mode
   and no exit code, and its output depends on ollama and `strftime('now')`. A before/after run of it cannot fail on this
   change. Instead: `likeSearch` returns a list; callers only `dedupeMerge` it, re-read the ids, and score from the rows.
   If the list is identical (criteria 1 and 3), everything downstream is identical, because nothing downstream reads
   anything else from `likeSearch` (§2.2 "Merge").
5. **No freeze possible:** `git diff --quiet main...HEAD -- scripts/migrations` exits 0, and
   `latestMigrationVersion()` on the branch equals its value on `main` (computed from a `main` checkout, not a hard-coded
   24): `node -e "import('./scripts/lib/db.mjs').then(m=>process.exit(m.latestMigrationVersion()===Number(process.argv[1])?0:1))" <main's value>`.
   Mutation: add an empty `scripts/migrations/025_x.sql` → both commands exit 1.

## 7. Performance criterion

Criterion 3's script also reports p50/p90 for old and new. Each prompt is timed with the two variants interleaved,
median of 5 repetitions after one warm-up, with `uptime` printed at start and end. Pass: new p50 ≤ 0.85 × old p50 in
the same run. (Measured here: 0.69 at load ~100–150. The threshold leaves room for noise, not for a regression.) The
handler-level number inside the service (warm-hook bench) is reported but not gated, because load on this machine
moves it by ~2×.

## 8. Out of scope

- The "and"-mode FTS query misses every CJK prompt (110/110 fall back to LIKE). Fixing that would remove most of the
  fallback's runs, which is a bigger lever than anything in this spec. But it is a relevance change
  (`2026-11-25-fts-or-relevance-gate-design.md`), not a speed one, and needs its own evaluation.
- `legacySubstringSearch`: it runs only when FTS and LIKE both return nothing, and does a JS scan of every eligible row.
- The `instr(lower(content), ?)` scan in `discriminativeTerms` (only in `fts.mode: "or"`). The same `lower()` saving
  probably applies there, but `instr` is case-sensitive, so dropping `lower()` there is **not** equivalent. It would need
  its own analysis.
- The `_`/`%`-as-wildcard quirk (§2.2).
- The hook-service files (`scripts/daemon/hook-*.mjs`, `scripts/lib/hook-service.mjs`, the vector index), which another
  agent is changing. This design touches only `likeSearch` in `scripts/lib/retrieval.mjs`, plus tests and a bench script.

## 9. Corrections to record elsewhere (not edited here: published specs only get correction sections)

- ccmem `2026-12-09-warm-hook-service-design.md` §10, "Not in this slice — LIKE fallback … A trigram FTS index would — a
  schema migration". The index already exists, and using it does not speed this fallback up (§3.2). A correction
  section should point here.
- Orca `2026-12-07-four-repository-refactor-master-design.md` §9.11 "Decided without a slice": the same sentence.

## 10. Open questions

1. **Re-measure at normal load.** Every number here was taken at load average 100–180. The direction held across three
   runs, but the size of the v8 win (≈ 12 ms p50 at the query level) should be confirmed at load < 20 before it is
   quoted in a handoff as a user-felt saving.
2. **Is the right lever the "and"-mode miss, not the fallback's speed?** 110 of 110 real prompts fall back. Making FTS
   hit for CJK prompts would skip LIKE on most prompts, but it changes which memories are injected. That is a relevance
   decision for a person. *Ruled 2026-12-09: not in this work; left to a person.*
3. **Should the `_`/`%` wildcard quirk be fixed** (`ESCAPE '\'`)? It is a visible behaviour change, so it is left to a
   person. *Ruled 2026-12-09 (main session; the person: "do it as you suggest"): not in this work; left to a person.*
4. **v6 on prompts with all tokens ≥ 3 chars** was measured on a single prompt. If English-only usage grows, measure it
   again on an English prompt set before closing the trigram path for good.

## 11. Independent review disposition (2026-12-09, session `43877970`)

An independent reviewer read this spec against the code and reran the measurements (scripts in
`/private/tmp/claude-501/s/717317115717/scratchpad/rv/`). Verdict: the design conclusions hold (trigram does not help;
dropping `LOWER()` is equivalent; `id ASC` changes nothing on the real corpus; nothing freezes); "revise the criteria,
then implement". The main session ruled (the person: "do it as you suggest"): implement as recommended (the `id ASC`
commit first, then drop `LOWER()`); §10 Q2 and Q3 are not done and stay with a person. Every finding is taken; where it
replaced text above, the text above was edited in place (this spec was not yet merged).

1. *(Important) criterion 5 was not a check.* Now `git diff --quiet main...HEAD -- scripts/migrations` plus the branch's
   `latestMigrationVersion()` compared with `main`'s (no hard-coded 24); mutation: an empty `025_x.sql` turns both red.
2. *(Important) criterion 4 could not fail.* The warm-hook bench compares inline with service, has no baseline and no
   exit code, and depends on ollama and the clock. Removed; replaced by the argument that an identical `likeSearch`
   list gives identical downstream results (§6 item 4). Chosen over adding a baseline-diff mode to that bench because the
   bench is in the files another agent is changing, and a diff mode would still need ollama to be deterministic.
3. *(Important) criteria 2/3.* The bench script gets `--save-baseline` / `--baseline`. Criterion 2 is stated as a
   no-regression check: the real corpus has 0 ties at the cut (review `rv/ties.mjs`), so it cannot go red; the tie order
   is guarded by criterion 1(b).
4. *(Important) mutation 1(b) had no red.* The test store now gets an index on `decay_status` and tied rows where the
   `probation` row has the smallest id; the reviewer showed this plan returns `[2,3]` without `id ASC` and `[1,2]` with
   it (`rv/red.mjs`).
5. *(Minor)* mutation 1(a) is `PRAGMA case_sensitive_like = ON` (not `GLOB`); the fuzz has a fixed seed and is
   described as a runtime canary for the premise; §2.2/§3.1 state the premise (no ICU, no `case_sensitive_like`) and
   that it holds for every node a hook resolves here (4 runtimes, SQLite 3.50.4–3.54.1, no ICU — reviewer's measurement);
   §0.1/§4 corrected: `reconcileFtsArtifacts` runs only on `admin migrate` or a new store; on a normal open of an
   existing store `ensureSchema` only drops the triggers when the FTS5 module is missing. Attribution: session
   `43877970`.

The two corrections in §9 (warm-hook spec §10, Orca master spec §9.11) will be recorded by the main session in an
appended section of the Orca master spec; published specs are not edited from here.

## Appendix A — measurement scripts (scratchpad) and how they were run

All against `store.db`, made with
`sqlite3 -readonly ~/.claude/ccmem/global.db ".backup '<scratchpad>/fts/store.db'"` (exit 0; 258,662,400 bytes;
`uptime` 01:30, load 23.14). Each script imports `scripts/lib/retrieval.mjs` read-only from the ccmem main checkout
(`8883821`) and opens the copy with `new DatabaseSync(store, { readOnly: true })`. Output goes to a file, which is read
back whole.

- `semantics.mjs`, `sem2.mjs`: an in-memory table `m(id, content)` plus `fts5(content, tokenize='trigram')` with the same
  documents. They compare `lower(content) LIKE '%t%'` on `m` with `content LIKE '%t%'` and `MATCH '"t"'` on the FTS table.
- `sem3.mjs`: 200,000 random `(c, p)` pairs; compares `select lower(?) like ?` with `select ? like ?`.
- `bench.mjs` / `bench2.mjs` / `bench3.mjs`:
  `node benchN.mjs store.db ~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl <ccmem checkout> > benchN.out`.
  For each case: `lim = max(18 − ftsSearch(sanitizeFtsQuery(prompt)).length, 6)` (the caller's limit with the default
  `max_per_prompt` 6). The scripts compare ids in order against `likeSearch` at `lim` and at 1e9, then time each
  variant (median of 3 reps in `bench2`, 5 in `bench`/`bench3`, after one warm-up). The variant SQL is exactly the text
  in the §3.2 table.
- Sync check: `select count(*) from memories m left join memories_fts_content c on c.id=m.id where c.c0 is not
  m.content;` → 0, and the reverse anti-join → 0.
- Plans: `explain query plan` of today's query → `SCAN memories` + `USE TEMP B-TREE FOR ORDER BY`; of an `id IN (FTS
  subquery)` form → `SEARCH memories USING INTEGER PRIMARY KEY`, `LIST SUBQUERY`, `SCAN memories_fts VIRTUAL TABLE`.
