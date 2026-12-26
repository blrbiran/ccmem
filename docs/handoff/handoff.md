# ccmem —— Handoff（当前状态）

> **2026-12-25 由 Orca 会话 `c0a392e9` 拆成两份。** 本文只放当前状态、待办、常用规则，新会话整篇读完。按主题的结论在 [`reference.md`](reference.md)，做到哪个主题读哪一节（索引见 §8）。
> 拆分前的全文：提交 `docs(handoff): split the handoff into current state and a reference by topic` 的**父提交**里的本文件（取法见 §7）。
>
> **写本文的规则**
> - 上限 40,000 字节（`wc -c`）。§1 只留最新一轮：下一轮把旧的那节压成结论，专题的移进 `reference.md` 对应主题，常用的留在本文，过程删掉（git 里有）。§6.2 每轮整段替换，不许增长。
> - 结论、裁决、警告、限制、「不要重开，因为……」不能丢；被推翻的就删，不要新旧并存。过程（测试计数、变异清单、日志路径、推送）不写。
> - **不写活 SHA、不写 `HEAD`、不写领先远端几笔**：提交本文就会改掉它们。提交一律**按标题找**（`git log --oneline --grep=<标题片段>`），状态一律**现查**（§0.3）。
> - ⚠️ 这台机器上会有别的会话同时改这个仓库（实测过两次）。长任务跑完、动手写文件之前，先 `git log` 一次。

---

## 0. 入口

### 0.1 ccmem 是什么

Claude Code、Codex、OMP、Pi 共用的**跨会话记忆**：三个钩子（`SessionStart` / `UserPromptSubmit` / `Stop`）读写记忆；一个**常驻 daemon**（launchd `com.ccmem.daemon`）跑全部 LLM 任务（经 `claude -p` 等后端）、embedding 回填、revalidation、每日维护，并在 `<dataRoot>/hook.sock` 上替钩子干活（不在时钩子自己跑）。存储是 SQLite（`node:sqlite`，WAL）。也是 Orca 的决策记忆层（只走 CLI，见 §6.1）。

- 仓库：`/Users/biran/code/skills/orca/ccmem`（旧路径 `/Users/biran/code/skills/ccmem` **已不存在**）。规则在 `AGENTS.md`（`CLAUDE.md` 只引用它）。
- 版本：`0.14.0`、配置 `0.14`、tag `v0.14.0`（轻量 tag）。库 schema 最新是迁移 027。
- 给人看的文档：`docs/{agent-setup,operations,integration}.md`。

### 0.2 两条最容易栽的「生效」规则

1. **合入 main 就等于上线。** `~/.claude/plugins/ccmem` 和 PATH 上的 `ccmem` 都经过 `~/.claude/ccmem/current`，开发机的 `current` 指本仓主检出（2026-12-25 核过）。主检出里改 `scripts/**`、`hooks/**`，**用户的每一个会话**下次调用就用新代码，与提没提交无关。daemon 会自己换代并**自动应用待迁移**。所以：在 worktree 里开发；带迁移或改 CLI 契约的改动，先在库的副本上验完再合。试 worktree 的代码用 `<worktree>/bin/ccmem`（按路径直接调用就跑那一份）。
2. **daemon 只在启动时读代码，旧进程跑的是旧代码，而且看不出来。** 它现在会自己重启：代码稳定 120 秒，或 `current` 切换。查：`ps -o lstart` 是否晚于 `git reflog show main` 里合入的时刻，不晚就还在跑旧规则；`admin daemon status` 的 STALE 也看一眼。手动重启前：等 `running=none`、先备份。**重启不算验证** —— 要用行为判别式（看那份代码该改变的量，例如 cost 行的新字段、花费签名），别看 pid、别看「进程起来了」。

### 0.3 量，别信（每条都栽过）

