# pi and omp memory coverage, and honest attribution for an unknown agent

Status: draft for independent review. Session `eea3b4cf`, 2026-12-01. Scope: tester issues #577 and #579
(`orca_archived_files/issue-20261023.md`). Source observation: ccmem `main` at `7f8cdcf`. No code is written by this
document; nothing here has run against a real agent directory or the production database except the read-only
measurements named in §1.

## 1. The defect, read from code

- **omp drops the per-prompt injection.** `integrations/omp/ccmem-extension.ts:183-192`: the `before_agent_start`
  handler awaits `runHook('prompt-submit', …)`, discards its stdout and returns `undefined`; the header comment
  (`:13-14`) says "returns nothing". So `injection.inline_bounded` (spec `2026-11-25-bounded-inline-injection-design.md`)
  has no effect on omp: the bounded `additionalContext` prompt-submit builds (`scripts/handlers/prompt-submit.mjs:165`)
  never reaches the model. The session-start branch (`:160-179`) does forward its output, via `pi.sendMessage(…,
  { deliverAs: 'nextTurn' })`.
- **pi has no adapter.** `integrations/` holds only `omp/`; `scripts/lib/install/` holds `codex.mjs`, `omp.mjs`,
  `manifest.mjs`; `scripts/cli.mjs:363` `INSTALL_TARGETS = ['codex', 'omp']`; `scripts/hook.mjs:4`
  `KNOWN_AGENTS = ['claude-code', 'codex', 'omp']`.
- **An unknown agent is recorded as Claude Code.** `scripts/hook.mjs:9-20` maps an unrecognised `--agent` to
  `'claude-code'`; that one value then drives both *behaviour* (output shape, compaction wording
  `session-start.mjs:26-30`, transcript format `transcript.mjs:29-36,131-143`) and *attribution* (`session_context.agent`
  in all three handlers, `recent_injections.agent` via `writeRecentInjection` (`session-start.mjs:175,179`,
  `prompt-submit.mjs:128`), `memory_feedback.agent` (`prompt-submit.mjs:146-154`), the
  `summarize_pending` payload `stop.mjs:96`, and from there `memories.origin_agent` via
  `daemon/tasks/summarize-pending.mjs:272,440`).
