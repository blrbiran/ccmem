# CLAUDE.md

These rules apply to every task in this project unless explicitly overridden.
Bias: caution over speed on non-trivial work. Use judgment on trivial tasks.

## Rule 1 — Think Before Coding
State assumptions explicitly. If uncertain, ask rather than guess.
Present multiple interpretations when ambiguity exists.
Push back when a simpler approach exists.
Stop when confused. Name what's unclear.

## Rule 2 — Simplicity First
Minimum code that solves the problem. Nothing speculative.
No features beyond what was asked. No abstractions for single-use code.
Test: would a senior engineer say this is overcomplicated? If yes, simplify.

## Rule 3 — Surgical Changes
Touch only what you must. Clean up only your own mess.
Don't "improve" adjacent code, comments, or formatting.
Don't refactor what isn't broken. Match existing style.

## Rule 4 — Goal-Driven Execution
Define success criteria. Loop until verified.
Don't follow steps. Define success and iterate.
Strong success criteria let you loop independently.

## Rule 5 — Use the model only for judgment calls
Use me for: classification, drafting, summarization, extraction.
Do NOT use me for: routing, retries, deterministic transforms.
If code can answer, code answers.

## Rule 6 — Token budgets are not advisory
**Per-task: 330,000 tokens. Per-session: 450,000 tokens.**

⚠️ *** **单位是【上下文窗口占用】，不是【累计消耗 token】。** *** 这两个量差好几个数量级，
在姊妹仓库里被误读过（按"累计消耗"读，因而错误地宣布会话超支）。
**累计花费是另一个数** —— 只抄工具报出来的，拿不到就说拿不到。

If approaching budget, summarize and start fresh. **Surface the breach. Do not silently overrun.**

## Rule 7 — Surface conflicts, don't average them
If two patterns contradict, pick one (more recent / more tested).
Explain why. Flag the other for cleanup.
Don't blend conflicting patterns.

## Rule 8 — Read before you write
Before adding code, read exports, immediate callers, shared utilities.
"Looks orthogonal" is dangerous. If unsure why code is structured a way, ask.

## Rule 9 — Tests verify intent, not just behavior
Tests must encode WHY behavior matters, not just WHAT it does.
A test that can't fail when business logic changes is wrong.

## Rule 10 — Checkpoint after every significant step
Summarize what was done, what's verified, what's left.
Don't continue from a state you can't describe back.
If you lose track, stop and restate.

## Rule 11 — Match the codebase's conventions, even if you disagree
Conformance > taste inside the codebase.
If you genuinely think a convention is harmful, surface it. Don't fork silently.

## Rule 12 — Fail loud
"Completed" is wrong if anything was skipped silently.
"Tests pass" is wrong if any were skipped.
Default to surfacing uncertainty, not hiding it.

---

# Rule 13 — 用户数据（**本仓库独有，最高优先级**）

⚠️ *** **ccmem 是这套工具链里唯一会写【用户全局数据】的组件。** *** 上面 12 条通用规则
一条都没提到这件事，而它才是本仓库最大的风险面。

**数据在哪**（都在仓库之外，`git checkout` 救不回来）：