| 查什么 | 怎么查 | 备注 |
|---|---|---|
| 工作区／分支／远端 | `git status -sb`、`git branch --list`、`git worktree list`、**裸** `/usr/bin/git ls-remote origin refs/heads/main` | "未 push"两个方向都错过：人会在提交后分钟到一小时内手推 |
| daemon 状态 | `ccmem admin daemon status` **＋** `daemon_lock` 的 `holder_pid`／`heartbeat_at` 年龄（`sqlite3 "file:$HOME/.claude/ccmem/global.db?mode=ro"`） | 单次 CLI 读数在负载下有假阴性；`plist=in_sync` **只是报警轴，不等于字节相等**；`plist=differs: PATH` 取决于调用者 shell 的 PATH，不是漂移（R5.3） |
| daemon 进程数 | `pgrep -f 'scripts/daemon/main.mjs'` | 🔴 **Claude Code 沙箱里 `ps -e` 是残的，会把泄漏数成 0**；`launchctl` 也看不全，真 `launchctl` 操作交人在自己终端跑；`pgrep -f ccmem` 会把带 `--plugin-dir …/ccmem` 的会话数进来 |
| 机器忙不忙 | `uptime` **加** `top -l 1 \| grep "CPU usage"` | load average 残留极久，单看 load 会误判 |
| 套件 | `npm test`（= `scripts/run-tests.sh`：隔离 data root／HOME／TMPDIR、claude 桩、`-u CCMEM_CONFIG_PATH`、收尾删目录） | **看退出码，不看尾行**（曾因此把语法错误合进 main）。**不是稳定绿**，见 §4。全量 ≈ 19 s 是早期数，现已有 2,261 条，用前重量 |
| 单文件跑 | `TMPDIR=/tmp sh scripts/run-tests.sh <文件>` | 别直接 `node --test`：**不挡真 claude**，子 agent 这样真调过 `claude -p` 15 次 |
| 安装面 | `ccmem admin release status` | 不该有 `not through current`；有就跑 `ccmem install`（不需要 sudo） |
| LLM 任务有没有在成功 | 只读 `~/.claude/ccmem/daemon-cost.jsonl`（`timed_out`、`exit_code`、`timeout_ms`、`monotonic_ms`） | **别直接数 `timed_out`**：2026-12-25 之前的行里，机器睡眠会产生 `1974s` 这种"超时"；之后 `monotonic_ms` 远大于 `timeout_ms` 只说明中间睡过或卡过，成没成看 `timed_out` |
| `$TMPDIR` 泄漏 | 跑批前后各 `ls -A "$TMPDIR"` 一次，`comm -13` 取新增 | 套件本身看不见这类泄漏；`run-tests.sh` 已把 `TMPDIR` 放进自己的 data root（收尾即删），应为 0 |

**这台机器上的 node（别混用）**：`/usr/local/bin/node` v24.13.0（**有 fts5**；`npm test` 与 daemon 用它）；`bin/ccmem` 的 `exec node` 用 PATH 上的 nvm 版本（2026-12-03 起 nvm default 是 v24.22.3；旧终端里可能仍是更旧的，v22.13.1 **无 fts5**）；`/opt/homebrew/bin/node` **坏的**（缺 libsimdjson，2026-11-07 复测仍坏）。同一份代码在 v22／v24 下走不同分支，曾因此把活缺陷判成「潜伏」。

**本机工具坑**：`cp`／`mv`／`rm` 是 `-i` 别名（脚本里会挂到超时）⇒ 用 `/bin/cp -f` 等并 `shasum` 读回；
`/bin/bash` 是 3.2（无 `wait -n`、`declare -A`）⇒ 限并发用 `xargs -P`；`git show <sha>:<path>` 的冒号参数走 argv 数组；
`head -N file.jsonl | jq` 会误报，取数用 node 读；`rtk` 会重排部分命令输出，精确计数用 `node -e`；`StrategicCompact` 钩子按 200k 报警，在 1M 会话里百分比是错的。
- worktree 里没有 `node_modules`；建软链后不要 `git add -A`。缺它时，用到 `openai` 包的测试会红，那不是回归。

---

## 1. 当前状态

### 1.最新 2026-12-27（Orca 会话 `bb37f3c7`）—— 不再产出没人处理的待办

- **删了三个只等人处理的队列**（主题行 `feat: nothing waits for a person who never comes`；spec `2026-12-27-no-unanswered-queues-design.md`）：矛盾告警、跨作用域告警、跨项目提升候选。本机累计 2,735／38／1 条，一条都没被人处理过。随它们一起删的：周日 04:47 的 `cross_project_patterns` 任务、`resurrect --alerts|--contradictions|--promote-candidates|--all`、`stats`／`diagnose` 里的对应行、相关配置键。
- **`resurrect` 只剩 `--quarantined` 和 `--revalidation`**，不带参数 exit 64。想把记忆升为全局：`ccmem promote <id> --global`。
- **周安全审计只有两种结论**：没问题、隔离。和全局规则说法不同不再是问题，不会因此隔离。真模型上小样本试过（3 次）：投毒的那条每次都隔离，说法不同的那条每次都放行。
- **没有迁移**：三张表留着，每日维护把满 60 天的行清掉；等下一次本来就要做的迁移再删表（要先改 `repair-trust-expiry.mjs`，它还读其中的表）。旧 daemon 排进来的这两类任务会以 `skipped` 结束，并归还租约。
- 配置里还留着旧键不会出错，`ccmem admin diagnose --config` 会点名（本机还有一个更早退役的 `contradiction.audit.enabled`，可以自己删）。
- 退回用 `git revert`。整套 0 红、0 跳过，daemon 已换代。