- **Nothing reports "running but zero coverage"** (#579). `admin diagnose` has no per-agent coverage section.

Constraints found while reading:

- CHECKs: `memories.origin_agent CHECK (origin_agent IN ('claude-code','codex','omp'))` (migration 017);
  `recent_injections.agent` and `memory_feedback.agent CHECK (agent IS NULL OR agent IN (…same three…))` (023).
  `session_context.agent` is **unconstrained** (017). A NULL passes all three CHECKs.
- Production DB, measured 2026-12-01 with `sqlite3 -readonly ~/.claude/ccmem/global.db` (schema version 23):
  `memories` 20,255 rows (≈130 MB of pages by `dbstat`), `recent_injections` 1,037, `memory_feedback` 9,427; file
  1,752,047,616 bytes (`ls -la`), most of it `tasks` (≈778 MB) and `audit_log` (≈706 MB). `memories` carries three FTS
  triggers (`memories_ai/ad/au`, recreated by `db.mjs:15-18`) and three indexes; no other table `REFERENCES memories`.
  `session_context` by agent: NULL 471, claude-code 202, codex 30, omp 7.
- omp: the global package is 18.17.0, but the `omp` on `PATH` is a compiled binary reporting `omp/19.0.1`
  (`omp --version`). 18.17.0 `src/extensibility/extensions/types.ts:1747-1751`: `BeforeAgentStartEventResult {
  message?: CustomMessagePayload; systemPrompt?: string[] }`; `CustomMessagePayload` (`@oh-my-pi/pi-tui
  src/chat/messages.ts:42-44`) is `string | Partial<Pick<CustomMessage, 'customType'|'content'|'display'|'details'|
  'attribution'>>`, normalised with `display` defaulting to false; `runner.ts:2500-2535` pushes every returned
  `message`. The 19.0.1 binary contains the same loop (`if (p.message) u.push(p.message)`, found with `grep -a`).
  Handlers run under a 30 s timeout (`runner.ts:148`).
- pi 1.6.0 (`dist/core/extensions/types.d.ts`): `session_start {reason: startup|reload|new|resume|fork,
  previousSessionFile?}` (:595); `session_shutdown {reason, targetSessionFile?}` (:657);
  `before_agent_start` is a union on `messageType: 'user' {prompt}` | `'custom' {message}` (:748-762) and returns
  `{ message?: Pick<CustomMessage,'customType'|'content'|'display'|'details'>; systemPrompt?: string }` (:1145);
  `agent_settled {aborted}` fires after a run fully settles (:821); `sendMessage(msg, {deliverAs?: steer|followUp|
  nextTurn})` (:350). `ctx` has `cwd`, `mode: tui|rpc|json|print`, `sessionManager` = read-only `getSessionId`,
  `getSessionFile`, `getEntries`, `getHeader`, … (`session-manager.d.ts:178`). pi's runner awaits
  `before_agent_start` handlers with **no timeout** (`runner.js` ~1150). Extensions are `~/.pi/agent/extensions/*.ts|.js`
  loaded by jiti (`loader.js:608,707`); the agent dir is `PI_CODING_AGENT_DIR` else `~/.pi/agent` (`dist/config.js:510`).
- pi session files (`~/.pi/agent/sessions/<cwd>/<ts>_<uuid>.jsonl`, 8 on this machine, keys only inspected): a
  `session` header (version 3), then `{type, id, parentId, timestamp, …}` entries — `message` with role
  `user|assistant|toolResult|system`, `custom_message`, `model_change`, `thinking_level_change`, `context_edit`. This is
  the omp tree format minus the leading `title` slot, plus a `system` role that `normalizeOmpEntry` already drops
  (`transcripts/omp.mjs:51`). Custom messages are not `type: 'message'`, so ccmem's own injected text is not read back.

## 2. Design

### 2.1 omp: return the prompt-submit context

`before_agent_start` keeps awaiting the hook (bounded by the extension's `timeoutMs`, 5 s) and returns
`{ message: { customType: 'ccmem', content: additionalContextOf(stdout), display: false } }` when that string is
non-empty, else `undefined`. No `systemPrompt` is ever returned. With `inline_bounded=false` (the default) the hook
emits an empty `additionalContext`, so the default behaviour is unchanged. The returned message is persisted in the
session as a `custom_message`, as Claude Code persists `UserPromptSubmit` context; the transcript reader drops it (§1),
so the learner never re-learns injected memories. The header comment (`:13-14`) is corrected.

**Not adopted:** #579's "non-blocking, latest-only delivery" (criterion 5). Injected context must exist before the
turn starts; a fire-and-forget hook cannot return it. The bound stays the existing per-call kill at `timeoutMs`.

### 2.2 One hook-runner core, two thin adapters

`runHook`, `additionalContextOf`, `sessionInput` and the skip rule move from `integrations/omp/ccmem-extension.ts`
into `integrations/shared/hook-runner.ts` (erasable TypeScript, so Node's type stripping still imports it in tests;
Bun and jiti both resolve `.ts` specifiers). `runHook` takes the agent id (`'omp' | 'pi'`) that it passes as
`--agent`. `integrations/omp/ccmem-extension.ts` keeps its export `createCcmemExtension` and event mapping;
`integrations/pi/ccmem-extension.ts` adds `createCcmemPiExtension` with the same options. Installed loaders are
unchanged in shape, so an existing omp install keeps working without a reinstall.

pi event mapping:

| pi event | ccmem | notes |
|---|---|---|
| `session_start` (any reason) | `session-start` | sent once per session as a hidden `nextTurn` message. pi rebuilds the extension runtime on reload/new/resume/fork, so an in-memory set is not enough: skip when `sessionManager.getEntries()` already holds a `custom_message` with `customType: 'ccmem'` |
| `before_agent_start`, `messageType: 'user'` | `prompt-submit` | returns the §2.1 message; `messageType: 'custom'` runs nothing |
| `agent_settled` | `stop` | `transcript_path = getSessionFile()`; an in-memory session (`undefined`) is refused by `stop.mjs` as today (#496) |
| `session_shutdown` | — | the last run already settled; no second stop |

Skip rule for pi: `ctx.mode === 'print'` or `CCMEM_INTERNAL=1` (pi exposes no subagent kind). Because pi applies no
handler timeout, the core's `timeoutMs` kill is the only bound and must stay on every pi call.

### 2.3 Install, uninstall, status

`scripts/lib/install/pi.mjs` mirrors `omp.mjs` line for line: `getPiAgentDir(env)` = `CCMEM_PI_AGENT_DIR`, else
`PI_CODING_AGENT_DIR` (resolved), else `~/.pi/agent`; loader `<agentDir>/extensions/ccmem.ts` importing
`integrations/pi/ccmem-extension.ts`; manifest `<dataRoot>/installs/pi.json` written first; backup
`ccmem.ts.bak.<ms>` (pi's discovery only takes `.ts`/`.js` names, `loader.js:608`); new dirs `0700`, files `0600`,
existing modes kept. `INSTALL_TARGETS` gains `'pi'`; the CLI branches copy the omp ones. Note the shared
`PI_CODING_AGENT_DIR`: omp's `getOmpAgentDir` also honours it (`omp.mjs:50`), so a person who sets it gets both
loaders in one directory; the install message prints the resolved directory, as omp's does. "Status" is the coverage
section of §2.6 — there is no `install status` verb today and none is added. CLAUDE.md Rule 13's table and rule 6
gain the pi writer and `CCMEM_PI_AGENT_DIR`.

### 2.4 hook.mjs and the transcript reader

`KNOWN_AGENTS` gains `'pi'`; `COMPACTION_WORDING.pi = omp's wording`. The transcript reader treats `pi` exactly as
`omp` at each `agent === 'omp'` branch (`transcript.mjs:36,140,207,275`) through one predicate `isTreeSession(agent)`.

**Daemon summarizer backend:** none is added for pi. `llm.backend` names the CLI that *runs* the summarizer LLM
(`backend-state.mjs:9`); which agent *wrote* a transcript is a separate fact carried in the task payload and only
selects the parser. A pi-only machine with none of claude/codex/omp installed would have no backend — out of scope (§3).

### 2.5 Attribution

Two values leave `parseAgentArg` instead of one: `behaviour` (drives output, wording, transcript format) and
`attribution` (written to the four columns and the metrics line).

| `--agent` | behaviour | attribution | stderr |
|---|---|---|---|
| absent (Claude Code plugin) | `claude-code` | `claude-code` | — |
| `claude-code`/`codex`/`omp`/`pi` | itself | itself | — |
| anything else, `<v>` | `claude-code` | **NULL** | `ccmem: unrecognised --agent '<v>'; using Claude Code's output, not attributed` |

`hookData.ccmem_agent` stays the behaviour value (every existing reader keeps working); `hookData.ccmem_attribution`
is new and is what `upsertSessionContext`, the injection/feedback inserts and `_metricFields.agent` write. The metrics
line for an unrecognised value also carries `agent_unrecognised: '<v>'` (truncated to 64 chars). The `summarize_pending`
payload keeps `agent` (parser choice) and gains `origin_agent` (attribution); the daemon writes
`'origin_agent' in payload ? payload.origin_agent : agent` — a task queued by an older build has no key and keeps
today's meaning. No `unknown:<v>` string is stored anywhere (the CHECKs reject it; human ruling this session, which
supersedes #577 criteria 4 and 6).

**How pi itself is attributed.** Two options were weighed.

*(a) Migration 024 admits `'pi'`.* SQLite cannot alter a CHECK. ccmem has so far avoided rewriting a CHECK (the
`tasks.status` 'skipped' workaround, `daemon/loop.mjs:486-509`). But all three constrained columns carry a
*column-level* CHECK, which `ALTER TABLE … DROP COLUMN` permits dropping with its column, so no 12-step table rebuild
is needed. Per column: `ADD COLUMN <c>_v24 TEXT CHECK (<c>_v24 IS NULL OR <c>_v24 IN ('claude-code','codex','omp',
'pi'))`; `UPDATE … SET <c>_v24 = <c>`; `DROP COLUMN <c>`; `RENAME COLUMN <c>_v24 TO <c>`. The table, its ids,
`sqlite_sequence`, indexes and the FTS triggers stay (none names these columns; `memories_au` fires only on
`UPDATE OF content`). Cost: one rewrite of `memories` (≈130 MB) plus two small tables inside one transaction; the
standard pre-migration `VACUUM INTO` backup of the 1.75 GB file; needs SQLite ≥ 3.35 (Node here bundles 3.53.4). Like
every migration it turns every hook into a no-op on every agent until the person runs `ccmem admin migrate`
(`db.mjs:702-709`), and every future agent costs another migration unless the CHECK is dropped instead of widened.

*(b) NULL for pi too; `'pi'` only in `session_context.agent`, the task payload and metrics.* No migration, no risk to
data, ships at once. But NULL in the three columns would then mean legacy, unrecognised, human `save`, **and** pi;
every per-agent query would have to remember to join `session_context` — the very join #576's spec rejected as the
attribution source (`2026-11-30-expiry-and-attribution-design.md:17-18`) — and a plain `GROUP BY agent` would silently
lump pi with "unknown". #577/7 and #579/3 assert `recent_injections.agent = 'pi'` directly.

**Recommendation: (a)**, as the add–copy–drop–rename migration above, rolled out under Rule 13 (§4). The person's stated
goal is per-agent analysis ("能分析、能定量"); (b) makes it silently wrong for exactly the agent being added, while
(a)'s risk is a bounded, backed-up, copy-rehearsed column rewrite of ≈30 k rows with a whole-file rollback. Rollback:
stop all clients, restore `global.db.bak.<ms>`; or, on a copy, reverse the four steps with the old CHECK after
`UPDATE … SET <c> = NULL WHERE <c> = 'pi'` (that loses pi attribution, stated in the migration header).

### 2.6 diagnose: coverage and unrecognised calls

`admin diagnose` gains an `agents` section, one row per agent in `claude-code, codex, omp, pi`:

- `sessions_on_disk_7d`: session files modified in the last 7 days under the agent's own session dir (codex
  `${CODEX_HOME:-~/.codex}/sessions`, omp `<omp agent dir>/sessions`, pi `PI_CODING_AGENT_SESSION_DIR` else
  `<pi agent dir>/sessions`, claude-code `~/.claude/projects`), counted by `stat` only — no file is read. A missing dir is
  `0`. (Not magpie's `usage.jsonl`: that is a third-party file absent on other machines.)
- `ccmem_sessions_7d`: `session_context` rows with that `agent` and `updated_at` in the window.
- `installed`: `installs/<agent>.json` present and its target file present (claude-code: `n/a`).
- `next`: when `sessions_on_disk_7d > 0` and `ccmem_sessions_7d = 0`, the line reads
  `<agent>: running but zero coverage — <n> sessions on disk, 0 seen by ccmem; run \`ccmem install <agent>\``
  (or, when installed, "installed but no hook has run — restart <agent>"). Counts are reported, not ratioed: omp's
  dir also holds subagent sessions ccmem skips on purpose.

Plus one line from `readMetricsLines(days)`: `N hook calls from an unrecognised agent '<v>'` per distinct value,
omitted when zero. `--json` carries both as arrays (`agents[]` with the four fields; `unrecognised_agents[]` with
`value`, `calls`).

## 3. Out of scope

A pi daemon backend; non-blocking hook delivery (§2.1); cross-agent recall ranking (#578); running `install` against
any real agent directory (only the person does, CLAUDE.md Rule 13.6); Orca's own `orca-*.ts` extensions; Claude Code's
plugin shape; back-filling attribution of existing NULL rows.

## 4. Rollout

1. Merge with `npm test` green; no production write by an agent.
2. Rehearse 024: `ccmem admin daemon stop`; copy `global.db` (+ `-wal`/`-shm`) to a temp data root; run
   `CCMEM_DATA_ROOT=<tmp> ccmem admin migrate`; compare row counts of the three tables, `memories_fts` row count,
   trigger names and `PRAGMA integrity_check` before/after; record commands and outputs with the commit.
3. Person runs `ccmem admin migrate` on the real data root (it writes `global.db.bak.<ms>` first; ≥1.75 GB free disk
   needed), then `ccmem admin daemon start` and confirms `admin daemon status` reports the new code. Steps 1–3 in one
   sitting: from merge to migrate, hooks are off on every agent.
4. omp: no reinstall (the loader imports the repo file); new omp sessions pick it up.
5. pi: the person runs `ccmem install pi`, then starts a new pi session; `admin diagnose` shows pi's coverage row.

## 5. Acceptance criteria

Each runs on temp `CCMEM_DATA_ROOT` / `CCMEM_OMP_AGENT_DIR` / `CCMEM_PI_AGENT_DIR` / `HOME`; each names the mutation
that must turn it red, and that red must be seen before the criterion counts.

1. omp `before_agent_start` with a stub hook printing `additionalContext: "X"` resolves to exactly
   `{message:{customType:'ccmem',content:'X',display:false}}`; with `""` it resolves `undefined`.
   *Mutation:* restore `return undefined` after the await → red; drop the empty check → the `""` case red.
2. Real `hook.mjs` on a seeded temp DB: `inline_bounded=true` ⇒ the omp handler's message `content` equals the hook's
   stdout `additionalContext` and is non-empty; `false` ⇒ `undefined`. *Mutation:* make prompt-submit ignore
   `inline_bounded` → red.
3. A `custom_message` with `customType:'ccmem'` in an omp and in a pi fixture is absent from `parseTranscript` output.
   *Mutation:* map `custom_message` to a user entry in `normalizeOmpEntry` → red.
4. Exactly one `spawn` call site exists under `integrations/` (in `shared/hook-runner.ts`), counted by a test reading
   the sources. *Mutation:* paste a copy of `runHook` into the pi adapter → red.
5. pi adapter with a fake API: `session_start` sends one hidden `nextTurn` message; a second `session_start` whose
   `getEntries()` already holds a ccmem `custom_message` sends none; a `user` `before_agent_start` spawns `prompt-submit
   --agent pi`; a `custom` one spawns nothing; `agent_settled` spawns `stop` with `getSessionFile()`; `mode:'print'`
   spawns nothing. *Mutation:* one per branch (drop the entries check; drop the `messageType` guard; map stop to
   `session_shutdown`; drop the print skip) — each red.
6. A stub hook that never exits: every pi and omp handler resolves within `timeoutMs + 500 ms` and the child got
   SIGKILL. *Mutation:* remove the timer → red (test deadline).
7. `install pi` writes `<dir>/extensions/ccmem.ts` (mode `0600`) and `installs/pi.json`; a second install reports no
   change; `uninstall pi` removes both; a sibling `orca-agent-status.ts` and `magpie.ts` are byte-identical (sha256)
   throughout; a pre-existing `ccmem.ts` is restored from its `.bak`. *Mutation:* skip manifest removal on uninstall → red.
8. `getPiAgentDir`: `CCMEM_PI_AGENT_DIR` beats `PI_CODING_AGENT_DIR` beats `~/.pi/agent`. *Mutation:* swap the first two → red.
9. `hook.mjs --agent pi` session-start → prompt-submit → stop on a migrated temp DB: `session_context.agent`,
   `recent_injections.agent`, `memory_feedback.agent` are `'pi'`; the queued payload has `agent:'pi'`,
   `origin_agent:'pi'`. *Mutation:* remove `'pi'` from `KNOWN_AGENTS` → red.
10. A synthetic pi fixture (version-3 header, a branch, a `system` message) parses to the same entries as the
    equivalent omp fixture. *Mutation:* leave `pi` out of `isTreeSession` → red.
11. `--agent bogus` prompt-submit and session-start: stdout byte-identical to the no-`--agent` run on the same input;
    `session_context.agent`, `recent_injections.agent`, `memory_feedback.agent` are NULL; the metrics line has
    `agent:null, agent_unrecognised:'bogus'`; a stop queues `agent:'claude-code', origin_agent:null`, and the daemon
    run of that task writes `memories.origin_agent` NULL. *Mutation:* write `behaviour` instead of `attribution` → red.
12. No `--agent` still attributes `claude-code` everywhere (existing `hook-agent-arg.test.mjs:85-142`).
    *Mutation:* treat absent as unrecognised → red.
13. `admin diagnose` after two `--agent bogus` calls prints `2 hook calls from an unrecognised agent 'bogus'`; `--json`
    has `unrecognised_agents:[{value:'bogus',calls:2}]`. *Mutation:* drop the counter → red.
14. Temp HOME with one fresh file in the pi session dir, no install, no rows: diagnose prints
    `pi: running but zero coverage — 1 sessions on disk, 0 seen by ccmem; run \`ccmem install pi\``, and `--json`
    `agents[]` has `{agent:'pi', sessions_on_disk_7d:1, ccmem_sessions_7d:0, installed:false, next:…}`.
    *Mutation:* remove the zero-coverage branch → red.
15. Migration 024 on a v23 fixture with rows in all three tables and a populated FTS index: `'pi'` inserts succeed in
    each column, `'bogus'` is rejected; per-table `(id, column)` hashes equal before/after; `memories_fts` count equal
    and a known `MATCH` still returns its row; the three triggers exist; `integrity_check` is `ok`; version is 24; a
    `.bak.<ms>` exists. *Mutation:* delete the `UPDATE … SET <c>_v24 = <c>` copy → hash red; omit `'pi'` from one
    CHECK → insert red.
16. Regression: the codex and omp install/uninstall tests and `e2e-codex-omp.mjs` pass unchanged; `installs/codex.json`
    bytes unchanged.

## 6. Open questions for the person

1. Approve (a), a production schema migration with whole-file rollback, over (b)? (Irreversible ⇒ yours to decide.)
2. Under (a): widen the CHECK to add `'pi'` (each later agent needs another migration) or drop the three CHECKs and
   rely on `hook.mjs` normalisation (no future migration, weaker guard)? This draft widens.
3. #579 criterion 5 (non-blocking delivery) is rejected in §2.1 because inline context must precede the turn; and
   #577 criteria 4/6 (`unknown:<v>`) are superseded by your NULL ruling. Confirm both, so the tester's ledger can be
   updated.

## Review round 1 — 2026-12-01 (binding; folded in by session eea3b4cf)

An independent review found this design "phase 1: ready with amendments". The text above is kept verbatim; where it
disagrees with this section, this section wins.

1. **Two phases.** Phase 1 ships with no schema migration. Phase 2 is migration 024 (§2.5 option (a): widen the three
   CHECKs to admit `'pi'`), held for the person's approval (§6 Q1/Q2); nothing of phase 2 is implemented now.
   Criterion 15 and rollout steps 2–3 of §4 belong to phase 2.
2. **One mapper.** `storableAgent(a)` returns `a` when it is in the CHECK set (`'claude-code'`, `'codex'`, `'omp'`),
   else NULL. It is used at the three CHECKed write sites: `memories.origin_agent` (via the daemon),
   `recent_injections.agent`, `memory_feedback.agent`. In phase 1 pi writes `'pi'` to `session_context.agent` (no
   CHECK) and to metrics, NULL elsewhere. The queued `summarize_pending` payload carries `{agent:'pi',
   origin_agent:null}`, and the daemon (`scripts/daemon/tasks/summarize-pending.mjs:272,440`) honours
   `'origin_agent' in payload`, so it never writes `'pi'` into a CHECKed column. Attribution is never read through
   `?? 'claude-code'` (`stop.mjs:21`, `session-start.mjs:95`, `prompt-submit.mjs:57`, `hook.mjs:82`
   `withAgentMetric`). A missing `--agent` still means claude-code; an unrecognised one is NULL attribution with a
   stderr warning and a metrics `agent_unrecognised` field.
3. **Rollout order.** The daemon restart (new daemon code) must happen before a person runs `ccmem install pi`;
   otherwise an old daemon takes `payload.agent = 'pi'` as the origin (`summarize-pending.mjs:272`), parses the
   transcript with a reader that does not know pi, and any insert it attempts fails the `origin_agent` CHECK.
4. **pi "once per session".** `deliverAs:'nextTurn'` only queues, and `/reload` re-fires `session_start` on the same
   session, so "a `custom_message` already in `getEntries()`" is not a reliable marker. When the instruction is sent,
   the adapter writes a non-context marker with `appendEntry` and checks it on the active branch (`getBranch()`). The
   session-start marker has its own customType (`ccmem-instruction`), distinct from per-prompt injections (`ccmem`).
5. **Shared agent dir.** `ccmem install pi` refuses when its resolved extensions directory equals omp's (both honour
   `PI_CODING_AGENT_DIR`; both would write `extensions/ccmem.ts`).
6. **Diagnose coverage** extends the existing `codexSessionReach` (`scripts/lib/admin/diagnose.mjs:1280-1336`,
   `codex_sessions_24h`, `cli.mjs:1599`) to pi and omp instead of adding a parallel `agents` mechanism, with the same
   mode guard (null when the mode is not active). §2.6's separate `agents[]` section is replaced by this.
7. **Skip rule.** pi sessions in `print` or `json` mode are skipped (as omp skips `print`); `tui` and `rpc` are served.
   Subagents / `CCMEM_INTERNAL=1` are skipped as omp does.
8. **omp's change of behaviour** (returning the injection) is real only when `injection.inline_bounded` is on or
   `file_based=false`; with the defaults the hook's `additionalContext` is empty and omp behaves as before.
9. **Criteria fixes.** C3's fixture text must not contain a `CCMEM_MARKERS` string (so the drop is the entry type, not
   the marker filter). C10 asserts a literal expected entry list, not only pi == omp. C9 gets a phase-1 variant:
   `recent_injections.agent`, `memory_feedback.agent`, `memories.origin_agent` NULL; `session_context.agent` `'pi'`;
   payload `origin_agent:null`. New criteria: the "installed but no hook has run" line; the unrecognised-agent stderr
   warning; diagnose under mode off/shadow (coverage null).
10. **Docs.** README section "Codex CLI and OMP" (`README.md:180-204`) gains pi; CLAUDE.md Rule 13's table gains the pi
    row (`installs/pi.json`, `CCMEM_PI_AGENT_DIR`, `~/.pi/agent/extensions/ccmem.ts`).

## Review round 2 — 2026-12-01 (code review of the phase-1 branch; folded in by session eea3b4cf)

Text above is kept verbatim; where it disagrees with this section, this section wins.

1. **Diagnose wording.** pi and omp session headers carry no mode (`type, version, id, timestamp, cwd`, read from this
   machine's files), so the 24 h count cannot exclude omp print runs or pi print/json runs, which the adapters skip on
   purpose. The omp/pi line therefore always reads `<agent>: extension installed | extension not installed (ccmem
   install <agent>); last 24h N sessions on disk (includes <print | print/json> runs, which ccmem skips), M seen by
   ccmem`. The "running but zero coverage" and "installed but no hook has run — restart" lines (§2.6, review round 1
   item 9) are withdrawn: neither can be backed by this count.
2. **Two-sided shared-directory refusal.** `install pi` and `install omp` both refuse when their loader path equals the
   other agent's install-record `target`, or the other agent's resolved directory. For `install omp` the resolved pi
   directory counts only when `CCMEM_PI_AGENT_DIR` is set: with `PI_CODING_AGENT_DIR` alone pi resolves to omp's
   directory, and refusing then would break the omp-only setup pinned by `install-omp.test.mjs` ("writes into
   PI_CODING_AGENT_DIR when CCMEM_OMP_AGENT_DIR is unset").
3. A manual `admin cron run summarize_pending --session <id>` payload carries `origin_agent: storableAgent(
   session_context.agent)`, so a NULL-agent or pi session is not attributed to claude-code.

## Implementation — phase 2, migration 024 (2026-12-02; branch `feat/migration-024-pi`)

Text above is kept verbatim. The person approved §6 Q1 (a) and Q2 "widen the CHECK" on 2026-12-01 (Orca session
`eea3b4cf`'s successor, relayed to the implementing agent).

1. `scripts/migrations/024_pi_agent_attribution.sql` is §2.5's add–copy–drop–rename per column. One addition: DROP/RENAME
   COLUMN re-checks every trigger in the schema, so a store whose canonical `memories_ai` outlived `memories_fts`
   (`ftsDiagnostics` "repair-needed") failed with `no such table: main.memories_fts`, and the FTS repair only runs after
   the migration. 024 therefore drops `memories_ai/ad/au` before the first rebuild and recreates them with `db.mjs`'s
   canonical SQL after the last; no FTS row is touched. `PRAGMA legacy_alter_table=ON` was tried and does not help
   (DROP COLUMN fails with "SQL logic error" under it, SQLite 3.50.4 and 3.53.4).
2. `STORABLE_AGENTS` gains `'pi'` as a constant: the code ships with 024 and `openDb` refuses every write to an older
   store, so no process running it writes a v23 store.
3. Rehearsal (§4 step 2) at commit `803c1fb`, on a copy made with `sqlite3 -readonly ~/.claude/ccmem/global.db ".backup
   <tmp>/global.db"` while the daemon ran (its `daemon_lock` row was deleted in the copy only), then `CCMEM_DATA_ROOT=<tmp>
   HOME=<tmp> bin/ccmem admin migrate`: rows `memories` 20,406, `recent_injections` 1,132, `memory_feedback` 9,517,
   `memories_fts` 20,406 — equal before and after, as are sha3 hashes of `(id, column)` per table, `sqlite_sequence`,
   trigger names `memories_ad,memories_ai,memories_au`, index names and `PRAGMA integrity_check` = `ok`; schema 23 → 24.
   `admin migrate` took 11.85 s wall (`/usr/bin/time -l`, load average ≈ 30); the copy's directory peaked at 3,417,120 KB
   against 1,720,356 KB before (`du -sk`, 0.2 s sampling), i.e. ≈ 1.7 GB extra, mostly the 1,582,768,128-byte
   `global.db.bak.<ms>`. Rollback (2) from the header, run on the migrated copy, took 2.58 s and restored every number
   above exactly. The copy was deleted afterwards.

## Correction (2026-12-03, Orca session `c9926f89`, implementing subagent, Claude Opus 5.5; on `8ad5126`)

The text above is kept as written. Two places in it record the old pi rule, "`before_agent_start` with `messageType:
'custom'` runs nothing": the §2.2 table row (`messageType: 'custom'` runs nothing) and §5 criterion 5 ("a `custom` one
spawns nothing"). That rule was changed by commit `a8ec5fd`, `fix(pi): a run started by another extension's message runs
the prompt hook; diagnose names agents with no prompt coverage (#579)`. Measured cause, from that commit: every pi
session on the machine was a cafe barista whose turns start from another extension's custom message
(`pi.sendMessage(…, { triggerTurn })`), so pi ran `session-start` and never `prompt-submit` (metrics.jsonl over 14
days: pi 37 `session_start` / 0 `prompt_submit`).

The rule now (`integrations/pi/ccmem-extension.ts`): pi's `before_agent_start` runs `prompt-submit --agent pi` for every
run that starts from text -- a typed prompt (`messageType: 'user'`), or a custom message's text (`messageType:
'custom'`: string content, or its text blocks joined) -- **except** ccmem's own message type (`customType: 'ccmem'`),
which still runs nothing. Criterion 5's "a `custom` one spawns nothing" holds only for a ccmem custom message.

Not fixed, and not changed by that commit: **omp** does not fire `before_agent_start` at all for turns another extension
starts (`sendMessage` with `triggerTurn`), so those omp runs still get no `prompt-submit`. Read in
`@oh-my-pi/pi-coding-agent` 18.17.0's source; the installed 19.4.1 is a compiled binary and was not checked.
`admin diagnose` warns for an agent with session starts but no prompt hooks in its window, which is how an omp session
of that kind shows up.

## Correction 2 (2026-12-03, Orca session `c9926f89`, implementing subagent, Claude Opus 5.5; on `49bb69c`)

The text above, the first correction included, is kept as written. The first correction says omp does not fire
`before_agent_start` for a run another extension starts, read in `@oh-my-pi/pi-coding-agent` 18.17.0, and that the
installed 19.4.1 was not checked. Checked now, in the 19.4.1 binary's embedded source: such a run (`#sendCustomMessage`
with `triggerTurn`) prepares the agent start, and so fires `before_agent_start`, only when the message is user-attributed
and displayed (`isUserAuthoredQueuedMessage`); an extension's message defaults to attribution `agent`, so cafe's orders
still fire none. Shown against the real omp 19.4.1 in RPC mode, with a local stand-in endpoint (no model call) and a
probe extension sending orders the way cafe does (`sendMessage(…, { triggerTurn: true, deliverAs: 'followUp' })`): the
run fires `agent_start`, then the awaited `context` event with the order as its last message, before the model request.

The rule now (`integrations/omp/ccmem-extension.ts`, commit `fix(omp): a run started by another extension's message
runs the prompt hook from the context event (#579)`): `agent_start` arms unless `before_agent_start` ran for that run; the
run's first `context` call runs `prompt-submit --agent omp` for the last message when it is a custom message other than
ccmem's own, with its text (string content, or its text blocks joined). A `context` result lasts one model call, so the
hook's context, when non-empty, is put back right after its order on every later call of the session's process. A
message steered into a running run (no `agent_start` before it) runs nothing, as in pi. Real run, same setup: with
`49bb69c`'s extension, 2 orders gave 0 omp `prompt_submit` rows in metrics.jsonl; with the change, 2 orders and a typed
prompt gave 3, and each order's request carried the retrieved memory right after the order.