| 路径 | 是什么 |
|---|---|
| `~/.claude/ccmem/global.db` | **全部记忆**。实测量级：接近一万条、150MB+ |
| `~/.claude/ccmem/*.db-wal` / `*.db-shm` | SQLite 预写日志 —— **删了它就是删数据** |
| `~/.claude/ccmem/config.json` | 运行配置 |
| `~/.claude/ccmem/*.jsonl` | 指标与探针输出 |
| `${CODEX_HOME:-~/.codex}/hooks.json` | `ccmem install codex` 写入（原子替换，不会留半写文件）。先备份 `hooks.json.bak.<ms>`、再写清单、最后写本文件。残留：写本文件失败 ⇒ 清单 + `.bak` 留下，报错指路 `ccmem uninstall codex` 还原；`uninstall` 成功后，若文件损坏或被人手改过，还会留一份 `.bak`（损坏／手改前的字节） |
| `<agent dir>/extensions/ccmem.ts`（默认 `~/.omp/agent/`） | `ccmem install omp` 写入（原子替换）。同序：备份 `ccmem.ts.bak.<ms>`（紧挨加载器，OMP 的 `*.ts` 扫描不会拾取）→ 清单 → 本文件。残留同上：写失败 ⇒ 清单 + `.bak`，指路 `ccmem uninstall omp`；`uninstall` 遇手改过的加载器会另留一份 `.bak` |
| `<agent dir>/extensions/ccmem.ts`（默认 `~/.pi/agent/`，`CCMEM_PI_AGENT_DIR` 改道） | `ccmem install pi` 写入（原子替换），备份／清单／残留规则与 OMP 一行完全相同（同一份 `scripts/lib/install/extension-loader.mjs`）。与 OMP 撞同一个 `extensions/ccmem.ts` 时（对方的安装清单 `target`，或对方解析出的目录；二者都认 `PI_CODING_AGENT_DIR`）拒绝安装、不写任何东西；`install omp` 反向同样拒绝（pi 一侧只认清单与显式 `CCMEM_PI_AGENT_DIR`） |
| `<dataRoot>/installs/{codex,omp,pi}.json` | 上三项的安装清单（uninstall 靠它），**先于目标文件写入**。残留：目标写失败时清单仍在（正是为了让 uninstall 能还原）。目标文件已不存在时，uninstall 会**静默**删清单并返回「未改动」（OMP 且有备份则还原备份） |
| `~/.claude/ccmem-eval/<bundle>/`（`CCMEM_EVAL_DIR` 改道） | `scripts/analysis/eval-corpus.mjs` 写入，只由人显式运行：生产库的只读 `VACUUM INTO` 副本 `snapshot.db`、去掉凭据键的 `config.json`、真实 prompt 的 `cases.jsonl`，以及 `replay.jsonl`／`labels.jsonl`／`report.json`。目录 `0700`、新文件 `0600`；**从不写 `~/.claude/ccmem/**`**。残留：build 中途失败留下半个 bundle 目录（同名再 build 因 `snapshot.db` 已存在而拒绝；换名或人手删） |

## 铁律

1. *** **任何会写 `~/.claude/ccmem/**` 的命令，跑之前先备份。** ***
   `global.db` 旁边已有若干 `.bak.<epoch>` —— **沿用这个命名，不要发明新的**。
2. *** **不许在开发中连生产库做写操作。** *** 要试 schema 迁移、要跑 daemon 任务、要试 `forget`／`prune`，
   一律**先把 db 拷到临时路径**，对副本跑。
3. *** **schema 迁移不可逆。** *** 迁移代码上生产库跑之前，必须：
   (a) 备份 (b) 在副本上跑通 (c) **写明怎么回退**。写不出回退步骤 ⇒ **不要跑，找人**。
4. **daemon 是后台常驻的** —— 改了 `scripts/daemon/**` 之后，**旧进程还在跑旧代码**。
   验证前先 `ccmem admin daemon status`，必要时 restart，**否则你验的是上一版**。
5. **hooks 会在每次会话／每次 prompt 上跑**（`SessionStart` / `UserPromptSubmit` / `Stop`，超时 2–5s）。
   改 `hooks/**` 或 `scripts/handlers/**` 属于**影响每一次交互**的改动：
   **一个未捕获的异常或一次超时，会影响用户的每一个会话，而不只是本仓库。**
6. **`install`／`uninstall` 只由人显式触发，开发与判据里不许对真实 `~/.codex`、`~/.omp`、`~/.pi` 跑** ——
   判据一律设 `CODEX_HOME`／`CCMEM_OMP_AGENT_DIR`／`CCMEM_PI_AGENT_DIR`／`CCMEM_DATA_ROOT` 到临时目录。新建目录 `0700`、文件 `0600`，已存在文件保留原 mode。
7. **删记忆一律走 `forget` / 隔离流程，不许直接 `DELETE`**。
   记忆有 `trust_score`、`decay_status`、`quarantined_at` 等状态机，绕过它会留下不一致的行。

## 证据纪律（与姊妹仓库一致）

- *** **绝不过滤验证性跑**（管道会吞掉退出码）；重定向到文件再整份读回。 ***
- *** **成本、耗时、条数只报工具给出的数。拿不到就说拿不到，不许自估。** ***
- **push 需人单独授权。**
- ✅ **合并与清理与 Orca Tier 0 闸门对齐**（人裁，2026-10-18，Orca 会话 `1710772d`；Orca CLAUDE.md Rule 15）：`git merge --ff-only` 合进 `main`、`git branch -d`（只删已合并的）、`git worktree remove`（不带 force）agent 可以直接做；强制形式（`branch -D`、`worktree remove --force`、`worktree prune`、非 fast-forward 合进 `main`）仍每次单独授权。