### 1.2 前几轮留下、现在仍成立的（细节在括号里的 R 节）

- **机器推断的全局规则不在会话开头送**（spec `2026-12-24-session-scoped-recall-design.md` 末尾 Correction 2026-12-26），prompt 匹配到才送；开头只送本项目规则和人自己置顶、保存的全局规则。规则只有一处：`scripts/lib/injectable.mjs` 的 `STANDING_WHERE`。12-31 后和 #698 一起看 `ccmem admin diagnose --injections`，开头那段的「用上」比例应当上升（它是模型看每条前 200 字判的，默默照做的规则会漏掉）。
- `last_error` 和 `failed_24h` 看同一个 24 小时。
- **新库一次出现就是完整的**（主题行 `fix(db): a new store appears whole…`）：没有库时先在旁边的草稿 `.global.db.new-<uuid>` 里建完整，再原子地 link 过去，谁先到用谁的；死进程的草稿满一分钟后清掉。已有的库走原路。
- **旧库里的旧 CHECK 自己修好**（#810、#761 的来源；spec `docs/superpowers/specs/2026-12-19-daemon-schema-repair-design.md`）：以发布的 schema 为清单，每张表都向它收敛；先备份、按 rowid 核对；一张表修不了只挡它自己。没有新迁移，schema 仍是 27。
- **送达不依赖记账**：会话开始时记录写不进去，规则照样送出；记账最多等 300 ms；`diagnose` 报最近 24 小时的 hook 错误。
- **`admin diagnose --metrics` 直接从原始记录算**（spec `docs/superpowers/specs/2026-12-26-stats-on-read-design.md`）：按本地日历日，每部分带自己覆盖的 `days`；「有用」只有一个定义（`FEEDBACK_COUNTS_SQL`）。**旧日报表 `metrics_daily_rollup` 没人写也没人读**，留到下一次本来就要做的迁移里删。
- **run 的记忆用提示词那一套排序**（spec `2026-12-25-run-memory-one-ranking-design.md`，含 Correction 1）：`export --json --current-for-run --query-stdin` 按目标挑，后面接本项目常驻规则，去重，协议 v2。新目标中位 283 ms，见过的 151 ms。`inject.max_per_prompt: 0` 只停目标匹配。它没过事先写好的盲评线，是人看过数据后定的。
- **排序的 embedding 签名在加载之后再读一次**；加载失败计入熔断，「没配凭据、没装包」不算故障。新的 Orca 纠正马上排队算向量。
- **删了** `ccmem eval build|judge|report`（旧臂最后存在于 `eae0971`）；`history-eval` 照旧可用。
- **周综合遇到额度用完就停，等恢复后只补剩下的**（spec `2026-12-25-weekly-synthesis-quota-retry-design.md`）；等额度不消耗重试。缺口：不是周综合那天、补做到一半 daemon 死掉，剩下的就丢了。陈旧检查一直超时会让这一周记为失败。
- **后台调用的超时按 daemon 真在跑的时间算**（spec `2026-12-25-background-call-budget-design.md`）；没有在真的睡眠上验过。
- 裸 `daemon start`／`stop` 失败会说出状态和原因；读输出的一方先走掉（EPIPE）不再弄死 hook 和 daemon。
- **工作树要先有 `node_modules`**：没装时 `admin-diagnose-command` 的「falls back to the words」稳定变红。`npm test` 会在交接超过 40,000 字节时提示，不拦。
- **投递**（R2.1）：记忆直接进对话，每条只送一次（最近 20 条 prompt 内送过的不再送），压缩后重送。不再写 `.ccmem/context-*.md`。`injection.*` 开关已删。
- **召回**（R1）：只有人的话触发；一个分数＝余弦＋词面−时间；下限按 embedding 签名标定，**换 embedding 模型要重新标定**。没有向量时另有两处词面处理，**不要搬到有向量的路上**。`list` 与 `show` 不写库。
- **抽取**（R3）：每个会话一个字节游标，每段对话只抽一次，只收人的 prompt 和 agent 正文。没拿到回答的调用不算到内容头上。最后一次 Stop 丢了由 daemon 扫尾补。
- **会话内替换**（R3.2）：`converge.mode` 默认 `apply`。查 `ccmem audit list --action memory_replaced`（`by: converge`）；撤 `ccmem revert <旧 id>`；停：`config.json` 设 `converge.mode: "shadow"`。跨会话自动替换没做。攒批抽取没过付费对照，没上线。
- **忘与恢复**（R4）：`forget` 是归档；`ccmem unarchive <id>` 恢复；自动过期可用 `ccmem revert --batch <审计号>` 整批撤。周矛盾审计已退役。
- **daemon**（R5）：代码变了自己重启并跑迁移；后端连续失败自动切后端；额度用完先问人。任务怎么结束只看 `tasks.outcome` 一列；`backend_retry` 不算失败。
- **CLI**（R6.3）：所有命令走一张表 `scripts/lib/cli/registry.mjs`；坏参数 exit 64 且不开库，`show --json` 找不到 exit 2。Orca 依赖的调用形状由 `tests/integration/cli-contracts.test.mjs` 钉住，**改之前先看它**。
- **后台模型不钉死**，跟随当前 provider；每次 `claude -p` 与交互环境隔离（R3.3）。
- **回退**：hook 服务关掉用 `config.json` 的 `"hook_service": {"enabled": false}`；12-24 的投递与排序、本轮的改动都没有迁移，`git revert` 即可。

