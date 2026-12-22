# Stable-only context cue

2026-12-22 · feedback tranche · base `9b83c6d` · #701.

## Intent

When a user enables stable inline context while keeping file-based dynamic context enabled, session-start output must tell the agent that dynamic context is available in the per-session file. Otherwise PromptSubmit writes useful dynamic context that the host may never be prompted to read.

## Approaches

1. Add the file instruction only to PromptSubmit. It arrives after the prompt whose retrieval it describes and can be empty in the stable-only mode.
2. Always print both stable and file instructions. This duplicates or contradicts existing bounded file-mode output.
3. **Recommended:** have SessionStart's existing single context renderer add one concise file cue when dynamic file delivery is enabled, including when stable content is also inline. Reuse its existing byte bound and file name; do not change retrieval, selection or file-writing behavior.

## Behavior

`SessionStart` composes the stable inline block and one dynamic-file cue under the existing maximum. It does not repeat the cue if stable content is absent and the current file-mode output already contains it. With `file_based:false`, no cue appears. PromptSubmit continues to write the dynamic file and return no duplicate inline dynamic body in stable-inline mode. Empty stable selection does not suppress the file cue when file delivery is enabled.

The cue describes when the file is populated (after prompts) and where it is; it must not claim the host read the file. It must fit through the existing UTF-8-safe context renderer and must not truncate the stable payload ahead of the cue without the renderer's established policy.

## Boundaries

No change to memory selection, retrieval order, total context cap, file lifetime, hook environment or provider behavior. No claim about host compliance, compaction or cache effects. Synthetic isolated roots only.

## Acceptance evidence

Invoke the real hook CLI with `file_based` on and stable inline enabled. Assert SessionStart contains the stable text and one precise dynamic-file cue; a subsequent PromptSubmit writes the matching dynamic file and returns no duplicate dynamic body. Cover an empty stable result, an existing ordinary file-mode case (no duplicate cue), `file_based:false`, and a UTF-8 cap boundary. The exact cue test and file observation must independently fail if the cue is removed or the file is not written.

## Independent review disposition (2026-12-23)

`inline_stable` and `inline_retrieved` are independent modes; legacy `inline_bounded:true` can enable both. The cue is owned by SessionStart whenever dynamic file delivery is enabled (including stable + retrieved inline and empty stable selection), exactly once. Keep the stable 4 KiB section limit distinct from the actual 10,000 UTF-16-code-unit additionalContext limit; test the assembled output and established oversized fallback, not just stable section bytes. Preserve file_based:false.