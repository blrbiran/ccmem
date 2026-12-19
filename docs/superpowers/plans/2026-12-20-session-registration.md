# Plan: every hook registers the session's transcript (spec transcript cursor Rev7 + review)

1. `scripts/lib/session-context.mjs`: `TRANSCRIPT_PATH_ASSIGN` (the path-preserving SQL fragment for the conflict clause)
   and `registerSession(db, { sessionId, projectKey, attribution, transcriptPath, parser })`.
2. `session-start.mjs`, `prompt-submit.mjs`: delete both `upsertSessionContext`; each of the four sites calls
   `registerSession` with `hookData.transcript_path` and the parser (`hookData.ccmem_agent ?? 'claude-code'`).
3. `stop.mjs`: the conflict clause uses the shared fragment for `transcript_path`/`transcript_agent`.
4. `summarize-queue.mjs`: drop the legacy exclusion from the sweep's candidate query; update its comment.
5. Tests (`tests/unit/session-registration.test.mjs`): C1 (both hooks × both modes, via the handlers), C2, C4 (legacy seeded),
   C5, C6; C3 end to end through `scripts/hook.mjs stop` with a held write lock (busy) then the sweep. Adjust the
   stop-sweep criterion-2 legacy case.
6. Mutations in a `git clone --local` copy: drop the path from `registerSession`; unconditional path write in
   `registerSession`; unconditional path write in Stop; drop one registration site; reinstate the legacy exclusion.
7. Full suite (`npm test`), merge `--ff-only`, restart the daemon, read back.