---

## 2. 数据安全、裁决、禁令、代码事实

### 2.1 数据安全（全文以 `AGENTS.md` Rule 13 为准，优先级最高）

- `~/.claude/ccmem/**` 在仓库外，git 救不回来。写之前先备份：`ccmem admin store backup` 或 `sqlite3 ".backup"`，名字用 `global.db.bak.<毫秒 epoch>`。⚠️ 这个名字的备份一起轮换，**只留最近两份**；要久留的另放。
- 开发中不连生产库写；要试就先拷到临时目录。迁移不可逆：先备份、在副本上跑通、写清回退，才可合入（合入就会执行）。**027 出问题不要用迁移前的备份整库还原**，会丢之后存的记忆；步骤在 `027_task_outcome.sql` 文件头。
- 删记忆只走 `forget`／隔离，不直接 `DELETE`。`install`／`uninstall` 只由人触发；测试一律指向临时目录。
- **plist 可能含凭据**（`admin daemon install` 会复制非空的 `ANTHROPIC_*`）⇒ **永不打印／落盘／写进文档**；装之前先 unset 不想带进去的 `ANTHROPIC_*`。`~/.claude/ccmem/config.json` 有明文第三方凭据（在 `embedding` 段）⇒ 只取需要的键，别整段打出来；曾有会话把它打进转录（人答：那个 key 实际不用，不轮换）。
- `~/.claude/ccmem-eval/**` 含真实对话，不得进仓库。
- npm test 之外的隔离：只 unset 配置路径**不构成隔离**（会读到真实 config 含 key）；人的 shell 曾把 `CCMEM_CONFIG_PATH` 指向真实 config。`mode=ro` 仍可能写 SHM，不能当零触碰证明。
- 🔴 **任何会调 `cmdAdminDaemon` 的一次性脚本，开头必须硬护栏**：缺 `CCMEM_DATA_ROOT`／`CCMEM_LAUNCHAGENT_DIR`／`CCMEM_LAUNCHCTL_BIN` 任一或指向真实位置就 `exit 2`
  （LaunchAgent 目录缺省回落 `~/Library/LaunchAgents`，曾对生产服务跑过真 `kickstart`，没出事是运气）。

### 2.2 人类裁决（仍有效，不得静默推翻）

- 换模型检测器整体移除、签名契约返回 `null`；`CCMEM_CONFIG_PATH` 回落到数据根下 `config.json`；provider API key 不进 daemon 环境白名单；熔断容忍 2 次失败；坏配置 = daemon 响亮地死、不回落默认（hook 不受影响）；`plist_rewrite` 被拦必须打到 stderr；启动等待 5000 ms（判断不是测量，别无测量地重翻）；延迟探针默认关、活动闸门只在入队处、不新增闸门配置项。
- OpenAI 是当时裁定的 embedding 方向；本机后来切到原生 ollama `bge-m3`，openai 键保留以便回滚。
- **SDD workspace 保留**（SDD 流程最后一步让你删，本裁决优先）。
- fake `launchctl` 里不许有延迟写锁的 seam，慢启动只用测试自己拥有、在 `finally` 里清理的定时器。
- 抽取输入只收人的 prompt 与 agent 正文；游标不设字节上限、不丢内容。
- 引用 Task 5（`openai_timeout_ms` 1200，判「达成」）时必须写明**判据 3「不可操作化、未执行」**，不得说「三条都没命中」。
- `security.scan_patterns_version` 仍是 `2026.07` 是裁决结果，不是漏做。

### 2.3 仍有效的禁令

1. 死键处置已了结（R10）；**不要给 `security.quarantine.hard_delete_days` 重新接线**（接线＝批量不可逆删除；要自动清理另开设计并带预演）。
2. **不许改本机电源设置**（`pmset` 只可只读取证）。
3. **push 由人做**（人统一择时推，不要提醒）。`merge --ff-only` 合进 main、`branch -d`、不带 force 的 `worktree remove` agent 可以直接做；强制形式每次单独授权（`AGENTS.md` 证据纪律）。
4. **Task 5 读数不许重跑。** 5. **不要再挂 cron、不要再做巡检。** 6. **不要在代码里 pin 模型 ID／别名**（可移植性）。
7. **不要重开**：replacement／applicable 召回、BM25 CJK、FTS 用 OR（R1.3）；用数字关掉的 hook 提速方案（R2.3，重开条件在那里）；攒批抽取（R3.2，重开要新会话片段、事先定方案、另批预算）；拿「消灭超时」当目标（R3.3）。
8. 别在这台机器上造 CPU 负载：生产 daemon 常驻本机跑付费调用，曾有 92 个遗留忙循环 8 小时打瘫生产。清理后台进程用进程组，并用 `pgrep`／`ps` 谓词**确认为零**。不杀非己进程。

### 2.4 会咬人的代码事实

- `loadConfig()` 无缓存、每次读盘 ⇒ 改配置不用重启，但**层级必须对**（判据：同块其它键有没有回落默认）。
- `openDb()`：先 `busy_timeout=5000` 再 `journal_mode=WAL`（次序本身曾是缺陷）。`database is locked` 唯一判别是 **`error.errcode`**（5／261／517），`.code` 恒为 `ERR_SQLITE_ERROR`，耗时不能区分。
- hook 大半是同步的，`withHookSafety` 的预算管不住；真正的硬限是 `hooks/hooks.json` 的超时（session-start 2 s、prompt-submit 5 s、stop 3 s）。被杀的 hook 不留指标行，尾部会被低估。
- 改向量必须改 `updated_at`（常驻索引靠它刷新，有测试钉住）；反过来别拿 `updated_at` 当内容水位，revalidation 会改它。
- `task_runs` 只由有租约的任务写；手工触发后台任务走 `ccmem admin cron run`，别自己写 SQL 入队。
- mode 为 `off` 时 daemon 不排任何 cron；空闲睡 300 s／活跃 30 s。
- v1 `orca-correction upsert` 的迟到旧输入可覆盖新值，未修（stdin 无权威源序）。
- 多进程同时冷启动全新空库已修（见 §1.2）。库文件**已存在但是空的或很旧**时仍走原来的迁移路径。
- Qoder 的 `post-commit`／`post-checkout` git 钩子已停用（人授权；主仓里两个都改名为 `*.qoder-backup.*`，改回原名即可恢复）。Qoder 再启动可能重写，首次提交前看一眼 `.git/hooks`。
- `~/.ccmem-inspect-reminder.log`（「通知有没有送达」的唯一证据）与改名为 `.disabled-20260826` 的巡检提醒 plist 是刻意保留的，别当垃圾删。

---

## 3. 常栽的教训（其余在 R11.3）

1. 每个回归测试先亲眼看它**红在自己命名的行为上**；崩溃红、"函数不存在"红不算；本来就绿的用定向变异补红；改了旧测试要重跑它守的旧变异。
2. 间歇红的修复**不许用自然频率验收**，要「修前变异逼红、修后同一变异全绿」。
3. 打了桩的测试必须配一条走真实现的；手抄产品分支逻辑就是打桩；测试调用 ≠ 生产链调用。
4. "同一个 bug 只有一处"是危险假设——修完先 grep 同构模式数总数；爆炸半径按代码实际跑的**每个分支**量，跑前量、跑后复量。
5. 0／不动的数字和异常升高的数字，**先解释来源再当结论**（已见十种来源：进程比代码旧、查错字段、分母为 1、错的 checkout、配置层级错……）；不能解释就写"不可判定"。
6. 删任何 worktree 前先 `git -C <wt> status --porcelain -uall`（未跟踪文件是唯一副本）；变异实验前先提交或用 `git clone --local` 副本，**别用 `git checkout --` 收尾**。
7. 中断 subagent 后、对任何文件下结论前先 `git status`／`git diff`；subagent 报的"全绿"要抽验。
8. 要尺子之前先 grep 现有数据的字段名；`metrics.jsonl` 是全局文件、行不带项目归属，外来负载是常态。
9. **「0 fail」不是基线**；写进文档的计数必须来自单一冻结快照、带日期、带测量命令。分位数对比不可作判据。
10. **花钱的批量跑：先验一次再放量，原始输出解析前先落盘**，每一臂开跑前核余额。付费真跑每次先问人。
11. 读码推出来的影响面必须实测复核；撤回一个说法要去**原话所在处**作废它。

---

## 4. 已登记的抖动（全表在 R11.1）

- **T13**（`plist-drift.test.mjs`，`plist_rewrite.written === false`）：🔴 未闭合、无候选机制，历史只红过 1 次。**等它下次自己红**，看是 `G4` 还是 `G4_INDETERMINATE`；三条作废路线别再走（R11.1）。
- 负载敏感、可能偶发红：`admin-daemon-command` 的 `stop_timeout` 与 `:621` install falls back、`daemon status`／`restart` 假阴性、`stop-daemon-flow` 的 `Promise.race`、`daemon-stop-wait-budget`、llm-failover A10、「a killed call records the output」。先单跑，再**逐条分类失败模式**；「它在清单上」不是解释。
- `daemon-loop.test.mjs` 2026-08-09 整文件红过一次：n=1，不可判定，别当已知抖动。
- 抖动只在全量 `npm test` 下有代表性。真要跑批一次跑够（32–48 次以上），避开 daemon 的付费调用。

---

## 5. 待办 / 等人

### 5.0 等日期、等人的

1. **#742／#743 看过了，都可关**（人 2026-12-26 同意）：游标上线前 593 次抽取调用里 17 次超时，之后 1,683 次里 11 次（2.9% → 0.7%）。看的是 `daemon-cost.jsonl`。
2. **迁移的点头规则**（人裁，spec `2026-12-03-read-on-pending-migration-design.md` 末「Ruling」）：代码判为加法、且有测试证明 hook 读路径不需要它的迁移，可以不单独点头就合入 main；**非加法迁移合入前必须有人点头**。原话还写「执行归人」，那时 daemon 不会自动迁移；现在合入就会执行（§0.2）。迁移没执行前会话一律不保存，可接受。
3. **等 12-31 以后：#698** 会话内替换。看三个数：替换条数、被撤回的替换、同会话近似条目是否变少。`shadow` 五天的基线在 `~/.claude/ccmem-eval/2026-12-24-s1-baseline/`。同时一起看：活跃记忆约 22,377 条（2026-12-24）、77% 在 30 天内没被用到，要不要收；收敛 spec §10 的 Q3（0.85 档存量付费计划）仍未授权；Q5 等的近邻余弦直方图已有数据（2026-12-25 有 4,411 条 `converge_shadow` 审计），可以定了；`work/2026-12-24-batch-extraction` 分支留不留（不合入）。
4. **#761 周综合仍待真验**：旧 CHECK 现在会自动修（§1.2），但本机的 `memories` 表本来就没有那条严格 CHECK，**读本机的周任务证明不了什么**；要在测试者的机器，或带严格旧 schema 的库副本上读回（R4）。
5. **#686 等测试者**：拉 ccmem 后直接 `ccmem install`（不需要 sudo）→ `ccmem admin release status` 应无 `not through current`；从 2026-12-20 之前的版本升级的，还要跑一次 `ccmem admin daemon restart`（R5.2）；Codex 里 `/hooks` 重新批准（本机已批准）。#662 建议「决定不改」，也等测试者。
6. **time-bound 30 天到期归档**（12-02 时已 974 条，每天在涨）：觉得过激可设 `expiry.time_bound_default_days: 0` 全撤，或单条 `ccmem pin`。评审抽样 12 条大多是「截至某日」的状态快照。
7. **可逆决定待人审**（12-02 会话 `b1bc857e`）：切后端不问人（花费可能落到 codex/omp）；短 429 不计入 streak；重启 2 min 去抖；GAP 4 用模型标签作临时 ground truth。
8. **#570 的「used」信号**：用 `ccmem admin recall-report` 读一次，看 `used_count` 有没有区分力。
9. **付费验收没跑完**（Codex／OMP／Pi），每次人单独批准，清单在 R9。
10. `~/.claude/ccmem-backup-1796226062160`（node 24 前的手工备份，**可能有凭据，别打开里面的 `config.json` 和 plist**）2026-12-25 由人定移到了 `~/.Trash/`，清空废纸篓时才真正删掉。

### 5.1 没人催、登记着的

- **v0.15 范围**：人 2026-10-18 同意先做 `summarize_pending` 超时（会话没被整理＝记忆在丢；之后已有游标、180 s 上限、失败归因）和 **L2.5 引用检测**（v0.13 spec §0.5；注意 trust 后来改为不吃反馈，R1.4）；`credential_assignment`、revalidation 排水往后；记忆膨胀与 L2.5 一起看。其余输入在 `docs/ccmem-v0.14-dogfood.md` §八。
- **GAP 2 入库存别名**：没做，要新迁移；别名读路径在新表／新列缺失时要能回退。**GAP 3 周综合断点续做**：额度用完、超时后的续做已上线（§1.2）；进程中途死掉后的续做仍只有设计和五项前提（R4）。
- 精确同租约重放缺有界簇清单／回执（#761）。等额度的周综合超过 10 分钟，会在 `ccmem admin cron list --issues` 里显示成 `zombie`（早就这样，只是显示）。
- 没验过：真 launchd 安装；Codex、omp、pi 在真会话里压缩后重送。
- 小缺口：`tasks` 的 `skipped` 行不裁；`audit_log` 无 `ts/action` 索引；`retrieval-eval.mjs` 插入不带 `lastTouchedAt`；revalidation 覆盖索引；Finding 13 深层解；`@xenova/transformers` 停维护；测试「留下活进程即失败」的守卫可从 Orca 照抄；密钥脱敏；Claude Code 回退（rewind）之后，稳定规则要等下次压缩才重送。
- stash `candidate #593 startup refusal receipt — not qualified, do not ship`：原样留着，**不要发布**。
- 外部测试者有自建形状的旧库：先备份、找维护者，要完整脱敏 DDL 才能判，不放宽修复准入（R7.3）。

---

## 6. Orca 那条线

### 6.1 对外接口（Orca 依赖它；改了要先同步 Orca，结论保留）

- ccmem 是 Orca 的决策记忆层，**只走 CLI 边界**，不 vendor、不 submodule、Orca 不直读 SQLite；关联键 `projectKey + decisionId`，双方 `normalizeRemoteUrl` 口径必须同步。
- Orca 用到的调用（2026-12-25 核过 Orca `src/memory/`）：面板 `export --json --scope global|project`、`list [查询] --json --limit --offset`、`show <id> --json`；run 用 `export --json --current-for-run --query-stdin`（目标走 stdin，答 `orca-run-memory-v2`）；回写 `orca-outcome upsert`、`orca-correction upsert|withdraw`，并用 `--help` 里有没有 `orca-outcome` 判断能不能回写。面板调用时 cwd 为目标仓库、env 透传、30 s／64 MiB。
- `export --scope` 顶层只认 `version`（0.7）／`exported_at`／`memories`；行字段 `id,scope,project_key,type,content,pinned,source,trust_score,tags,created_at,updated_at`；`type` ∈ rule/fact/episode/consolidated，`source` 六个既有值，`tags` 为字符串数组 JSON 文本或 null，时间为 0..8.64e15 整数毫秒，`project_key` 非空。**列／枚举／version／projectKey 规则一变，Orca 整区报 `ccmem-output-invalid`。** `origin_agent` 不进 export。
- run 协议 `orca-run-memory-v2`：`version, project_key, exported_at, total, memories`，最好的在前，只含本项目的行；Orca 严格校验，出现全局行或别的项目的行就整份拒收。目标绝不进 argv、环境、stderr 或记录的错误。ccmem 失败只是一条记录的原因，不让 run 失败。
- **纠正导入**（spec `2026-10-21-orca-correction-import-design.md`）幂等，内容变就归档旧行，从不删；行带 `retrieval_only`，不进稳定段，只在检索时出现。`orca_correction_*` 的行由 Orca 管，`unarchive` 不恢复它们。Orca 那边**默认开**（`ORCA_CCMEM_BIN` 是绝对路径且控制面开着时），`--no-ccmem-corrections` 关。
- 已知缺口（登记，不立项）：无 remote 时 cwd 与 realpath 可能得到不同 path 键；Q7 不立项 ccmem→Orca 字段；Orca 自动 decision 写回**未实现**。Orca 的真实 ccmem 测试必须去掉 `CCMEM_CONFIG_PATH` 并改道 HOME／data root。不关 auto memory 时，真 claude 启动可在真实 `~/.claude/projects` 下建空 memory。
- 不要在 Orca `test:full` 跑到一半时合入带迁移的改动或做生产迁移（Rule 17 守卫会假红 19 个套件）。

### 6.2 Orca 滚动状态（**本小节每轮就地整段替换，不许增长；只放指针**）

- 2026-12-27，Orca 会话 `bb37f3c7`：Orca 与本仓之间的接口没变，删掉的命令和队列 Orca 都没用过。run 的记忆是「Orca 给目标，本仓挑」，协议 `orca-run-memory-v2`；Orca 严格校验，加字段要两边一起改，任一边旧，run 就不带记忆并记下原因，升级先本仓后 Orca。`list --json` 的 `score` 是 `fused/semantic/lexical`，Orca 只读 `fused`。`work/2026-12-24-batch-extraction` 不合入，和 #698 一起等 12-31 后的数据。其余看 Orca handoff §三。

---

## 7. 怎么找回旧全文

```sh
cd /Users/biran/code/skills/orca/ccmem
# 2026-12-25 拆分前（约 136 KB）
c=$(git log --format=%H -n1 --grep='docs(handoff): split the handoff into current state and a reference by topic' -- docs/handoff/handoff.md)
git show "$c^:docs/handoff/handoff.md"
# 2026-10-13 压缩前（约 7700 行，含 Ⅰ–ⅩⅬⅡ 全部过程记录）
c=$(git log --format=%H -n1 --grep='docs(handoff): condense ccmem handoff' -- docs/handoff/handoff.md)
git show "$c^:docs/handoff/handoff.md"
```

- 罗马数字节号（Ⅹ、ⅩⅩⅩⅧ.5.4 等）只在 2026-10-13 前的全文里有意义，那里的路径也是搬家前的。
- 代码、spec、plan 里引用本文的旧节号：§2.3、§2.4、§5.0 第 2 条、§6.1、§6.2 位置不变；§1.A／§1.B／§1.0 各轮 → `reference.md` 按主题；§2.1 → R8.3；§2.2 → 本文 §2.2 与 R1.2／R3.3／R10；§3 → R11；§6.5 → R12。
- 其余长期材料仍在仓库里：`docs/superpowers/{specs,plans}/`（含预登记、补遗、冻结读数脚本与快照）、`docs/ccmem-v0.14-{spec,dogfood}.md`。`.superpowers/sdd/**` 只有两份台账入库，其余只在主仓库那份，按裁决保留。
- 附录 A 不变量（旧文记载 120–144）没有 runner，是人工 checklist。未修的 finding 不记进 OpenWolf 的 bug 清单（`.wolf/**`，gitignore）。

---

## 8. `reference.md` 索引：什么时候读哪一节

| 要做什么 | 读 |
|---|---|
| 改排序、`list`、分词、下限、embedding，或想试新的检索方案 | R1（先看 R1.3 判过的） |
| 改钩子、投递内容、hook 服务、延迟 | R2（先看 R2.3 关掉的） |
| 改抽取、游标、提示词、去重、会话内替换、花费与超时 | R3 |
| 改 forget／revert／过期、周综合、矛盾告警 | R4 |
| 改 daemon 启停、锁、plist、任务失败、切后端、诊断 | R5 |
| 改 `ccmem install`、release、CLI 参数 | R6 |
| 写迁移、动备份、修旧库 | R7 |
| 做评测、付费对照、引用旧数字 | R8 |
| 改或验 Codex／OMP／Pi | R9 |
| 改威胁扫描、隔离、配置键 | R10 |
| 测试偶发红、写回归测试、做变异 | R11 |
| 量注入占用与 prompt cache | R12 |
