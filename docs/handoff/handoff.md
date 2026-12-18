# ccmem —— Handoff

> **本文是 2026-10-13 的压缩版**（Orca 会话 `808feb6a` 起草，人审后以提交 `docs(handoff): condense ccmem handoff` 落地）。
> 被压掉的是**过程**（逐轮调查记录、巡检流水、作废的推理链）；**结论、裁决、还在咬人的事实全部留在下面**。
> 旧全文怎么找回见 §7（被压掉的每一段都能从那里原样取回；删除逐条按 Orca Rule 13 的三条检验做过，记录未入库）。
>
> ⚠️ **本文不写任何活 SHA、不写 `HEAD`、不写领先远端几笔** —— 提交本文就会改掉它们。
> 提交一律**按标题找**（`git log --oneline --grep=<标题片段>`）；状态一律**现查**（§0.3）。
> ⚠️ **这台机器上会有别的会话同时改这个仓库**（实测过两次）。长任务跑完、动手写文件之前，先 `git log` 一次。

---

## 0. 入口

### 0.1 ccmem 是什么

Claude Code 的**跨会话记忆插件**：三个钩子（`SessionStart` / `UserPromptSubmit` / `Stop`）每次新起进程读写记忆；
一个**常驻 daemon**（launchd `com.ccmem.daemon`）跑全部 LLM 任务（`summarize_pending` 等 8 个调用方经 `claude -p`）、
embedding 回填、revalidation、每日维护。存储是 SQLite（`node:sqlite`，WAL）。
也是 Orca 的决策记忆层（只走 CLI/export 边界，见 §6.1）。

- 仓库：`/Users/biran/code/skills/orca/ccmem`（2026-10-13 起；旧路径 `/Users/biran/code/skills/ccmem` **已不存在**）
- 版本：`0.14.0`（`package.json` / `plugin.json`）、配置 `0.14`、tag `v0.14.0`（轻量 tag）。v0.15 范围**未定**，输入在 `docs/ccmem-v0.14-dogfood.md` §八。
- **用户数据在哪、怎么动：只看 `CLAUDE.md` Rule 13**（本文不复述）。一句话：`~/.claude/ccmem/**` 在仓库外，
  写之前先 `sqlite3 ".backup"` 到 `global.db.bak.<毫秒 epoch>`；开发中不连生产库写；删记忆走 `forget`／隔离。
- **plist 可能含凭据**（`DAEMON_ENV_PASSTHROUGH` 会在安装那一刻复制非空的 `ANTHROPIC_*`）⇒ **永不打印／落盘／写进文档**。
  `~/.claude/ccmem/config.json` 有明文第三方凭据（实测只覆盖 `embedding` 一个键）。

### 0.2 两条最容易栽的"生效"规则

1. **钩子路径改了下次会话就生效**：`~/.claude/plugins/ccmem` 是指向本工作树的符号链接，改 `scripts/handlers/**`、`hooks/**`
   就作用在**用户的每一个会话**上，与合不合并无关。
2. **daemon 路径改了不重启 = 没生效，而且看不出来**（`scripts/daemon/**`、`scripts/lib/config.mjs`、`config.default.json`
   以及 daemon 引用的任何 lib）。重启前：等 `running=none`、先备份；**重启不算验证** —— 要用行为判别式
   （看那份代码该改变的量，例如 cost 行的新字段／花费签名），别看 pid、别看"进程起来了"。
   花费签名：2026-09-06 从 20 次真实调用拟合的单价 cache_creation 10.00 / cache_read 0.50 / output 25.00 $/Mtok（残差 0%），
   花费是 `(cacheCr, cacheRd, out_tok)` 的线性函数，可按两份代码各自预测；**价格会变，用前重拟合**。

### 0.3 量，别信（每条都栽过）

| 查什么 | 怎么查 | 备注 |
|---|---|---|
| 工作区／分支／远端 | `git status -sb`、`git branch --list`、`git worktree list`、**裸** `/usr/bin/git ls-remote origin refs/heads/main` | "未 push"两个方向都错过：人会在提交后分钟到一小时内手推 |
| daemon 状态 | `/Users/biran/code/skills/orca/ccmem/bin/ccmem admin daemon status` **＋** `daemon_lock` 的 `holder_pid`／`heartbeat_at` 年龄（`sqlite3 "file:$HOME/.claude/ccmem/global.db?mode=ro"`） | 单次 CLI 读数在负载下有假阴性；`plist=in_sync` **只是报警轴，不等于字节相等**（§5.2）——差异的 key 名打在 stderr 那行 `plist differs …`（只打 key 名、不打值） |
| daemon 进程数 | `pgrep -f 'scripts/daemon/main.mjs'` | 🔴 **Claude Code 沙箱里 `ps -e` 是残的，会把泄漏数成 0**；`pgrep -f ccmem` 会把带 `--plugin-dir …/ccmem` 的会话数进来 |
| 机器忙不忙 | `uptime` **加** `top -l 1 \| grep "CPU usage"` | load average 残留极久，单看 load 会误判 |
| 套件 | `npm test`（= `scripts/run-tests.sh`：`/usr/local/bin/node --test`、隔离 data root、`-u CCMEM_CONFIG_PATH`、收尾删目录） | 最近记录 **1147/1147**（2026-11-26，tester batch 70 之上；**PATH 最前必须是一个能用的 nvm node**——当时是 22.13.1，2026-11-07 起 nvm default 是 22.23.4——否则 `bin ccmem` 的 `exec node` 撞坏的 homebrew node）。**不是稳定绿**，见 §4 |
| 单文件隔离跑 | `TMPDIR=/tmp sh scripts/run-tests.sh <文件>` | 2026-12-02 改（Orca 会话 `9dc99821`）：旧配方 `env -u CCMEM_CONFIG_PATH CCMEM_DATA_ROOT=… node --test` **不挡真 claude**，子 agent 用它真调了 `claude -p` 15 次；`run-tests.sh` 自带隔离 data root／HOME、claude 桩、`-u CCMEM_CONFIG_PATH` 与收尾删目录 |
| 插件链接 | `ls -la ~/.claude/plugins/ \| grep ccmem` | 应指向 `/Users/biran/code/skills/orca/ccmem` |
| LLM 任务有没有在成功 | 只读 `~/.claude/ccmem/daemon-cost.jsonl`（`timed_out`、`exit_code`、`timeout_ms`、`monotonic_ms`） | **别直接数 `timed_out`**：机器睡眠会饿死定时器，产生 `1974s` 这种"超时" |
| `$TMPDIR` 泄漏 | 跑批前后各 `ls -A "$TMPDIR"` 一次，`comm -13` 取新增 | 套件本身看不见这类泄漏；`run-tests.sh` 已把 `TMPDIR` 放进自己的 data root（收尾即删），应为 0 |

**这台机器上的 node（别混用）**：`/usr/local/bin/node` v24.13.0（**有 fts5**；`npm test` 与 daemon 用它）；
nvm default 是 v22.23.4（**有 fts5**，ABI 127；人 2026-11-07 升级，Orca 会话 `b5e3c5a8` 现测），新终端里 `bin/ccmem` 的 `exec node` 解析到它；v22.13.1（**无 fts5**）仍装着，旧终端开的会话里它仍在 PATH 最前，`exec node` 照旧解析到它；`/opt/homebrew/bin/node` **坏的**（缺 libsimdjson，2026-10-13 实测，2026-11-07 复测仍坏）。
同一份代码在 v22／v24 下走不同分支，曾因此把活缺陷判成"潜伏"。

**本机工具坑**：`cp`／`mv`／`rm` 是 `-i` 别名（脚本里会挂到超时）⇒ 用 `/bin/cp -f` 等并 `shasum` 读回；
`/bin/bash` 是 3.2（无 `wait -n`、`declare -A`）⇒ 限并发用 `xargs -P`；`git show <sha>:<path>` 的冒号参数走 argv 数组；
`head -N file.jsonl | jq` 会误报，取数用 node 读；`rtk` 会重排部分命令输出，精确计数用 `node -e`；`StrategicCompact` 钩子按 200k 报警，在 1M 会话里百分比是错的。

---

## 1. 当前状态

> 2026-10-18（Orca 会话 `a3b2a7a7`）把 §1.0／§1.1 的分支与操作流水压成结论；过程原文在 git 历史（§7）。

### 1.最新 2026-12-18 晚（Orca 会话 `c371d66d` 第二批）—— 写入收敛 S1 shadow 上线、召回大库饱和修复、#701 双开关、Q4 指令文件不再抽取

- **人裁（2026-12-18）**：收敛 spec §10 Q1、Q2 接受；Q3（0.85 档存量付费计划）本轮不授权；Q4 本轮单独小改；Q5 等 shadow 的近邻余弦直方图再定，**周审计不删**。裁定已作为具名 Correction 追加在 spec 末尾。主仓 `.git/hooks/post-checkout`（Qoder）已改名为 `post-checkout.qoder-backup.20261218`，改回原名即可恢复。
- **已快进本地 main**（主题行）：`fix(retrieval): prove task recall on a large store instead of refusing it (#696 #700)`、`feat(injection): switch stable and retrieved inlining independently (#701)`、`feat(converge): write-time convergence slice S1, shadow mode (#698)`（另有 review 修复 `fix(converge): address the S1 review — cover, fail-open, injected lane (#698)` 与 `fix(converge): a restated expiring target must outlive the time-bound item (#698)`）、`fix(summarize): stop re-extracting Claude Code's injected instruction files (#698 Q4)`、`fix(summarize): keep the model's expires_in_days for extracted time-bound memories (#568)`（以前被 `normalizeSynthesizedArray` 丢掉，所有限时记忆一律按 30 天默认 TTL）。
- **S1 shadow 已在线**：默认 `converge.mode: 'shadow'`，`off` 等于收敛前的行为，但 Q4 的指令文件剥离在所有模式下都生效。只有经过校验的 `same_as` 会抑制插入，抑制时改写 `memory_restated` 审计。校验包括：目标在 shown set 中、相似度不低于下限、目标的作用域和生命周期覆盖新条目、事务内摘要复核；注入通道只按 dedup 级判定。每个条目都写一条 `converge_shadow` 审计，其中带最近邻的 cosine/Jaccard，供 Q5 的直方图使用。`replaces` 只记录不执行。独立代码复审有 1 个阻断、2 个应修，均已修复。合入后 daemon 按 #581 自重启，`admin daemon status` 不再显示 STALE。尚未用真实模型量过抽取条目数是否下降，要看 `converge_shadow` 审计。
- **召回饱和根因**：`selectApplicableMemories` 对「单个子句命中超过 256 行」或「含两个以上双字汉词」直接放弃，退回全库读，而全库读又拒绝超过 4,096 行的库。现改为按证据上界排序逐行证明、提前截止，在真实快照上 p50 约 16 ms。重跑（付费 1.170200 USD，工具报数）结论是两候选仍劣于默认：hook 增益 −1.74（CI95 [−2.36, −1.12]），orca-run 增益 −1.21（CI95 [−1.81, −0.57]），**默认都不切**。#700 的下一步是 replacement 对多行 prompt 返回空，不是继续加样本。bundle 里的旧结果已备份为 `*.pre-saturation-20261218`。
- **#701**：新增 `injection.inline_stable` / `inline_retrieved` 两个开关，默认 null，此时跟随旧的 `inline_bounded`，字节不变。
- **门**：S1 分支 rebase 到 `bac397c` 后全套 1,923/1,923（`.git/worktrees/converge-s1-20261218/life-full.log`）；饱和分支 1,903/1,903（`.git/worktrees/recall-saturation-20261218/proof/full22.log`）。两个 worktree 都保留，因为证据日志在里面。
- **未做**：S2–S5（replace 写、backstop/triage、存量计划、删除周审计）；Claude Code 的 `api-request-blob` 还会把工具结果和 hook 上下文抄进 4,000 字的抽取摘录，应另开一条 issue（#694/#704 输入层）；真机 current-link 迁移仍需人执行（Orca handoff §八 第 000 条）。

### 1.上一轮 2026-12-18（Orca 会话 `c371d66d` 第一批）—— current 单链安装、周审计限界、写入收敛 spec、默认召回评测

- **已快进本地 main**（主题行）：`docs(agents): make AGENTS.md the single English rule source (#708)`（`CLAUDE.md` 现为一行 `@AGENTS.md`，Rule 13 外部写入表在英文 `AGENTS.md`）；`fix(db): rotate migration backups with their sidecars and verify them immutably (#662)`；`fix(hooks): stop grading the previous turn from the next prompt's wording (#705)`；`fix(daemon): bound the contradiction audit to recent memories' nearest neighbours (#698)`（最近 7 天 × 3 近邻、周预算 700→100，O(N²)→O(recent×N)；`stats` 告警行改为 "a record, not a to-do"）；`fix(daemon): treat a backend exiting 126/127 as unavailable …`；`docs(spec): design write-time memory convergence (#698)`；`fix(retrieval): read head and tail of a long prompt …(#699)`（无评测证据）；`feat(eval): default-vs-candidate private corpus …(#696, #697)`；`feat(release): route every install through <dataRoot>/current (#686 #695)`。
- **门**：current-link 分支 rebase 到最终 main 后 Node 22 全套 1,899/1,899（`.git/worktrees/current-link-20261218/proof/full22-rebased.log`），即本仓最终 main 的整套；13 个具名变异在 rebase 前基点见红。small 批 1,964/1,964；eval 批 1,980/1,980。
- **#686/#695**：所有安装面只写 `<dataRoot>/current/...`，`release use/rollback` = `current`/`previous` 两链原子 rename（+`--restart` 校验 daemon 实际加载 root），v1 逐面改写与 `.next` 删去约 1,700 行；数据根**不搬**（`~/.ccmem` 与 `$HOME` 下 `<cwd>/.ccmem` 撞名），默认路径收敛到 `scripts/lib/paths.mjs`。**本机仍是旧直连 checkout 安装**——真机迁移命令见 Orca handoff §八 第 000 条，需人执行。
- **#696/#700 评测**（付费 2.515945 USD，工具报数，176 次调用）：私有 bundle `~/.claude/ccmem-eval/{hook,orca-run}-20261218`。两候选（hook replacement、Orca ranked）在真实库上 100% 返回 0 行（大库饱和 `unavailable`），按事先判据**两默认都不切**；下一步先修饱和再用同 bundle 重跑。Orca 默认每任务约 8 行无关（精度 0.16）。
- **写入收敛 spec** `docs/superpowers/specs/2026-12-18-write-time-convergence-design.md`（独立复审 14 条已处置）：实测 30 天 +209 条／天、抽取 1,710 USD、审计 519 USD，约 34% 新行并非新主张；Q1–Q5 已于同日晚裁定，S1 shadow 已上线（见 §1.最新）。
- **summarize 超时诊断**：凌晨 02–10 点 21 次 120 s 超时为外部 CLI/API 延迟（同窗成功调用 p50 50–100 s），非输入过大；10 点 claude CLI 重装后恢复。daemon 已按 #581 规则自重启加载新代码（`admin daemon status` 无 STALE）。
- `config.json` 有明文 OpenAI key（未外泄，建议轮换）。Qoder 钩子已于同日晚移除（见 §1.最新）。

### 1.上一轮 2026-12-17（Orca 会话 `2ccd35ef`）—— #686：保留中断首次选择的证据

- `fix(release): preserve interrupted first selection evidence (#686)` 已快进本地 main。`release use` 与 `rollback` 在改路由、收据或 supervisor 前拒绝仍存在的 `.next`；不能查证不存在也拒绝。旧 v1 残留没有可验证的前后像和制品归属，**不自动删除或恢复**；已提交选择的重试仍保留回退边。设计 `docs/superpowers/specs/2026-12-17-interrupted-selection-preservation-design.md`，计划 `docs/superpowers/plans/2026-12-17-interrupted-selection-preservation.md`。
- 独立复审无阻断，候选 Node 22.23.4／24.22.3 发布三文件各 134/134；Node 24.22.3 全套 1,970/1,970、零跳。四条独立变异见红，双 diff 0 B（`.worktrees/686-first-selection-20261217/.git/686-proof/`）。实际合后独立 clone、Node 24.22.3 `sh scripts/run-tests.sh --test-concurrency=2 --test-reporter=dot tests/integration/admin-release-command.test.mjs tests/integration/admin-release-inspect.test.mjs tests/integration/admin-release-use.test.mjs` 134/134、exit 0（`.worktrees/686-selection-postmerge.lkZcUh/affected.log`），不是合后全套。未部署，尚无受管 intent 统一恢复、真实 loaded route/ready、迟到 supervisor 或旧写者排他证明。#694 B 仍不开，#656 保同步。

### 1.上一轮 2026-12-17（Orca 会话 `d7b3d5`）—— #686：重试已选中的 B 保留回退边

- `fix(release): preserve the previous deployment on selection retry (#686)` 已快进本地 main。保留原 v1 可识别的 A→B 盘面与回退证据。硬中断发生在替代 supervisor 已读到 B plist、CLI 尚未返回时，重复普通 `use B` 不再重写盘面、收据或备份；实际 `rollback` 把三面切回 A。残缺、`.next`、路线或 plist 漂移拒改。显式重载失败不单独把 plist 补偿回 A；不把 disk 选择称为运行态加载。
- 冻结候选 Node 22.23.4／24.22.3 发布三文件各 125/125，Node 24 完整门 1,952/1,952 过，0 跳；14 条隔离变异具名见红。实际本地 main 另建 `.worktrees/feedback-merged-686-d7b3d5`，Node 24.22.3 `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/admin-release-{command,inspect,use}.test.mjs` 同三文件 125/125、0 跳、exit 0（`.git/686-merged.log`），是合后定向；全套见 `/private/tmp/ccmem-686-qualification.ECzggA/full24-final.log`。设计追加 `2026-12-13-recoverable-deployment-design.md`，计划 `2026-12-17-release-selection-retry.md`。
- **#694 当前 CLI**：`fix(memory): make explicit save replacement atomic (#694)` 等值整合进本地 main。准备、embedding 在锁外；短同步事务同查替换资格、插入、退役、审计和受影响缓存更新。失败不宣称保存，后置可选近重失败只告警。既有前置 Tier 1.5 未改，维护记录不属于替换事务；自动审查拒绝跳过预检一次，未重试。私有真 CLI、独立 SQLite 与序列化导出证明触发器回滚及离线并发败方不残留，冻结 Node 24 全套 1,943/1,943、0 跳，Node 22 新 CLI 9/9（`/tmp/ccmem-694-atomic.4lyfrh/`）。首个组合合后门 1,960 过／1 红：本会话 runner 的 `umask 077` 将夹具创建的 0640 模式掩为 0600，原判据未改；同树 `umask 022` 定向 plist 56/56，随后实际 main 同一检出 Node 24.22.3 `npm test -- --test-concurrency=2 --test-reporter=spec` 1,961/1,961、零跳、exit 0（`.worktrees/feedback-merged-694-d7b3d5/.git/694-merged-normal-umask.log`）。
- 仍开：选择提交前可恢复 intent、真实 loaded argv/route/ready、迟到 supervisor 和排他。旧 managed 候选不合；#694 B 不开，#656 保同步，已安装的旧 CLI 不受新事务约束。未部署、未动真库或服务，无 provider/cache 测量。Orca 交接 §3.最新有跨仓状态。

### 1.上一轮 2026-12-16（Orca 会话 `0531dc`）—— #694/#703：离线撤回产生新版本

- `feat(eval): qualify reversal as a new memory revision (#694 #703)`、`test(eval): witness the reversal cursor from a second connection (#703)` 已在本地 main。复用 `ccmem-lifecycle-fixture-v1` 及其 owner-fenced SQLite 事务。A→B→无关 X→C，撤回 C 恢复 B 的内容为新行；历史 A/B/C 保留，X 不受影响。预期当前版本、同事实前驱、事务失败和回执重放各有判据，既有 fixtures 不变。设计 `docs/superpowers/specs/2026-12-16-correction-withdrawal-evidence-design.md` 独立复审后写同名计划并实现，独立代码复审补持久游标。
- 门：以 `test(eval): witness the reversal cursor from a second connection (#703)` 的两份独立冻结候选／实际合后 clone，Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<Node24> npm test -- --test-concurrency=1 --test-reporter=dot` 均 1,934 过、0 跳、exit 0。六条 clone 变异各见红、双 diff 0 B。Node 22.23.4／24.22.3 从 Orca 根经 `node --disable-warning=ExperimentalWarning --import tsx <ccmem>/scripts/acceptance/memory-consumer-pair.mjs <ccmem> <Orca>` 都确认撤回后的新包 ID、两个已生成包不变、离题空、读库不改；不是 A2 派发、真 provider 或缓存。
- 生产 v1 的迟到覆盖未修：其 stdin 无权威源序，不能用进程锁、到达时间或可移动的 ref 补出顺序。续证来源、耐久接纳与 #656 旧入口排他；#686 保独立磁盘候选。Pi 1.7.0 公共扩展接口静态核实缺共同请求标识，原 #699 候选拒合不动。#696/#697 等两组具名私有输入与落盘目录；#700 改写、#701 新宿主及缓存、#704 生产自动整理未验。无换装、付费、迁移或默认变化。

### 1.上一轮 2026-12-16（Orca 会话 `724800`）—— #694/#699：Pi 当前任务延续候选

- 候选 `feature/694-task-lineage-724800`，主题 `feat(memory): bind Pi continuations to an observed active task (#694 #699)`：从 Pi 唯一匹配的交互输入绑定当前会话、目录、leaf，再有界向上取当前任务；旧分支、竞争输入、带图、编辑／压缩屏障或不明来源不猜。只在现有 `applicable.mode: replace`＋stock 文件投递时，给当轮有界隐藏回应；不会把由旧任务挑出的字节写进共享文件，不把 hook 返回说成模型读到。默认与其它宿主不变。设计先独立审、修订后写计划，均在候选 `docs/superpowers/` 下；审阅处置、红绿与验证见该树 `.superpowers/sdd/2026-12-16-pi-task-lineage/`。
- Node 22.23.4 的现有真 CLI 与 Orca 合成配对两次同字节；较早的两版 Node 定向都绿。保留冻结门首跑的 13 个 `ERR_MODULE_NOT_FOUND`（最初把共享规则放在 `integrations/`，正好暴露复制 `scripts/` 的旧库和 warm fixture 不闭合），用 `fix(memory): keep continuation policy in the scripts runtime closure (#694)` 改模块归属，不改原判据。
- **拒合候选**：独立复审及隔离 `unbound-preflight.test.mjs` 见红：较早扩展预检跨过 settlement 后先恢复，可取走后来真人同文输入的 task hint。当前 leaf 相同不代表同一请求。候选主题 `test(memory): preserve the no-merge Pi preflight counterexample (#699)` 保留复现，续手要宿主提供两事件可核对的请求身份；不加延时或同文字猜测。冻结 `fix(memory): keep continuation policy in the scripts runtime closure (#694)` 树在 Node 24.22.3 `TMPDIR=/private/tmp CCMEM_INSTALL_NODE_PATH=<Node24> npm test -- --test-concurrency=1 --test-reporter=spec` 1,934 过、0 跳、exit 0，单列的红证不在普通整门里。复审的父边／可选失败回退、反馈错归、返回观测和 16 KiB 边界也留候选处理。
- 实际新候选 Pi 命令被自动审查拦下，未换路线执行该包；历史 stock 文件证据见下一节。私有 #696/#697 等具名输入和私有输出目录。生产 v1 迟到覆盖未修，#656 保同步，#686 磁盘候选与旧写者排他仍分开。不搬库、不换装、不改变默认，不把本轮配对当 cache 或任务收益。

### 1.上一轮 2026-12-16（Orca 会话 `9ce799`）—— #694 证据窗口、事务替代及真实消费者对照

- `fix(memory): exclude future definitions from current run exports (#694)`：ranked 和默认 current export 共享 scope／状态和毫秒时点资格，创建等于点时收入，过期等于点时不收入。旧默认在正向夹具多出未来行，按旧 `0.7` 输出不变，Orca 不需要随之改协议。
- `feat(eval): qualify closed evidence and atomic recall revisions (#694)`：`ccmem eval replay --bundle <fixture> --json` 增 `ccmem-lifecycle-fixture-v1`；只接合成，先由控制者绑定流和完整封存内容，读完整 LF，重验已消费前缀，以真实同步行写入、owner fence、supersession SQL、审计和同事务收据从空副本写 A→B。跨连接负例：重试、乱序、变更字节、截断、旧凭据、不同事实、晚到旧版本、部分 UTF-8、SQLite 收据失败。旧 replay 格式不变；独立复审发现孤立代理项会在 SQLite 键里合流，`fix(eval): preserve fixture identity across UTF-8 storage (#694)` 先红后修。设计与计划在 `docs/superpowers/{specs/2026-12-16-evidence-to-recall-design.md,plans/2026-12-16-memory-lifecycle.md}`；私有证据在工作树 `694-lifecycle-9ce799` 的本轮 SDD 目录。**这不是生产事件 writer、认证来源或 v1 乱序修复**。#656 仍保持同步；#698/#703/#704 续证真实分支身份、耐久接纳、旧启动器退场后才能开启。#686 仍是另一个磁盘候选。
- `test(memory): pair real hook and Orca bundle decisions offline (#694)`：Node 22.23.4，从 Orca 根 `node --disable-warning=ExperimentalWarning --import tsx <本仓>/scripts/acceptance/memory-consumer-pair.mjs <本仓> <Orca>` （Orca 产品树同 `docs(handoff): record blocked main publication (#694)`），结果两次逐字节相同。按合成用例分开看：hook 词法→替代目标命中 2/4→3/4、非目标 2→0，Orca 默认→ranked 命中 4/4→3/4、非目标 14→0；两种 ranked 路径各有一条正确空及一条具名拒判。换说法仍漏，旧词法精确查询可收未来 row，不能据这组切默认。旧产包及 SHA、不变的读取库、新包只见新值有真实 CLI 观察；不等于在途 run 或真实宿主模型提交。#696/#697 私有基线仍缺具名来源及私有输出位置；没有真实 prompt、模型收益或缓存计量。
- #701 的 Linux 隔离真 Pi 文件投递已验：Pi 1.7.0、Node v22.23.2、产品树 `feat(eval): qualify closed evidence and atomic recall revisions (#694)`。`sh <pi-proof>/docker-run.sh controls` 检查后，`python3 -I <pi-proof>/pty-run.py {off,stock} verified` 分两臂。同一容器隔离，子进程回环 HTTP 200，IPv4／IPv6 对照无路由，宿主数据根与 Docker socket 不可见。off 实际 1 次请求无标记；stock 2 次请求：先有读指令，真 `read` 后以同一工具调用 ID 返回本地文件原字节。私有 `<pi-proof>` 由本轮 progress 指向。追加 `python3 -I <pi-proof>/task-switch/pty-switch.py verified`，同一真实会话两轮提示各选一条动态事实，实际两次 `read` 带不同调用 ID 回到各自下一请求。第二轮新文件和新工具结果只含 B；A 只留在前一轮历史工具消息。以上是合成端点的真实交付，不证模型自主使用、压缩／重启刷新、其他宿主、provider cache。未付费、不改默认、不换装。#695/#702/#705 仍暂缓，#646、#678 和测试者旧库 verdict 各自继续。
- 产品冻结候选在 `test(memory): pair real hook and Orca bundle decisions offline (#694)` 的独立 clone，Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<node24> npm test -- --test-concurrency=1 --test-reporter=spec` exit 0、1,924 过／0 跳；实际快进后，以 `docs(handoff): record matched memory consumers and Pi file delivery (#694)` 的另一独立 clone 同命令 1,924 过／0 跳、exit 0。合后 Node 22.23.4 选择 `lifecycle-replica`、`eval-lifecycle`、`eval-replay`、`run-memory-export`、`orca-correction`、`applicable-memory-lifecycle`、`applicable-memory` 七个 integration 文件用 `sh scripts/run-tests.sh --test-reporter=spec` 78 过／0 跳。最终 14 条具名 clone 变异见断言红、复原双 diff 0 B。合后两端配对两次，逐字节同候选。Orca 与 ccloop 常规发布尝试被自动审查拒绝，未重试，不以本仓另一路发布同批内部证据。四仓远端用 `git ls-remote` 当场读回。原始产物见本轮进度记录。

### 1.上一轮 2026-12-15（Orca 会话 `0e0391`）—— #694 交互词法替代；#701 本地投递诊断

- 主题行 `feat(memory): qualify an interactive recall replacement (#694)`、`fix(admin): distinguish local delivery from provider cache (#701)`、`fix(memory): isolate replacement delivery from bookkeeping failures (#694)`。现有 `retrieval.applicable.enabled:true` 且 `mode:"replace"` 才整条替代旧交互检索；只开 enabled 仍是旧补充。替代以同一快照与 `asOf` 绑定当前稳定区和动态词法选择；选中但已交付的稳定项不占动态名额。超限/拒判不回旧检索；文件可写时清旧动态，写失败或硬超时不冒充已清。冻结失败走原诊断。交付不被辅助记账拒绝吞掉；注入观察与反馈一起回滚，空 bounded-inline 启动回执取代上一条。候选开关缺省不启，不合 025、无新增 embedding/写路径、不改 Orca/ccloop wire 与冻结包。`replacement-v1` 合成回放共用规划和选择，不用历史猜「继续」。
- 设计、独立规格审阅处置及计划见 `docs/superpowers/{specs/2026-12-15-recall-replacement-design.md,plans/2026-12-15-recall-replacement.md}`。最终独立复审的交付、冻结、时钟及缩进问题用真 hook/SQLite 见红后修；低风险余项是 `diagnose --config` 可能将新 opt-in 键列为未知。最终克隆八条原变异与七条复审变异各打红自己的可执行断言；还原两种 diff 都为 0 B。原始证据在具名工作树 `694-recall-replacement-0e0391` 的本轮 ledger 同目录。最终产品锚点 `fix(memory): isolate replacement delivery from bookkeeping failures (#694)` 的复审冻结候选在 Node 24.22.3 按 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<node24> npm test -- --test-concurrency=1 --test-reporter=spec` 1,911 过、0 跳、exit 0（`reviewed-gate.log`）；实际合后独立 clone 同命令 1,911 过、0 跳、exit 0（`merged-gate.log`），Node 22.23.4 定向 108 过、0 跳（`merged-focused22.log`）。两次合前合后是独立检出。
- Node 22.23.4 真 CLI＋Orca `produceMemoryBundle` 的合成配对保持离题无包、更新后新包只见新、旧包与只读库字节不变；真实 v1 `orca-correction upsert` 的迟到旧输入可覆盖新值。隔离 `node correction-ownership-probe.mjs <冻结候选>` 用真 `consumeOwnedWrite` 和 supersede 验事务回执、故障回滚、重试、来源变更、跨 scope、旧凭据和旧 revision 拒写；临时 receipt 不进生产，不证明旧写者排他。#656 保同步、#686 候选原样；#698/#703/#704 先走认证增量来源与接纳。#695 不搬库、#702 不建 wiki、#705 不删活路径。
- #696/#697 有合成 A/B 和入口回放，不是私有质量门，仍须具名来源和落盘目录，分 hook/Orca 两组。大可见范围短词仍会拒判，不能用大 LIMIT 冒充完整；作用域 seek 的候选不能解决真正大的可见池。#701 `diagnose --injections` 人读版只报本地投递和 `provider cache: unmeasured`，JSON 不变；无已合格隔离 runner、无缓存/付费或实际安装。不改默认开关，不搬库，不上线。本仓常规 `push origin main` 被发布审查拒绝一次，未重试或改道；Orca 新交接在独立文档工作树，不等同 Orca main。远端只认 `git ls-remote` 实测。

### 1.上一轮 2026-12-15（Orca 会话 `c4f74d`）—— #694 共用复合任务选择，无默认切换

- `feat(memory): share a bounded compound-task recall decision (#694)` 与复审修正已快进本地 main。现有 opt-in TUI 补充、确认目标导出和 applicable 回放共用受限查询计划、SQLite 同一读快照和分句轮转去重。中段显式任务、彼此独立的精确与普通证据不再互相吞掉；引用、围栏、标题、文件名与换行不冒充动作。不能判完仍具名 unavailable，不把局部候选冒充完整。TUI 仍只补一条，Orca 最多六条并保留其标签资格。没有新 flag、默认改动、schema 025、embedding 调用或既有判据改写。设计与计划见 `docs/superpowers/{specs,plans}/2026-12-15-shared-task-recall-policy*`。
- **门**：以 `fix(memory): keep recall clauses out of excerpts and preserve file names (#694)` 产品树，Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<该 Node> npm test -- --test-concurrency=1 --test-reporter=spec` 在冻结候选与实际合后 main 的独立 clone 各 **1,897 过／0 红／0 跳，exit 0**。Node 22.23.4 同树八文件定向 57 过（`sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/{applicable-memory,recall-intent-hook,eval-replay,recall-score-evidence,eval-query-vector-seam,applicable-memory-lifecycle,bounded-inline-injection,run-memory-export}.test.mjs`）。旧码 9 条先红，独立复审另见文件名前缀、换行和 Setext 标题三红后绿；尾点处理改为一次后向扫描，不宣称线上提速。最终 17 条具名 clone 变异各见断言红、复原双 diff 0 B。第一次全门保留 3 红：候选 clone 落在 `node_modules`，Node 拒 OMP/pi 的 TS type stripping；同一树在普通路径定点 39/39，最终普通路径整门见上。第一遍围栏长度变异未打红保留，拆开负例后最终见红。原始门和变异在 `.worktrees/694-policy-qualification-20261215/`。
- **可交付的边界**：私有合成 SQLite 与真实 Orca `produceMemoryBundle`／本仓 CLI 配对（Node 22.23.4，候选最终树，脚本 `feature/694-recall-policy-20261215` 工作树的 `node_modules/.qualification/paired-recall.mjs`）确认顺序、标签、离题和饱和省略、既有冻结包及读前后库字节不变。不是 provider 投递、真实私有语料质量或自动修订证据。无实际换装、daemon 重启、付费、repin。默认投递和既有 `work.memory`／`ccloop-memory-v1` 不变。
- **续手**：#701 无已通过 TCP 正控的隔离宿主 runner，没有重试被拒动作；先证完整子树隔离及真实请求的读回，再量缓存。#696/#697 私有回放需具名来源和私有落盘目录，合成回放无语义增益结论；冻结向量签名判据不动。作用域索引仍候选，不合 025，裸「继续」不猜活动分支。#698/#703/#704 继续从同 scope、来源按范围绑定、耐久接纳与原子替代着手，先证 #656 排他，不新增生产 writer。#686 保留磁盘候选及三项阻断；#635/#661/#693 等受影响库 verdict；#695 不搬库、#702 不建 wiki、#705 不删活路径。本轮常规 push 被自动审查拒绝一次；未重试、不改道。随后 `ls-remote` 读回远端仍在轮前，本节和新产品在本地 main。

### 1.上一轮 2026-12-15（Orca 会话 `cfea66`）—— #694 共享评分证据；#686 磁盘候选暂缓

- `fix(memory): score shared recall from actual FTS hits (#694)` 将词法回退、混合和 OR shadow 的加权实现收成一处，FTS 分按各自的真实返回池计算一次。旧词法回退会给 LIKE-only 行满分或负分，两种真实 SQLite 见证先红。正式混合和 shadow 原已正确，不改门、语义输入、预算或可选任务投递。`test(memory): qualify the lexical golden correction and isolate vectors (#694)` 按人授权只校正默认／显式 AND 的两条词法金样预期，原金样文件字节不变。设计与计划在 `docs/superpowers/{specs,plans}/2026-12-15-shared-recall-evidence*`。
- **门**：两版 Node 用 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<该 Node> sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/{recall-score-evidence,fts-or-switch,applicable-memory,recall-intent-hook,eval-replay,eval-query-vector-seam,shadow-or-583,run-memory-export}.test.mjs` 各 47 过。首轮冻结门（评分提交，Node 24.22.3、`TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<该 Node> npm test -- --test-concurrency=1 --test-reporter=spec`）1,882 过／1 红；原 `fts-or-switch` 金样红保留。补判据后独立复审无阻断，最终冻结候选与实际快进后的 main（`test(memory): qualify the lexical golden correction and isolate vectors (#694)`）由两份独立 clone 用同命令各 **1,883 过／0 红／0 跳，exit 0**。删缺席保护、错 singleton、反转 rank、shadow 用空池、重引旧金样误分五条克隆变异各见断言红，复原双 diff 0 B。未量线上时延。
- **#701 / #696**：严格宿主探针 Node 24.22.3 四个检查均 `EPERM`（包括允许的 TCP 正控）；无真实宿主投递、cache 或付费。历史 Codex 对照是关闭与默认文件投递，并非内联。公开合成 `eval replay` 通过；私有包回放被权限层拒绝，不改道、不重试。线上「继续」不猜活动分支，`candidate/694-visible-scope-index` 未合、不带 025；先证落地收益及混合版本安装。
- **#686**：独立复审暂缓 `candidate/686-managed-disk-qualification`，原补丁未动。Node 24.22.3、禁止真实 supervisor 和网络的私有 CLI `admin migrate` 后执行 `admin daemon uninstall`，实见假 supervisor 收 `bootout`、被删的是私有 HOME 外的**合成**夹具，两个命令 exit 0。另有制品校验等待后使用过时路径、selection 同步后未重读第三态、intent unlink 后目录同步失败无法按 ID 恢复的静态阻断。先把测试路由准入、最后观察与持久退休证明加成负例，再跑冻结门；不实际加载，不改变 #656 同步写。

Hindsight、Letta 等对比只作架构参考；这片并不宣称已经替换召回策略。独立 clone 的原始日志保留在 `feature/694-shared-recall-20261215` 工作树内 `.git-score-*`、`.git-frozen-*`、`.git-merged-gate.*` 与 `.git-final-mutations.*`。本轮未做真实安装／daemon 重启；直接链接主工作树的 hook 可能在后续调用读到本地新源码，实际加载需现查。

### 1.上一轮 2026-12-15（Orca 会话 `9abf3e`）—— #694 精确证据先判；作用域索引未切换

- **已快进本地 main**：`fix(memory): qualify exact recall before ordinary cues (#694)` 与 `test(memory): witness exact tier and maintenance independence (#694)`。精确 FTS 候选独立：已证命中不被普通词或双字中文回退拖掉，只有完整未命中才选较弱结果，不可用不是空。查同一快照中的规范 trigram 与维护触发器定义；不宣称发现任意静默外部损坏。默认、embedding、版本化输出形状、旧包与线上「继续」不改。独立设计复审后写计划，再实现与独立产品复审；`docs/superpowers/{specs,plans}/2026-12-15-scoped-recall-*`。
- **门**：Node 24.22.3，`TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<该 Node> npm test -- --test-concurrency=1 --test-reporter=spec`，最终候选与实际合后独立 clone（上述 `test(memory)` 产品树）各 **1,878 过／0 红／0 跳、exit 0**。最终合后 Node 22.23.4 三文件专项 26 过；Node 24 在复审加宽反例前同专项 26 过，最终见全门。旧码先见精确丢失、混入普通结果、缺触发器三红；最终六组独立 clone 变异见断言红、双 diff 0 B。完整日志保留在会话的私有 `ccmem694-exact-proof` 证据根，不改既有判据。Node 24.22.3 用 `node --input-type=module` 在隔离根分别调用前一交接树及上述合后树的 `scripts/hook.mjs {session-start,prompt-submit} --agent <kind>`：默认 8 个输出与 4 个上下文文件逐字相同；四种输入不是四个真实宿主。
- **候选而非发布**：`candidate/694-visible-scope-index`（主题 `test(memory): witness the physical scope seek budget (#694)`）只在测试库创建 `(scope, project_key)` 索引。Node 22/24 以同三文件定向各 29 过；复审补实际查询读取配额与错名索引的小库回退，五组 clone 变异各红，双 diff 0 B。真实覆盖索引 SEARCH、两个 seek 的剩余配额与合计 4,096/4,097 见证通过；40,001 行合成库能拒未证索引并在合格索引下捞回目标。私有 `node qualify-v25.mjs` 两版通过未迁移读、迁移冲突保留 ledger、旧读写已迁移副本；也见新版 hook 在 v24 冻结，故**不把迁移带进本地 main 或真实安装**。未证大可见 scope 的短词／改写、私有基线与生产调度。
- **真实 CLI 与写权边界**：Orca `produceMemoryBundle` 配合真实 ccmem 的合成显式 `save --replaces`，新包只取新、旧包哈希不变、离题空、读取库字节不变（Orca §3 最新）。私有 Node 24 双代 owner＋真实旧 `hook.mjs prompt-submit`：旧 credential 确实拒，但新 owner 存活时旧 hook 仍写 `context_write_log`；#656 保同步，禁止宣称排他或新增生产 writer。#698/#703/#704 仍缺认证来源、耐久接纳和实际自动修订。
- **未越界**：普通 loopback listener 恢复，但受限 Node 运行时启动后允许 TCP 仍 `EPERM`，邻端口、外网与合成外部数据也拒；未得正控，不启宿主／不付费／无 cache。`ccmem eval replay` 公开合成项复跑 4/4；未复验私有基线。#686 独立候选 `candidate/686-managed-disk-qualification`，未合入；只处理磁盘，不当运行排他证据。#695 不搬库、#702 不建 wiki、#705 不删活路径；#635/#661/#693 等旧库脱敏 verdict，不 apply。生产 data root、daemon、安装、默认开关与 ccloop pin 均未动。发布状态看 `ls-remote`。

- **收尾**：#686 候选改动尚未提交，留在上述具名隔离工作树；`.superpowers/sdd/2026-12-14-recoverable-disk-deployment/candidate.patch` 的 SHA-256 已与实施者报值复核一致。实施者报告真实 CLI 三文件 Node 22／24 各 88 过、Node 24 候选整套 1,893 过／0 跳，均为隔离候选证据；独立复审、冻结 clone 全门与具名变异未完成，不合、不实际加载。普通 ccmem main 推送被发布权限审查拒绝一次；`ls-remote` 现核未更新，不拆推、不改渠道。Orca／ccloop 同轮交接未向远端发，SyncSkill 无改动。最终边界见 Orca 本轮 T2 检查点。

### 1.上一轮 2026-12-15（Orca 会话 `fd3ed2ac`）—— #694 有界召回续片；#661/#693 只读诊断

- **已快进本地 main**：`fix(memory): qualify bounded scoped and short Han recall (#694)` 收紧两端共用的 opt-in 选择器。不改默认、embedding、原有稳定区/冻结包和 `orca-task-memory-v1`。常见短中文词须两条不同证据，不抢原八个长词位。FTS 饱和或两条短线索需要另取完整集合：只在物理最多 4,096 行、资格后最多 256 行内判，超出具名 unavailable，不把前缀误当完整。内容与 ranked tags 各限 8 KiB；评分后才读胜出元数据，锁定同一读快照，拒错型／读不到的 FTS。`applicable-v1` 回放区分空与不可用，既有 fixture 无 selector 不变。大库短词仍需真正作用域／词项访问路径，裸「继续」及旧私有向量签名未证，不开默认。
- **已快进本地 main**：`fix(admin): distinguish legacy extraction skips and CHECK drift (#661 #693)` 只读健康统计把精确旧 `failed` surrogate 归 skipped，普通异常同文在写入前加前缀；历史同文无法追溯区分。诊断仅添 CHECK 类别，不出约束 SQL、名称和值，不改阈值、表或严格修复准入；`admin cron --issues` 仍读原状态。#635 真实旧库仍等测试者 verdict／必要脱敏 DDL，不 apply。
- **资格**：独立 spec review 后写 plan，再实现，每个 Important 补先红判据。召回两版 Node 最终产品逻辑专项各 24 过，其后真实 non-trigram 见证纳入组合定向（Node 24 的 `applicable-memory`、`admin-migration-shape-details`、`daemon-health`、`summarize-pending` 四文件 **35 过／0 跳**）。诊断最终版 Node 22/24 的五文件专项各 **169 过／0 跳**。末版分别十和十六组具名 clone 变异见红，恢复双 diff 0 B。候选合并树 `fix(admin): distinguish legacy extraction skips and CHECK drift (#661 #693)`，Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<绝对 Node> npm test -- --test-concurrency=1 --test-reporter=spec` **1,874 过／0 红／0 跳**；实际合后记录见本节末。保留早期 1,863 过／1 红（A10 输出 0 vs 4321）和诊断先前树另一条 A10 dispatch 顺序红；A10 输出一例旧树与候选各定点 5/5，是重跑，不作根因裁定。资格材料 `/private/tmp/ccmem-694-f1e237.FAKHHD/` 和隔离诊断检出的 `evidence-661-693/`。
- **配对和成本**：`node --disable-warning=ExperimentalWarning paired-artifact.mjs <Orca 精确 S14 制品> <候选 ccmem>`（Node 22.23.4，上述组合树）真实 CLI 按中文和远处干扰的精确目标各取一条、离题为空、合成 DB 字节不变，`ccloop-memory-v1` 不变。`node recall-cost.mjs <恢复的基线 clone> <召回候选>`（Node 24.22.3，`fix(memory): qualify bounded scoped and short Han recall (#694)` 产品代码）内存库合成观测：40,001 行正常 FTS p50 0.290→0.275 ms，两臂都命中；2,001 行饱和恢复 1.493 ms 与短 Han 1.102 ms p50（旧臂拒绝／空，不是提速对照）；40,001 行短词拒判 p50 0.720 ms。不是实机 hook、缓存或整体质量指标。
- **不能越过的边界**：隔离 loopback 预检 listener `EPERM`，无真实宿主启动或付费／cache；离线协议 4/4 只验人工构造请求的 Read 回执关联，`/private/tmp/ccmem694-host.U2iQmryV/`。下一轮先证专用 loopback 可达、邻端口和外部网络不可达、全进程树无真实用户状态，再做宿主与 cache/任务质量对照。没有启动新写者、schema、切换或回写真实数据。增量生产写入、明确替代、原子覆盖和陈旧撤销设计在 `docs/superpowers/{specs,plans}/2026-12-15-memory-authority-and-delivery*`；#656 保同步、#686 保 disk-only，#695/#702/#705 待证，不用人工评分作产品前置。发布状态按实查远端，不从本机主线推断已安装。
- **实际合后门**：同一产品提交、独立 main clone、Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<绝对 Node> npm test -- --test-concurrency=1 --test-reporter=spec` 首轮 **1,873 过／1 红／0 跳**：`daemon-stop-wait-budget` 的 container-fallback 清理 `kill EPERM`。未改该判据；旧基线和合后树单文件各 2/2 只是定点重跑。随后同树同命令完整再跑 **1,874 过／0 红／0 跳，exit 0**，原失败保留，`merged-main.log`／`stop-{mutations,merged}.log`／`merged-main-repeat.log`。不据绿复跑确认 EPERM 根因。

### 1.上一轮 2026-12-14（Orca #694 适用性召回轮）—— 有界任务召回、隔离生命周期见证

- `feat(memory): qualify bounded applicable recall (#694)` 已快进本地 main。`retrieval.applicable.enabled` 缺省 false；开启时四种 agent 共用同一 prompt hook，只有当前显式请求的精确标识符可加一条，当次稳定区已交付的项不挤掉原召回。原 embedding 输入、普通回退和投递姿势不变。`export --json --current-for-run --query-stdin` 返回 `orca-task-memory-v1`：仅当前项目＋全局，资格／证据在结果截断前判，一次最多六条；FTS 池超过 256 个 ID 时拒判，TUI 保留原结果。新响应不迁库、不调模型，旧 current export 与 `0.7` 各自不变。
- 合成 replay `policy:"applicable-v1"` 由实际查询在固定时点排除仍在库里的未来、已过期、已替换行，不拿标签作检索条件；旧 fixture 原样。两臂四案例均满足原标签，普通查询新臂少给一条，不宣称全语料或语义增益。真实本地 CLI 与 Orca 配对：两目标取不同记忆，离题为空，合成库字节不变。四种输入通过的是共享 hook，不是四个真实宿主的 provider 投递。
- 隔离生命周期见证：生产摘要截尾会漏中段约定；测试用 receipt 与替换在同一 SQLite 事务，失败不消费、同摘要重试不重复、同偏移异文拒、后缀留到下次。现有 `revert` 会让新旧都可见，**不能当自动撤销**。没有新增生产写者或迁移。设计、审阅处置和计划见 `docs/superpowers/{specs,plans}/2026-12-14-applicable-memory-selection*`。
- 资格：在上述产品主题行对应的候选树、实际合后 main 独立 clone，Node 24.22.3 隔离 `CCMEM_INSTALL_NODE_PATH=<该 Node> TMPDIR=/tmp npm test -- --test-concurrency=2 --test-reporter=spec` 各 **1,859 过／0 红／0 跳、exit 0**。最终 Node 22 同改动定向 `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec` 指定 `applicable-memory*`、`eval-replay`、`recall-intent-hook`、`run-memory-export`：16 过；三条 ccmem 具名 clone 变异见红。私有原始日志留本轮隔离资格目录。未动真实库、daemon、安装、不跑付费或改 pin；真实缓存与分支「继续」、生产增量抽取和启用默认值均待另证。收尾代理的普通 push 因隐私审查被拒，未再试；后续 `ls-remote` 已确认产品、资格交接及拒绝记录均被独立更新带到远端。

### 1.上一轮 2026-12-14（Orca 会话 `fe392bdd`）—— #694 离线词法回放与运行记忆有效性首片

- `feat(memory): replay synthetic recall and qualify current run exports (#694)` 已快进本地 main。`ccmem eval replay --bundle FILE --json` 只收合成 lexical fixture 格式，先验再建内存 SQLite；固定 FTS5/`asOf`，不读继承配置、不调模型、gold 不进检索。控制的 prior 可验「继续」，实际 hook 不读历史文件（当前分支归属未证）；线上仅 `retrieval.intent.enabled: true` 可试长贴文末行的单精确标识符，先 FTS5 与边界过滤后限量，漏则回原检索；不改默认投递。旧私有 replay/向量签名资格未改。公开 `ccmem-evals` 本地 main 的合成件重放 4/4，本轮未推；外部语料原件留在相邻 `datasets/`，未导入、未用私有正文或付费提供商。
- `export --json --current-for-run` 以新版本 `orca-run-memory-v1` 在一次查询提供当前项目与全局未过期条目，旧 export 仍 `0.7`。真实 CLI 的 WAL 夹具见已提交数据、不见未提交事务；SQLite 可以维护 WAL 协调文件，不声称目录绝对无副作用。Orca 拒以旧格式准备新 run，既有冻结包与 ccloop 不变；部署顺序 ccmem 先于 Orca。真 CLI 配对 `/tmp/orca-ccmem-expiry-pair.Tc0R6F/readout.log`。
- **资格**：设计和实现独立审阅；两版 Node 定向最后各 8 过／0 跳（`/tmp/ccmem-694-reviewed.{G54tHU,jJRgI2}`）；Node 24.22.3 隔离 `npm test -- --test-concurrency=2 --test-reporter=spec` 候选 1,851 过／0 跳、exit 0（`/tmp/ccmem-694-reviewed-gate.zc1VRJ`）。变异：过期等号 `/tmp/ccmem-694-mut.22BlpC/expiry.log`，跳过 offline 分流触达 fixture 配置哨兵 `…/lexical.log`（只是假配置），去 exact-before-LIMIT `/tmp/ccmem-694-tail-mutation.cdnRpl`；均见红、复原双 diff 0。**合后门见本节末条**。设计及计划分别 `docs/superpowers/specs/2026-12-14-intent-and-memory-replay-design.md`、`docs/superpowers/plans/2026-12-14-memory-first-slice.md`。

- **实际合后门**：在本地 main 的产品提交 `feat(memory): replay synthetic recall and qualify current run exports (#694)` 的独立 clone 中，同一 Node 24.22.3 隔离 `npm test -- --test-concurrency=2 --test-reporter=spec`，1,851 过、0 红、0 跳、exit 0，完整 `/tmp/ccmem-694-main.JPYxEB/gate.log`。答复标签、测量与复现都没有外发原始记录。没有改真实 daemon 的安装与运行状态。

### 1.上一轮 2026-12-14（Orca 会话 `bf2df192`）—— #635/#661 只读差异已合；不放宽修复准入

- `feat(admin): report bounded legacy schema differences (#635 #661)` 已快进本地 main。纠正本会话前半的判断：迁移生成的 `tasks` 本来就没有旧 status CHECK；本机 `admin diagnose --migrations --json` 两表 `match`，双表 `repair-legacy-schema --dry-run --json` 均 `already_current`。不是测试者那个 `shape_tasks` 现场；没执行修复，也没把无 CHECK 加入 legacy 白名单。
- `admin diagnose --migrations` 在同一读快照内展示已发布列的缺失/变更字段和附加列数，CHECK 或 AUTOINCREMENT 等仅 DDL 差异仍明报。只转交 JSON 中 `tasks_schema` / `memory_feedback_schema`，无 live 列名、默认值、CHECK 正文或数据行；整份旧 CLI 报告不是脱敏件。`repair-legacy-schema` 拒绝、计划 ID、备份和写入规则未改。原报告仍需测试者证据。两轮复审发现的 catalog 同名遮蔽／缺表却读到视图已先红后绿；两连接 WAL 固定跨读取快照。Node 22.23.4、24.22.3 各 `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/admin-{migration-shape-details,diagnose-command,repair-legacy-schema}.test.mjs` 154 过／0 跳；Node 24 候选与实际合后同产品树 `CCMEM_INSTALL_NODE_PATH=<Node24> TMPDIR=/tmp npm test -- --test-concurrency=2 --test-reporter=spec` 各 1,843 过／0 跳、exit 0。日志 `/private/tmp/ccmem-shape-final.pqFWdM/`、`/tmp/ccmem-shape-merged.ZN4HRN`；三条独立 clone 变异各见断言红且双 diff 0 B，见 `/private/tmp/ccmem-shape-mut.M3Qadx/`。
- #686 仍从 disk-only 计划接手，不启用受管新 mutator；#656 保同步，#593 stash 不应用。未手动重启或安装服务，未写实际库或付费真跑。

### 1.上一轮 2026-12-14（Orca 会话 `33fdd56a`）—— #662 已合；#686 独立复审和 CLI 硬切证据

- **#662** `feat(admin): show adjacent backup inventory in db-stats (#662)` 与其交接提交已快进本地 main。以 `docs(handoff): record qualified backup inventory candidate` 树在 Node 24.13.0 `/usr/local/bin/node` 下跑 `CCMEM_INSTALL_NODE_PATH=/usr/local/bin/node TMPDIR=/tmp npm test -- --test-concurrency=2`，exit 0，1,838 过、0 跳，`/tmp/ccmem-662-main-gate.log`。候选 Node 22 / 24.22 证据在上一轮。`db-stats` 计相邻备份、旁车和无法量测的项，不认领、不轮换或清理。
- **#686** 以该合后产品树、私有重定向，在 Node 22.23.4／24.22.3 各运行 `node .git/recovery-qualification/crash-cli-probe.mjs`（Node 22 带 `--disable-warning=ExperimentalWarning`）均 exit 0：真实 CLI 切 B，替身 supervisor 落盘观察 B 后、CLI 返回前硬杀；选择记录已是 B 且原回退边为 A。新进程再次 `use B` 后回退边变成 B，`rollback` 留在 B。另两版 `node .git/recovery-qualification/guard-probe.mjs` 均证明不同数据根的私有进程在同一 SQLite guard 上忙拒，杀持锁者后可取原 intent。后一实验只证锁原语，不证生产路由、旧入口排他或 supervisor 迟到动作。保留 `.worktrees/recover-686-30ae/.git/recovery-qualification/` 的命令和日志。
- **独立复审 REWORK**：v1 plist／链接／备份／选择记录缺各自的耐久边界。现有 mutator 不能靠补 `recover` 动词交付。更正附在 `docs/superpowers/specs/2026-12-13-recoverable-deployment-design.md` 末尾；计划 `docs/superpowers/plans/2026-12-14-recoverable-disk-deployment.md`。显式 enrollment 在与 guard 和 intent 同域的 managed record 内；协作的 lifecycle/install 入口与同一个磁盘恢复流程一起交付；受管 `--restart` 先拒。**未实现、未激活新 mutator**，实际 loaded argv／route、进程归属与 ready、真回切和旧入口排他仍分开验。#656 保同步，#593 stash 不应用。#635/#661 仍等完整脱敏 schema。未操作安装、daemon、真库或真模型。

### 1.上一轮 2026-12-13（Orca 会话 `83a5877c`）—— #662 只读备份盘点候选（已合，见上）

- `feat(admin): show adjacent backup inventory in db-stats (#662)`，在 `/private/tmp/orca-status-ccmem-handoff.dxZiPr/ccmem` 分支 `integrate/orca-83a5877c-ccmem`，**该轮交接时已验未合；本轮合后见上**。现有 `admin db-stats` 人读与 JSON 追加普通备份的逻辑字节／件数，分数字命名、其他、WAL/SHM 旁车；不计符号链接目标、目录或无法测量的匹配项。名字不证明所有权或可回收；不打开备份验完整性，不改保留、轮换、不删除。独立复审找到 UTF-8 失真可能重复计量 U+FFFD 文件；末版用原始目录项识别歧义，无法无损解码的匹配项报 `unmeasured`。合成原始名字夹具先红。独立 clone 的去掉 UTF-8 守卫／误跟随软链／合并旁车三个变异各见断言红，复原双 diff 0 字节（`/private/tmp/ccmem-backup-mutation.l4FFNx/`）。
- 门：Node 22.23.4 `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec` 指定备份盘点单元与集成、原 db-stats、migration-backup、db、db-write-transaction-busy 六文件，32 过、0 跳、exit 0；Node 24.22.3 `npm test -- --test-concurrency=2 --test-reporter=spec` 末版 1,838 过、0 跳、exit 0（均设置 `CCMEM_INSTALL_NODE_PATH`、私有测试根、取消真实命令/密钥继承）。初版全套 1,837 过不是末版门。完整日志在候选父目录的 `final-{focused22,full24}.log`。无实际合后门。生产 daemon、数据库、安装、模型未操作。
- #686 同一账号／服务域下的 enrollment、guard、intent 与可恢复磁盘操作需一起实现；不发布独立 enrollment marker。实际加载／真实回切／旧入口排他仍是不同判据，#656 保同步。#593 stash 不应用，#635/#661 要完整脱敏 schema；现有显式旧库修复仍拒未知形状。

### 1.上一轮 2026-12-13（Orca 会话 `8aba463c`）—— agent 入口、#593 复审、#635/#661 边界

- `docs(readme): add a quick path for agent automation` 已快进本地 main；README 将临时库的无 hook 检查与托管接入分开。Node 24.22.3 隔离 `save` → `list --json --scope global` 读回同一 ID 和内容；合后同树 `sh scripts/run-tests.sh tests/integration/readme-command-coverage.test.mjs` 4/4，`/tmp/agent-entrance.NGDUCskg/logs/ccmem-{final,merged-guide}.log`。首次探针误把 `#1` 当 `m1` 比较，原日志保留；未改判据。
- **#686（本轮）**：`fix(release): preflight deployment destinations before mutation (#686)` 已快进本地 main。现有 `use`／`rollback` 共用首次写入前的目录、入口与 plist 类型/权限预检；rollback 先对齐本机路径，再独立推导 v1 备份文件，保留可用的旧相对链接和缺 plist 恢复。Node 22.23.4／24.22.3 各定向 107 过，Node 24.22.3 候选与合后同一产品提交 `npm test -- --test-concurrency=2 --test-reporter=spec` 均 exit 0、1,826 过／0 跳，独立复审通过、20 个具名变异见红且副本双 diff 0 B。设计、计划分别见 `docs/superpowers/specs/2026-12-13-recoverable-deployment-design.md`、`docs/superpowers/plans/2026-12-13-release-destination-preflight.md`；完整日志在 `.worktrees/686-recoverable-deployment-20261213/.superpowers/sdd/2026-12-13-release-destination-preflight/`。该预检不围栏同时或迟到修改；没有引入第二个 mutator。恢复与排他设计经独立评审修订：guard 与 active intent 同域，实际 argv／route、进程／epoch、ready 分证，staging 不等于激活。真实 supervisor、回切、旧入口排他与 #656 激活均未证。
- **#593 独立只读复审拒发布**：原 stash `candidate #593 startup refusal receipt — not qualified, do not ship` 保持原样。候选不能绑定具体启动尝试、构建、实际数据根；CLI 仍可能被坏配置或 DB 提前中止，另一次启动可覆盖或删除该收据。写入非原子，读写跟随软链，读不设大小上限。下一版先定独立于配置、DB 和 supervisor 的失败记录读链、尝试身份与陈旧性、固定目录和原子发布；其失败记录不得充当 #686 正向运行证据。已支持的旧 schema 只读诊断保留。
- **#635/#661**：Node 24.22.3 使用真实 classifier 和合成 v24 表证实，仅五值 CHECK 不足以认证 `tasks`，可由 nullable 列、DDL 或额外列变成 `mismatch`。合成 SQLite 隔离实验只重建 feedback 可以保留独立邻表，反例有 `tasks` 对选中表的 cascade 时，删表会丢未选行而 `foreign_key_check` 仍为空。现有显式修复为已知形状，现场仍缺完整脱敏 `tasks` DDL、列/索引、两表关联的 FK/触发器/视图和迁移台账；不取实际数据行或库副本。本轮没有改 matcher、修真实库或放宽预检。

### 1.上一轮 2026-12-13（Orca 会话 `f84a3834`）—— #686 只读发布路由检查

- `feat(admin): inspect release routes without activating a build (#686)` 已快进本地 main。`ccmem admin release inspect <id> [--json]` 分开报告制品完整性、上次选择、磁盘入口和未知的运行身份。原 `ccmem-686-inspect` 未提交工作区保留；在 `/tmp/cc686f.WND4Fs/repo` 重放、独立审查并修正。PATH 空项／符号链接的父级、Codex TOML-only／错 event／不支持的路径、plist 顶层与 Node 参数、未知别名及大清单拒绝都有隔离红证；夹具读回记录软链目标，Node 权限夹具拒写、拒 spawn。只认给定观察环境：未验证的配置目标与 marketplace 保持 unknown。
- 产品候选树 Node 24.22.3、私有 HOME 下 `npm test -- --test-concurrency=2 --test-reporter=spec` exit 0，1,802 过／0 跳；Node 22.23.4 `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/admin-release-inspect.test.mjs` exit 0，38 过／0 跳。日志 `/tmp/cc686f.WND4Fs/{full24,focused22,red,review-red,review-green,permission}.log`。合后同一提交的干净克隆以相同 Node 24 命令 exit 0，1,802 过／0 跳（`/tmp/cc686main.XlhhAl/main24.log`）。
- **未做**：未改 `release use` 或真实安装，未启用 #656 intake。下一道门是独立见证 supervisor 已加载的 argv／构建与实际锁拥有者、配对 A→B→A、旧入口不再能写；`inspect` 结果不授权切换。#593/#581 可复用启动验证链，目前未加拒启收据。#635/#661 的显式修复工具边界照旧：真实库未修，不授权未知形状，恢复前独立重验现存备份。

- **README 续轮（同会话）**：`docs(readme): lead with save and recall` 把 agent 接入、运维和 Orca 集成分别移到 `docs/{agent-setup,operations,integration}.md`；补齐既有文档判据，不改测试。隔离数据根的 README `./bin/ccmem save … --global` → `./bin/ccmem list --json --scope global` 各 exit 0，读回相同 ID 与文本；Node 24.22.3 `node --test tests/integration/readme-command-coverage.test.mjs tests/unit/retrieval-readouts.test.mjs` 14/14。日志 `/tmp/ccmem-readme-check.XJn6Vw/`。
- **#593 候选未合**：`candidate #593 startup refusal receipt — not qualified, do not ship` stash 原样保存代码与判据，勿把它算进 README 产品树。定向 22/22，`last_refusal` 的 CLI 见证在去掉字段时红；候选混合门 `/tmp/ccmem-593-full.log` 1,802 过／5 红：A10 超时见证与四条 README 判据。后四条用文案修复，未改判据。卸下候选的原产品树单跑 A10 也红（`/tmp/ccmem-readme-check.XJn6Vw/a10-on-main.log`）；不把定向重跑当合后全量。后续先独立复审拒启数据来源、坏配置时可读路径、目录/软链/原子写与跨实例陈旧性，再定 spec 与方案。

### 1.上一轮 2026-12-12／13（Orca 会话 `43674fb0`）—— #685 制品发布先验后见

- `fix(release): verify complete snapshots before publication (#685)` 已快进本地 main。新发布用私有 stage、同 ID 的协作者排他 claim 和同文件系统 rename；已占用的 ID 不覆盖，中断遗留的私有名字不出现在 list、也不能激活。`show --verify` 与 `use` 共用实际文件集合、摘要、类型与入口校验。独立复审找到 `scripts/hook.mjs` 漏列：缺源码的 build、缺载荷与清单的 verify/use 三个新回归先红后绿。兼容完整的旧 v1 制品；不证不遵守 claim 的旧二进制并发，不承诺掉电耐久或运行中身份。见 `docs/superpowers/specs/2026-12-11-release-publication-design.md` 后附的复审处置。
- 在上述提交的候选和合后 main 上各跑 Node 24.22.3 `CCMEM_INSTALL_NODE_PATH=<该 node> TMPDIR=/tmp npm test -- --test-concurrency=2`（去掉 inherited 配置及模型命令/密钥，测试 runner 改道 HOME/data root），两次 exit 0、1,657 过／0 红／0 跳；全日志 `/tmp/ccmem-685-current.mbhLfT/{candidate-full,main-full}.log`。未在真实安装执行 `release use`、修表、迁移或显式重启 daemon。
- **#635/#661 显式修复已合**：`feat(admin): preflight legacy schema repair read-only` → `fix(admin): validate both migration ledger endpoints` → `feat(admin): verify and apply known legacy schema repair` → `fix(admin): invalidate a changed repair backup`。只修版本 24 中目录精确识别的两种旧表（任一目标 `mismatch` 在备份前拒绝）；`--apply --confirm <plan-id>` 在单个 `BEGIN IMMEDIATE` 内重验身份/所有权、发布并验证 `global.db.bak.<epoch>`、演练、逐值校验后一次 live commit；真实 SQLITE_BUSY 读者令 commit 失败→显式回滚→重开原状；备份复核失败降级 `unverified`；历史 `failed` 行不改写。独立复审 APPROVE（1 条 MEDIUM 已修并变异见红）。合成库证据在 `/private/tmp/ccmem-repair-task2.HnkbFevn/evidence/`（含 12 项变异与 fix round）；组合候选 Node 24 全套 1,764 过／0 跳、Node 22 定向 186 过（`/tmp/ccmem-43674fb0-integrate.huq8ua/repair-{candidate-full2,final-22}.log`）。spec/plan 随修复提交落库。未对真实库执行修复；维护窗口停客户端与保留 sidecar 是前提。
- **收尾复核**：上面修复产品树合后用同一 Node 24 全套再跑，exit 0，1,764 过／0 跳，`/tmp/ccmem-43674fb0-integrate.huq8ua/main-full-final.log`。保留一个窄缺口：若 verified 通知之后、演练 copy 之前备份已经消失，copy 先失败，最后报文仍可能沿用早先的 `verified` 与旧摘要；事务未提交，按 README 必须在恢复前重新验路径和摘要。不要把报文当当前文件证明。已有的两处显式复核失败仍会正确降级。
- **#686 首片来路**：上轮保留的 `ccmem-686-inspect` 独立克隆分支 `686-release-inspect` 基于 #685；当时仅候选定向 109 过／0 跳（`/tmp/686-focused-43674fb0.log`）。本轮已从原补丁另检出重放、补证并本地合入，原克隆原样保留。候选历史与当前证据见上节。

### 1.上一轮 2026-12-09 第九轮（Orca 会话 `5a6f4859`）—— prompt hook embedding 之后的串行段 −37%（向量列表挪进 embedding 等待、稳定区每行只量一次、行加载带 scope）；测试构造器

- **spec**：`docs/superpowers/specs/2026-12-09-hook-service-concurrency-design.md` §17（含 §17.6 独立 review 处置，5 条全收）；测量脚本 `docs/research/2026-12-09-prompt-tail-profile.mjs`、`docs/research/2026-12-09-prompt-tail-readout.mjs`。
- **量出来的**（110 条真实 prompt，service 路径）：embedding 之后的串行段里，项目 key 的 `git` spawn 约 39 ms（在 embedding 之前，没动，WHS §10 理由仍成立）、稳定区构建约 40 ms、向量查询约 62 ms；回复之后的记账写入 p50 合计约 0.6 ms → **不做延后写**（重开条件：线上 p50 ≥ 20 ms，§17.2）。cosine 循环四种写法逐位相同时都是约 11.5 ms，没有不改结果的提速。
- **已在 main 且已上线**（分支 `perf/644-r9-prompt-tail` 快进合入）：
  - 向量索引拆成 `prepare`（refresh、列表、加载）＋打分；`prepare` 和 stale 计数在 embedding 请求在途时做，结果或错误在原位置重放。带 **epoch**（reset/hold/forget 递增）：预算超时后被遗弃的 handler 与下一请求共享索引时，过期的列表会重新准备（review 抓到的真 bug，复现见 §17.6）。索引为空或要全量重建时不提前做（快速失败的 embedding 不白付重建）。
  - 稳定区：每个缓存行的字节数只量一次（三个项目上 31→15.5、17→6.6、14→5.3 ms），边界内容 oracle（空、孤立代理、Unicode 空白）逐字节相同。
  - `loadRowsByIds` 加 scope 子句：embedding 等待期间被改到别的项目的行不再按旧项目注入（词法候选也一并覆盖）。
  - 指标：新增 `retrieval_list_ms` 与 `service_vector_ahead`（不叫 `retrieval_vector_ahead`：`service_` 前缀才不撞 `hook-service.test.mjs` 的「指标行除计时与路径外相等」判据）；提前做的请求里 `retrieval_cosine_ms` 只含打分、`retrieval_db_ms` 约 0；`ccmem admin diagnose --injections` 分开统计两类，避免 14 天混合窗口里看起来像假提速。
- **数字**：bench（110 条，交替，负载 28→34）串行段 p50 153→97 ms、p90 261→189；`ms_business` p50 315→277。110/110 条 stdout 与 context 文件逐字节相同。10 个具名变异全部见红。`npm test` 1606/1606，exit 0。
- **部署**：合入后 daemon 显示 `code-changed`、`running=none`；先 `.backup` 到 `~/.claude/ccmem/global.db.bak.1796824694660`（node:sqlite quick_check ok，22,772 条记忆；删不删归人），再 `ccmem admin daemon restart`：新 pid、`plist=in_sync`、不再 stale。**线上效果未读**：下一轮用 `node docs/research/2026-12-09-prompt-tail-readout.mjs <metrics.jsonl 副本> <部署时刻 ms>` 读（部署时刻约 1796824700000）。bench 低估了线上收益：线上 prompt 截到 2,000 字、embedding p50 约 372 ms，挪进去的读取应完全被盖住。
- **测试构造器**（分支 `refactor/644-r9-test-builders`，已合）：`daemon-loop`、`admin-cron-command`、`stop-daemon-flow` 的重复 setup 抽到 `tests/helpers/daemon-test-builders.mjs`；用例数与断言逐字不变；测试重复率 14.4→10.8%，三文件 −1,472 行；`npm test` 1606/1606。已知：`CCMEM_ENABLE_REAL_CLAUDE_P` 的值没有任何测试检查（设 bridge 命令才是开关）。
- **待人**：删 `/private/tmp/claude-501/s/246049340631/scratchpad/r9-11-tail`（约 4 GB 库副本与 bench 根，含私人记忆数据）与两份旧备份（`global.db.bak.1796785509473`、`global.db.bak.1796824694660`，确认线上正常后）。
- **#656 slice 2 仍未开工**（人说另起会话）。

### 1.上一轮 2026-12-09 第八轮（Orca 会话 `20e64d09`）—— acceptor 线程与准入（窗口拒绝 43%→0）、launchd 调度钳制、ollama keep_alive、LIKE ESCAPE；BM25 CJK 评测不合入

- **spec 与 plan**：`docs/superpowers/specs/2026-12-09-hook-service-concurrency-design.md` §1–§16（独立 review 已处置）、`docs/superpowers/plans/2026-12-09-hook-service-concurrency.md`；对第七轮诊断的更正在 warm-hook spec §13。数字和测量命令都在 spec 里。
- **诊断推翻**：第七轮说「串行队列挡住 ready」，证据不支持。27 次拒绝里只有 1 次和正在服务的请求重叠；7 天 5,732 次 hook 里互相重叠的只有 2.42%。尾巴来自 daemon 被 launchd 默认调度钳制（PRI 20）：探针里钳制下对照组 p99 50 ms，不钳制 16 ms。
- **已在 main 且已上线**（主检出就是线上）：
  - (g) `perf(embedding): ask ollama to keep the model loaded for 30 minutes …`：config `embedding.ollama_keep_alive`，默认 `"30m"`，有校验。空闲超过 6 min 后 embedding p50 是 1,409 ms，热态约 330 ms；`/api/ps` 核过，bge-m3 现在用后约 30 min 才过期。
  - (d) 提交主题行以 `fix(retrieval):` 开头、含 `match only themselves in the LIKE fallback`：LIKE 回退加 ESCAPE，`_`、`%`、`\` 只匹配自身。110 条真实 prompt 结果不变。
  - (a) `feat(hook): an acceptor thread answers the hook socket; admission instead of a blind wait …`（前置 `feat(hook): record the wait for the service's verdict and the load average …`）：acceptor 线程＋准入队列＋协议 v2——`refused:busy`；按截止时间判；排队后客户端已走就跳过；ready 后没有 go 的计数；代码戳改成 1 s 定时器。A6 探针：旧的单 worker 2,936 个样本里 1,367 个超过 100 ms，acceptor 是 40 个（钳制）／0 个（不钳制）。负载门见 `docs/research/` 下 A6/A7。
  - (p) `perf(daemon): launchd ProcessType Interactive for the daemon; its claude -p children stay under the utility clamp …`：plist 加 `ProcessType Interactive`；daemon 拉起的 `claude -p` 子进程用 `taskpolicy -c utility` 降回 PRI 20。
- **部署**：main 合了两次（`npm test` 1584/1584、1595/1595，exit 0）。daemon 按 #581 自重启后，先用 `.backup` 备份库（`~/.claude/ccmem/global.db.bak.1796785509473`，262 MB，删不删归人），再 `ccmem admin daemon restart` 重生成 plist：daemon PRI 31，plist `in_sync`，`hook.sock` 0600。
- **线上结果**（acceptor 部署后 4 h、154 次 hook；`node docs/research/2026-12-09-hook-refusal-readout.mjs <metrics.jsonl 副本> 1796785520000`）：窗口拒绝 0（之前 26/60＝43%），`refused:busy` 1 次，走服务 153/154；p50 stop 157 ms、session_start 185 ms、prompt 559 ms（卡在 embedding 上）。100 ms 窗口不改。
- **用数字关掉的**（重开条件在 spec）：(c) 常驻词法索引和 (e) 稳定区缓存——词法和稳定区读取已经和 embedding 等待重叠（57 条 prompt 上 `retrieval_ahead_ms` p50 53 ms，每条都短于 embedding），哪个都缩短不了 hook。计算 worker 保持 K=1：7 天内 busy 超过 2% 或重叠超过 5% 再开。
- **(f) BM25 CJK 排序（D9 Q2）**：在 `~/.claude/ccmem-eval/and-vs-or-2026-12-02/` 包上离线评测，付费 judge 132 次 `claude -p`，工具报的 `total_cost_usd` 是 1.239761。判定 exit 3：两臂都没过「不变差」（C-order Δrelevant −0.04，C-full −0.27）。**不合入**，分支 `feat/644-r8-lexical-bm25` 留作记录。D9 Q3 就是上面的 (d)。
- **测试**：`hook-service.test.mjs` 的 flake 查清了——测试等的是 socket 文件，它在 bind 时就出现，早于 listen；已改成等服务接受（`test(hook): wait for the service to accept, not for its socket file …`）。已知：stub 子进程现在跑在 PRI 20，daemon 的两条测试（llm-failover A10、「a killed call records the output」）对负载更敏感了。
- **分支**：`design/644-trigram-fts` 和 main patch 等价，但 `branch -d` 拒删，要人 `git branch -D`。
- **#656 slice 2 仍未开工**（人说另起会话）。

> 第七轮（Orca 会话 `43877970`）的首条 prompt 预热、embed 与读取重叠、连续向量索引、stop/session_start 走服务、LIKE 回退去 `LOWER()` 都已在 main 且上线；数字在 warm-hook spec §11–§13 与 Orca master spec §9.12。第九轮压成本行，原文取本压缩提交的父提交。

### 1.上一轮 2026-12-09（Orca 会话 `39dac7db`）—— warm hook 服务（默认开）、常驻向量索引、稳定区 O(n)

- **为什么**：prompt-submit hook 每周 3,471 次，p50 807 ms，是人最常等的那一下。
- **机制**（spec 同上，§9 是 review 处置，§10 是实测）：
  - daemon 的 worker 线程监听 `<dataRoot>/hook.sock`（0600），`scripts/hook.mjs` 是薄客户端。以下几种情况原样 inline：服务不在；服务拒绝（代码树变了、cwd 不可读、root 不符）；100 ms 内没有 ready。
  - `ready`/`go` 两段握手保证一条 prompt 不会被处理两次。
  - 常驻向量索引与全表扫描逐位相同，资格每次都读库，刷新靠 TEMP 表的 SQL 差集，**无 schema 变更**。「改向量必改 `updated_at`」由 `tests/unit/vector-writes-bump-updated-at.test.mjs` 钉住。
  - 稳定区填充是 O(n)。
- **回退**：两种办法，都没有 schema 变化。
  - `~/.claude/ccmem/config.json` 里设 `"hook_service": {"enabled": false}`。客户端立即生效；daemon 重启后不再起 worker。
  - 或者回退提交：daemon 按 #581 自重启，socket 消失后 hook 自动 inline。
- daemon RSS 约 135→277 MB（常驻向量约 80 MB 加 worker）。该轮列的「首条 prompt 现场建索引」已在第七轮 A1 修掉。

### 1.上一轮 2026-12-05（Orca 会话 `8f752ce6`）—— #656 slice 1：daemon 原子接管与 epoch 围栏

- **已合本地 main**：`test(daemon): pin exclusive ownership and epoch-fenced consumption (#656)`、`feat(daemon): atomic lock takeover with a per-acquisition epoch (#656)`。`acquireDaemonLock` 读锁行＋接管在同一 `BEGIN IMMEDIATE`，接管 UPDATE 条件于刚读的行并核 affected-rows；每次获取铸新 epoch（`config_kv.daemon_owner_epoch`，无迁移）；心跳/释放按 epoch 条件；新增 `scripts/daemon/owned-write.mjs` 的 `consumeOwnedWrite` 在同一写事务内验 data root（realpath）与 epoch。**hook 写路径、memory_feedback、session_context 零改动**；`consumeOwnedWrite` 尚无生产调用方。全量 `TMPDIR=/tmp env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u CCMEM_CLAUDE_P_COMMAND npm test` **1,531／1,531**，合入后 main 同计数（`/tmp/orca-644-verify.mpf5fW/ccmem-{656-full,main-full}.log`）；7 条 clone 变异各打红点名判据（`/tmp/656-slice1-logs/`）。
- **2026-12-08（Orca 会话 `67427850`）**：本仓未改动，slice 2 仍未开始。**发现一处测试泄漏**：一次 ccmem 测试跑留下的 `/tmp/ccmem-test.*/tmp/ccmem-admin-daemon-*/daemon-wrapper.sh` 及其拉起的 daemon（数据根在该临时目录，不碰真数据）活了 5 天——admin-daemon 类测试的收尾没杀掉 wrapper；进程清理已交人（Orca handoff §3.最新）。Orca 侧已加「测试文件留下活进程即失败」的守卫（Orca `tests/setup/leakedProcesses.ts`），本仓可照抄。
- **slice 2 未做**：`recordWriteHistory` 的 spool intake、同事务收据、去重／同字节重放、per-session 顺序、跨轮反馈可见性、Stop 不可变转录窗口。~~已知风险：`admin daemon stop` 的 ESRCH 路径…~~ **已修**（2026-12-08 Orca 会话 `35a11b41` 复核）：`fix(daemon): fence lock writes and unmanaged stop by acquisition (#656)` 让未托管 stop 只按同一次读取的凭据（PID、主机、获取时间、epoch）删锁行与 epoch key，后继持有时回 refused；锁写与 launchd/detached 入口都走获取凭据（`scripts/daemon/lock.mjs`、`main.mjs`），判据 `tests/integration/admin-daemon-unmanaged-stop-observed.test.mjs`。slice 2 的围栏仍须在消费事务里同时核锁行存在、凭据一致与心跳新鲜。设计见 Orca `docs/superpowers/specs/2026-12-04-ccmem-durable-intake-design.md`。
- 未重启真实 daemon、未写真实库、未跑真模型。
- 2026-12-08 三、四轮（Orca 会话 `35a11b41`、`de02cde1`）：本仓零改动（slice 2 的激活门一轮做不完、不能半上线）。

### 1.上一轮 2026-12-04（Orca 会话 `c151418a`）—— GAP 3 设计边界与 #593 文档

- `docs: describe read-only hooks while an additive upgrade is pending (#593)` 已合入：说明加法且旧 schema 可读时，开局与 prompt hook 只读注入、整会话不保存；非加法或缺读列时不注入，诊断只读仍可用。隔离工作树 `TMPDIR=/tmp env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u CCMEM_CLAUDE_P_COMMAND sh scripts/run-tests.sh tests/integration/read-on-pending-hooks.test.mjs tests/integration/read-on-pending-cli.test.mjs` 在 `bf89e45` 产品树（仅 README/文档改动）exit 0、14/14、无跳过。日志 `/private/tmp/ccmem-593-readme.Xxdqym/test.log`。
- **GAP 3 只有设计**：`docs/superpowers/specs/2026-12-03-gap3-weekly-synthesis-resume-design.md` 末尾已整理独立评审的五项前提。先证明 daemon 锁原子接管、排队调用 fencing 和同进程忙库结算；再定父响应/应用游标、缺失或回滚的未知状态、embedding 签名。不是合成重试实现，未定迁移，不直接把错误抛回 daemon 重付成功调用。GAP 1 等 §5.0，GAP 2 合成离线边界不变。外部两文旧版留 `/private/tmp/orca-paired-audit.JUWPdR/CCMEM-{GAP,IMPL}.before.md`；本轮没读真实语料、写真实库、跑真模型或重启 daemon。

### 1.上一轮 2026-12-03 晚（Orca 会话 `74135111`）—— #635 记账失败隔离、plist 只在 install 捕获环境、GAP 评测与落地边界

- **#635 已合入**（主题行 `fix(cli): run migration and retrieval diagnosis separately (#635)` 及同批前序提交）：`summarize_pending` 判定写入失败只记错误类与 SQLite 码，不把已保存的记忆当成任务失败。`ccmem admin diagnose --migrations` 以真正只读连接比较当前库 `memory_feedback` 与随版本迁移所建表；待迁移不比对，`--retrieval`／`--feedback`／`--cost` 分开运行。不是全库检查，不自动修表，无 schema 迁移。测试者有自建形状的库先备份、找维护者修；真实库未修改。
- **plist #627/#633/#642 已合入**（锚点 `fix(daemon): keep excluded directories off PATH and verify plist recovery`；spec `2026-08-02-finding10-plist-drift-design.md` 只追加更正与评审决议）：只有 `admin daemon install` 取并规范化当前环境。status/restart 以现装 plist 为准；换 nvm Node、PATH、凭据或端点用 install，没动过的手改值不会被 restart 恢复。留存的绝对命令不把被过滤的目录塞回 PATH；探针按发布的实际 PATH 解析。G4 不因单纯 PATH 变化放过已证实的退化；原子替换失败只在旧 plist 字节、文件身份、数据根仍匹配时恢复旧 job。无 sidecar。所有现场用 fake launchd／临时 HOME，未 install/restart 实际 daemon。
- **门**：`TMPDIR=/tmp env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u CCMEM_CLAUDE_P_COMMAND npm test`，#635 合入树 1497/1497，plist 合入树（上行主题）1512/1512，均 exit 0、0 跳过。日志 `/tmp/ccmem-635-main.4ssFMI/npm-test.log`、`/tmp/ccmem-plist-main.wmP0pN/npm-test.log`。有据变异全在本地 clone，真实用户数据未写。
- **GAP 1** 按 §5.0 的周审计和独立样本门，不提前切 apply；**GAP 2** 分词 AND 离线工具已合入（主题 `fix(eval): parse the GAP 2 selector in position and pin provider identity`；`scripts/analysis/eval-corpus.mjs replay --name <合成包> --experiment gap2-segmented-and`，先读 spec 的隔离约束）。合入同树 `TMPDIR=/tmp env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u CCMEM_CLAUDE_P_COMMAND npm test` exit 0、1521/1521，0 跳过（`/tmp/ccmem-gap2-integration.mWDv99/npm-test.log`）。只验证合成样本、未读真实语料做融合质量比较、未改默认值；**GAP 3** 原重试／修表混合分支 `fix/635-judgment-write-synthesis-retry` 不合入。逐簇、二次调用、应用游标需要可恢复断点；按 lease 隔离，恢复重核适用作用域，不重付已经成功的调用。两份外部 `CCMEM-GAP.md`／`CCMEM-IMPL.md` 本轮已更正（备份 `.bak-20261203c`）。

### 1.上一轮 2026-12-03 上午（Orca 会话 `c9926f89`）—— pi 的 prompt hook 补上（#579）、诊断与报表一批（#625 #525 #583 #570 #576 #507 #585 #496）、迁移待执行时 hook 只读照常注入（#593 spec→评审→实现）、CLI 只读视图真只读

- **人的授权（原话要点）**：开头 `allow-push`（全部完成后四仓可推）；「尽量将这些要做的 task 都完整做完」「批准改写所有必要的判据」「允许必要的付费真跑」「有 spec 先派独立 subagent review，再写 plan 并实现」「卡住先按你的建议执行，最后报审」。台账冲突项人裁「按建议走」：#593 从根上改（hook／CLI 在旧 schema 上只读服务）、#507 判据 3 与 #585 判据 5 做。
- **已合入 main（主题行）**：
  - `fix(pi): a run started by another extension's message runs the prompt hook; diagnose names agents with no prompt coverage (#579)`：**根因**——本机的 pi/omp 会话都是 cafe barista，每一轮都由 cafe 消息（`messageType: 'custom'`）启动，扩展只认 `'user'`，于是 14 天 pi 37／omp 8 次 session_start、prompt hook 0 次（metrics 实测）。pi 已修（真实 pi 1.7.0 的 fake provider 验证，不调模型；pi 从仓库 import 扩展，下次启动即生效）。**omp 未修**：omp 对其它扩展启动的轮次根本不发 `before_agent_start`（读 @oh-my-pi 18.17 源码；本机 19.4.1 是编译产物），要换钩子事件且没有真 omp 可测。`admin diagnose` 现对「有会话、零 prompt hook」的 agent 报 WARN（`--json` 的 `hook_calls_by_agent`）。
  - `fix(install): hooks record an unversioned node when one can run them; diagnose fails on a recorded node that is gone (#625)`：install 依次取 `CCMEM_INSTALL_NODE_PATH`、daemon 的候选 node（探 node:sqlite＋FTS5）、当前 node；diagnose 对已不存在的记录 node 报 FAIL 并给 `ccmem uninstall <agent> && ccmem install <agent>`。**生产**：控制器已重装 pi（备份旧扩展文件在会话 scratchpad），现用 `/usr/local/bin/node`。
  - `fix(cli): an unexpected error is one ccmem line and a diagnose hint…(#525)`（`CCMEM_DEBUG=1` 打栈，新开关）；`docs(retrieval): README gives shadow OR its real default…(#583)`；`fix(recall-report): the headline counts extraction-judged use and says when the data is too thin; --by-agent adds judged and used (#570 #576)`（<30 条已判记忆或 <5 个会话时只说数据太少）；`feat(admin): db-stats reports rows and bytes per table, file and WAL size, top audit actions, read-only (#507)`（实测库 197 MB、WAL 23.4 MB、memories 99.7 MB）；`feat(diagnose): --injections says how many stable rows fit the 4 KiB section, per project scope (#585)`（实测约 5,000 条可注入里放得下 9–11 条）；`fix(cron): an item summarize_pending fails to insert for an unexpected reason is audited by error class…(#496)`。
  - #593（spec `docs/superpowers/specs/2026-12-03-read-on-pending-migration-design.md`，独立评审 1 个阻断＋7 条全处理，plan 同名）：`feat(db): classify pending migrations as additive, and open a read-only view for hooks`、`feat(hook): sessions keep their memories while an additive migration is pending, and say nothing is saved` 等。**要点**：待执行迁移全部是「加表／加列／建索引」（引号感知词法器＋白名单，代码判，失败即非加法）时，SessionStart／UserPromptSubmit 用 SQLite 只读连接照常注入、跳过所有写、SessionStart 告诉人「只读、本会话不保存」并给 `ccmem admin daemon stop && ccmem admin migrate`；非加法迁移照旧「记忆已关」。已发布迁移里 016–020、022、023 是加法，015、021、024 不是——**生产今天不变**。Stop、save、daemon 拒启、`admin migrate` 不变；不做 daemon 自动迁移（评估后否决）。代价：空闲时每个 hook 多约 6–11 ms（中位数，负载 ~200，在噪声内，未分辨）。
  - `fix(cli): admin diagnose --embedding-circuit open|close is refused on a store a migration behind`、`fix(cli): the read-only view on a store a migration behind is a read-only connection, and stats/diagnose skip tier-1.5 there`：原来 CLI 的「只读视图」拿的是读写连接，`stats` 等会经 `maybeRunTier15` 写 `task_runs`，读写连接关闭时还会把 WAL checkpoint 进 `global.db`。现在是 SQLite 只读连接，33 条只读命令行在加法／非加法 × DELETE／WAL 四种冻结库上逐字节不变。
  - 已发布 spec 的更正（不改原文，另起一节）：`2026-12-01-pi-omp-coverage-design.md`、`2026-12-03-read-on-pending-migration-design.md` 各一节 Correction。
  - 同会话后半：`fix(omp): a run started by another extension's message runs the prompt hook from the context event (#579)`——omp 对其它扩展发起的轮次不发 `before_agent_start`（从已装 19.4.1 二进制里取出的 JS 核实：只对 user-attributed 且显示的消息发），改为 `agent_start` 标记、`context` 事件在每个 run 第一次模型调用前跑 prompt-submit（omp 会等这个 handler），之后各次调用把注入放回；真 omp＋本地假模型端点实测 2 单 0 → 3 次；run 中途转入的消息不注入、omp 重启后旧单失去注入（内存态）。`fix(cli): a reader that closes the pipe ends ccmem quietly, not with an EPIPE stack`（只覆盖 `scripts/cli.mjs`，hook 与 daemon 未处理）；`fix(db): migrations 017 and 018 create their tables and index IF NOT EXISTS (tester #454)`（单个迁移本在一个事务里，失败形状是「版本 16 但已有 017/018 的表」的库；直接改已发布迁移，循 `ca68827` 先例；加法分类不变）。真跑 omp 的探针脚本没能提交（auto 模式无法评估那次写入），存在 Orca 仓 `.superpowers/sdd/2026-12-03-omp-realrun/`（gitignored）。
- **门（`TMPDIR=/tmp npm test`，各分支最终树，负载 120–200）**：诊断批 1451/1451；#593 1479/1479；只读 CLI 1485/1485；EPIPE/#454 1490/1490；omp 1492/1492。变异全在 `git clone --local` 副本：诊断批 27、#593 23、只读 CLI 3，全部见红（诊断批一条首跑存活，改判据后见红）。
- **生产**：daemon 由 #581 自动重启到新代码（`daemon status --json` 的 `code_stale: false`，现测）。

### 1.上一轮 2026-12-03（Orca 会话 `9dc99821`）—— 审计不再卡住 daemon、「近期被注入的先审＋每条记忆一个水位」、#625 残余、诊断小修批、#570 抽取顺带判「用上了没」；node 24 重装

- **人的授权（原话要点）**：开头 `allow-push`（全部完成后四仓可推）；「批准改写所有必要的判据」「允许必要的付费真跑」「有 spec 先派独立 subagent review」「卡住先按你的建议执行，最后报审」；审计「按你的建议走」（不提阈值、热的先审＋增量、先修卡顿；每周上限按建议）；node 24 重装「同意」。
- **已合入 main（主题行）**：
  - `fix(daemon): the contradiction audit's candidate scan no longer starves the daemon`：向量每作用域只转换一次、范数只算一次；「人已裁过的对」与「近期已告警的对」每次运行一次读入；扫描每 2 万次比较让出一次事件循环。产出与旧扫描逐对相同（测试对比旧实现）。**只读实测生产 global**（4,930 条向量、0.7 下 239,412 对）：14.7 s（原 48–61 min），定时器最长间隔 53 ms。起因：W48 的同步配对阶段把 daemon 卡住约 1 h，180 s 超时晚 53–61 min 才触发，同夜 summarize_pending 拖到 17–24 min（`isPairSettledByPerson` 缺索引的怀疑对 W48 不成立——那段代码 12-02 才加；现行代码一整轮多约 68 s）。
  - `feat(daemon): the contradiction audit sends recently injected memories' pairs first and never re-pays a sent pair`（spec `docs/superpowers/specs/2026-12-02-contradiction-audit-order-design.md` 含 Revision 1＋R1.6，plan 同名；独立评审 3 个阻断全采纳）：14 天内注入过的记忆先审；位置游标换成「每作用域每条记忆一个高水位」，存在 `config_kv` 原有进度行，**无迁移**；审过的对永不重审，新记忆的对只审一次，promote／alias／resurrect 进新作用域的旧 id 会与新伙伴重比；失败批下次先重试一次、再失败丢弃计数（`retry_dropped`）；阈值一变标记作废重来。阈值 0.7、上限 700 未改。水位按 **id** 不按 `updated_at`（30 天内 17,464 条活跃行的 `updated_at` 全被 revalidation 改过）；缺口：`vec-backfill` 重 embed 的行不重比——要全量重审就删 `contradiction_audit_progress` 那一行。**预算（估计）**：稳态约 1,130 次调用/周（新增 400–1,600 条/周 ⇒ 约 420–1,690）；**上限 700 时新增超过约 660 条/周就跟不上**，冷对积压增长、热对先审。控制器建议：先保持 700（约 64 美元/周，handoff 既有数），GAP 1 切 apply 后按告警质量再定。
  - `fix(daemon): install follows the shell's nvm version when the daemon node is not an nvm one (#625)`：本机 daemon 用 `/usr/local/bin/node`（非 nvm），#625 原逻辑整段不生效——12-02 深夜人把 nvm default 换到 v24.22.3 后，install 仍把 `CCMEM_CLAUDE_P_COMMAND` 留在 v22 并把 v22 bin 插回 PATH 最前（现场）。现在以安装 shell PATH 上第一个 nvm 版本目录为准。
  - `fix(cli): diagnostics batch -- unknown daemon verb, status --json, recall-report --by-agent, extraction timeouts, import skips (#525 #581 #576 #496 #567)`。
  - `feat(daemon): extraction judges which injected memories were used, recall-report counts it (#570)`（spec `docs/superpowers/specs/2026-12-02-extraction-judged-usage-design.md` 含 Revision 1，plan `docs/superpowers/plans/2026-12-03-extraction-judged-usage.md`）：summarize_pending 把会话里上次判断之后注入过的记忆（去重、仍存在、≤50 条、每条前 200 字）列进 prompt，模型返回 `used_memory_ids`；**不加调用、无迁移**；没有候选时 prompt 与 schema 逐字节不变。每会话合并成 `memory_feedback` 两行 `judged_by_extraction`／`used_by_extraction`（`outcome_locked=1`、`evidence='extraction'`），缺失/null/裸数组＝没判过；`recall-report` 多 `used_count` 与 `extraction` 汇总，feedback 总数排除这两类。「used」＝**在抽取模型看到的那几轮里用上**，不是整个会话（覆盖整会话要多一次判定调用，spec 已排除）。prompt 增量（测试实测）：1 条 +510 字符，50 条 +10,751 字符；中文字节更多（未测）。OMP/pi 摘录里是否带注入块未核实。
- **门（各分支最终树，`TMPDIR=/tmp npm test`）**：审计＋小修批 1423/1423（负载 11–33）；#570 1432/1432（负载 30）。变异全在 `git clone --local` 副本：审计批 22 条 21 红（存活的那条只在「告警去重窗口过期后的对」上有差别，已如实记）；#570 25 条全红（其中 M7 首跑假绿——原测试拿 prompt 跟构造函数自己的输出比——已改判据后见红）。
- **生产**：两次合入后 daemon 都由 #581 自动重启到新代码（无迁移）。node 24 重装：等 `running=none`、备份到 `~/.claude/ccmem-backup-1796226062160`（库用 sqlite `.backup`，quick_check ok；含 plist），`CCMEM_CLAUDE_P_COMMAND=<v24 claude> ccmem admin daemon install` 两次：第一次重写，第二次 `nothing changed`；plist 现只含 v24 目录。⚠️ `daemon status` 的 `plist=differs: PATH` 取决于**调用者 shell 的 PATH**（§5.2），在非 nvm shell 里看到它不是漂移。

### 1.B 2026-11-25 → 12-02 各轮仍成立的结论（2026-12-02 会话 `69b03fab` 压缩：Orca 会话 `5d3d0c09` `dee8a34f` tester-ledger-batch-70 `51784279` `862140e4` `ed65fdb8` `1cdb9811` `f24a1838` `a166a5aa` `94b2f66d` `eea3b4cf` 的小节；过程原文取本压缩提交的父提交）

- **会话 `b1bc857e`、`3fed6364`（2026-12-02 上午／晚）**（2026-12-09 第八轮会话 `20e64d09` 压入：都已合入、已上线，之后各轮在其上继续；删的是授权原话、门计数、变异清单和生产 pid，原文取本压缩提交的父提交）：
  - **失败切后端**（spec `docs/superpowers/specs/2026-12-02-unhealthy-backend-failover-design.md` 含 Revision 1/2）：spawn 失败标 `backendUnavailable`，重试不计 attempts，退避 1 min 起翻倍、封顶 1 h；首选后端非额度连续失败 ≥3 且最近一次 <30 min 即「down」，转给 `backend_order` 里下一个可用后端，每 30 min 探测一次；带 retry-after 的短 429 不计；`daemon status`／`admin llm status` 有 `llm failover` 行；`llm.failover_on_unhealthy: false` 关。这推翻了下面 #445 的「只报不切」。
  - **#581 代码变更自重启**：代码戳连续 2 min 不变才重启；新代码有待执行迁移时只报不重启；`daemon.self_restart_on_code_change: false` 关。
  - **小修**：#615 任意位置的 help flag 只打印用法；#583 shadow OR 测量默认关（hook 每 prompt 多 p50 132 ms）；#496 `cron list --issues` 列 24 h 内失败任务；#577/#525 diagnose 按 agent 报 24 h 注入数、`--json`；#576 每条 hook metrics 带 `session_id`。
  - **GAP 4 离线评测（结论：`retrieval.fts.mode` 保持 `and`）**：spec `2026-12-02-eval-corpus-pooled-model-labels-design.md`；真实 case 平均 gain 0.1、95% CI [-0.13, 0.33]，丢失比例 0.33，合成离题 case 上 OR 平均多 1.9 行噪声。数据在 `~/.claude/ccmem-eval/and-vs-or-2026-12-02/`（0700/0600，含原始提问，是用户数据；第八轮 BM25 评测也用它）。
  - **GAP 1 事实替代**（spec `2026-12-02-fact-supersession-design.md`，无迁移）：唯一写入方 `supersede.mjs`；`save --replaces` 预检、`revert m<id>` 可撤销；默认 `contradiction.auto_resolve.mode: "shadow"`，每次上限 100；`scripts/analysis/supersession-verdict.mjs` 判能否切 apply。
  - **矛盾审计与 recall**：单批失败跳过并计数，resolver 每次都跑，游标跨周续跑，每周上限 `contradiction.audit.max_llm_calls_per_week`＝700；`admin recall-report` 只读，默认 14 天；#625 install 幂等、跨 nvm 升级。
  - **审计规模更正**（只读副本实测）：整轮真实对数 739,608，约 24,654 次调用，按 700/周约 35 周一轮；命中率在余弦 0.70–0.90 基本持平 ⇒ 提阈值会按比例丢矛盾。人裁不提阈值，改「热的先审＋水位增量」（已在会话 `9dc99821` 实现，见上面那一节）。
  - **付费教训**：子 agent 照 §0.3 的旧单文件配方误调 `claude -p` 15 次 ⇒ §0.3 已改。

- **会话 `69b03fab`（2026-12-02）**（2026-12-03 会话 `c9926f89` 压入，原文取本次提交的父提交）：迁移 024（pi 归因，加列-拷贝-删列-改名，先删 FTS 触发器再按 `db.mjs` 重建）已在生产执行（9.8 s，回滚点备份 `global.db.bak.1796141089516`），之后 tasks 3,346,998 行失败任务与 3,345,550 行 `vec_backfill_error` 审计已清、VACUUM 1.67 GB→190 MB；#507 每日维护裁 tasks（失败 30 d／成功 90 d）与运维噪声审计（`retention.*`，不自动 VACUUM）；#567 去重候选＝最近 N ∪ FTS OR ∪ 余弦近邻，`save --replaces`；trust 改为 `base(source, tags)` 派生、反馈只记录（spec `2026-12-02-trust-and-expiry-design.md`）；time-bound 无日期按 `created_at + expiry.time_bound_default_days(30)` 到期、可撤回。登记未做：`tasks` 的 `skipped` 行不裁；`audit_log` 无 `ts/action` 索引；`retrieval-eval.mjs:167` 插入不带 `lastTouchedAt`。

- **#507 历史日报不回算**（2026-12-12，ccmem small-batch 席，源码基点 `2dfb447`）：`6f2e2e0` 修的是新生成日报的口径；`writeMetricsDailyRollup` 只写昨天的 UTC 日，行里存四项汇总和值的写入时间，`metrics_rollup_written` 只记 `day_key`，都不记任务类型明细或计算口径。`pruneTasks` 可能在日报过期前就删掉生成该行的失败任务（默认 30 天与 90 天）；剩余任务与汇总不一致也不能证明原汇总有误。隔离反例：取 `6f2e2e0^` 的 writer，分别只喂一条失败的 `vec_backfill` / `summarize_pending`，用现行 `pruneTasks` 裁掉源行；整条日报、审计行、空任务表均一致，但用 `2dfb447` 的 writer 在完全任务输入上重算，前者应排除、后者应保留。验证：`TMPDIR=/tmp sh scripts/run-tests.sh tests/integration/rollup-507-probe.test.mjs`（独立克隆里的临时合成判据）。因此不按日期、异常值或残存任务猜测，也不改诊断数值：`getMetricsDiagnostics` 仍直接汇总窗口内的日报，旧行在窗口内就可能影响 LLM 指标；没有完整源任务证据的旧日报保留到自然过期。

- **schema 现在是 24**（生产已迁移）：021 task 历史 `reclaimed_ms`；022 合成版本化历史（`version/root_id/parent_id/superseded_by`，`ccmem revert <id>` 只还原最近一次合并，压缩前已原地覆盖的 66 次原文已丢）；023 显式到期与归因；024 pi。升级只走 `admin daemon stop` → `admin migrate` → `admin daemon start`；**不要在 Orca `test:full` 跑到一半时做生产迁移**（Rule 17 守卫会假红 19 个套件）。
- **daemon 重启的稳妥写法**：用 PlistBuddy 读 plist 的 `PATH`／`CCMEM_DATA_ROOT`／`CCMEM_CLAUDE_P_COMMAND`／`CCMEM_CONFIG_PATH` 作环境再 `admin daemon restart`；刚重启几秒内 status 可能报 `code-changed`，半分钟后复查。代码戳覆盖 daemon 加载的全部文件（#581）。#613：失败 lease 冷却 1 h 同周期只重领一次，lease 按 `started_at` 30 天裁。
- **agent 覆盖**：claude-code／codex／omp／pi 四个都有 hook；未知 `--agent` 行为按 claude-code、归因 NULL（不写 `unknown:<v>`）；`admin diagnose` 按 agent 报「磁盘会话数 vs ccmem 见到的会话数」。omp 默认配置行为不变，开 `injection.inline_bounded` 才收返回的注入。#453 `inline_bounded` 默认关，等付费 A/B。
- **summarize／抽取**：无 transcript 不入队，坏输入记 `skipped`（#496，`skipped_24h`）；status 有「newest extracted memory」行；#445 超时单列、非额度失败连续 3 次报 unhealthy；#475 wake 打断空闲休眠（`daemon.wake` 首次 +30 s，`daemon.wake.now` 立即）。
- **检索**：FTS 默认 AND；`retrieval.fts.mode=or` 与 `retrieval.gate.lexical_rescue` 开关在（#583，校准见 `2026-11-25-fts-or-relevance-gate-design.md`，无设置达标 ⇒ 未翻默认）；#584 不是缺陷（余弦对全作用域算）；#566 反馈按实际渲染的 id 记；#524 重复 FTS 触发器由 `admin migrate` 修。
- **诊断**：#559 codex 子会话与续写单列；#532 G4 探针 `G4_INDETERMINATE`、plist 改写受阻返回 3；#452 codex 请求关闭 hook 单列；#525 README 有排障表；#593 待迁移时只读诊断可用。
- **登记未修**：`ccmem admin daemon status | head -1` 的 EPIPE 未处理崩溃；#454 017/018 的 `CREATE` 不幂等。

### 1.A 2026-11-07 → 11-25 凌晨各轮仍成立的结论（2026-11-25 会话 `5d3d0c09` 压缩；过程原文见 §7，取本节压缩提交的父提交）

- **迁移**：已有库**只由 `ccmem admin migrate` 升级**，顺序 `admin daemon stop` → `admin migrate` → `admin daemon start`；待迁移时 hook 返回空上下文，CLI 与 daemon exit 1。起因：`openDb()` 曾在 hook 里对 1.73 GB 库做 `VACUUM INTO`（12 s，超 hook 时限），留下 226 个 `.partial`（131 GB，已删）。#454：行首 `ADD COLUMN` 列已存在即跳过、020 索引 `IF NOT EXISTS`；017/018 的 `CREATE` 遇异链对象仍不幂等（登记）。
- **daemon 健康可见性**：`admin daemon status` 有提取健康行（只扫最新 20 万行，0.36 s）；#445 非额度失败连续 3 次 ⇒ `llm unhealthy`（超时不计、成功清零、只报不切）；#448 codex 失败摘录读 stdout 的 `turn.failed.error.message`；#444 成功写 `'success'` 并移出 dispatch 的 try/catch（测试者机器那 38 行的修复 SQL 已交人）。
- **daemon 生命周期**：#460 `stop`／`restart` 在锁行是别的主机、别的进程或 plist 的数据根不同时拒绝，不发信号；#396 install／restart 先 `stat` 程序路径，plist 带 `ThrottleInterval 60`，`crash-guard` 1 h 内第 11 次启动拒绝；日志轮转 `admin daemon rotate-log`（不自动轮转，日志是人的数据）；vec_backfill 429 指数退避（30 s 起、封顶 1 h）。重启时 shell 里的 `ANTHROPIC_*` 会被复制进 plist —— 必须先 unset（本会话起改为用 plist 自己的值，见上）。
- **summarize**：Stop 只读 transcript 末尾 ≤2 MiB 一次（#395），任务带字节范围，daemon 只读该范围；`last_message_seq` 是全文计数；取代按 task 行 id；`admin cron run summarize_pending --session <id>` 可人工跑（#447）；记忆带 `session_id`／`transcript_path` 溯源（#446 P0，迁移 020，存量行 NULL，audit 回填归人）。
- **检索/注入**：#414 FTS 查询逐 token 引号字面量；#415 探针在 temp schema、daily `optimize`；#453 按 embedding 签名的 cosine 下限（bge-m3 0.60，真库副本校准）；FTS 默认 AND，自然语言 prompt 几乎从不命中词面（OR 开关与校准见 §1.B、设计稿 `2026-11-25-fts-or-relevance-gate-design.md`）；渲染不再给模型 score 后缀；magpie 度量：注入中位 ~1.2k tok、从不打断缓存前缀（§6.5）。
- **embedding**：本机已切原生 ollama（`bge-m3`，1024 维，签名 `ollama:bge-m3:1024`），openai 键保留以便回滚；`list/show --json` 给 Orca 面板。
- **Codex**：`trustedHookKeys` 认表头逐段与扁平点号键；`admin diagnose` 报 Runtime／Codex 行与近 24 h 未到 hook 的 codex 会话（Orca 派发的 hook 关闭会话计入，已知噪声）；codex 默认不传 `-m`（#459）。
- **测试**：`run-tests.sh` 解释器候选＋具名报错（#451）、整轮 loop 超时 5000 ms（#461 `raceLoop`）；测试子进程用 `process.execPath`。
- **Orca 接口**：`orca-outcome upsert|list`（迁移 018）、`orca-correction`、`export --json`。

### 1.00000 2026-10-27（Orca 会话 `7753e97d`）—— 代码状态**先读这一节**（2026-11-07 的环境轮已压进 §1.A）

- **`forget` 改为归档**（人裁原话「forget 同意改成归档」；主题行 `fix(forget): archive the memory instead of deleting it, and audit it`，已在本地 main、**未推**）：不再 `DELETE`，改设 `decay_status='archived'`＋`updated_at`，写 `writeAudit(db,'forget',id,{user_action,scope,type,previous_decay_status})`，重建注入缓存；CLI 打印 `forgot memory #mN (…; archived, see ccmem audit show K)`。检索、注入缓存、export 只读 `active`/`probation` ⇒ 归档行不再出现。**不再写 trash 文件**（归档行就是备份；实现席判断，可逆）。⚠️ 实测：**代码里没有任何地方硬删归档行**（原以为维护会删），所以归档行永久保留；**没有 un-archive 的 CLI**，恢复＝按审计行的 `previous_decay_status` 手工 SQL。规格更正追加在 `docs/ccmem-v0.1-spec.md` 附录 F（§5.4 原文不动）。
- **id 严格解析**（主题行 `fix(cli): parse memory ids strictly and refuse malformed ones with exit 64`）：共用 `scripts/lib/memory-id.mjs` 的 `parseMemoryId`（只收 `123`／`m123`），替换 forget／pin／show／promote 四处 `parseInt`；CLI 在开库前拒坏 id、exit 64（原来 `forget 1abc` 会忘掉 #1）。
- 判据：`tests/integration/forget-pin-command.test.mjs` 两条改写（带 Ruling 行，人一揽子授权「这次批准改写所有必要的判据」）＋新增 5 条；变异 M1–M6 均红；全量 `npm test` **968/968**。只动 CLI 入口与 CLI-only 模块 ⇒ 钩子、daemon 都不需要重启。

### 1.0000 2026-10-26（Orca 会话 `ffec7b28` 收尾）—— 已被 1.00000 接手

- **已修：`forget`／`pin` 两个 verb 从未接线**（主题行 `fix(cli): wire the forget and pin verbs`，已在 main 并已推）：`scripts/lib/cmd/{forget,pin}.mjs` 与 `commands/{forget,pin}.md` 本来就有，但 `scripts/cli.mjs` 没 import、没进 verb 白名单、没 dispatch ⇒ 两条命令都只打帮助并以 64 退出。现在接线并补帮助行；两个模块接受其余 CLI 打印的 `m<id>`；记忆不存在时返回 not-found（CLI 报 `ccmem: memory not found`、exit 2），不再对缺行 `row.content` 崩（原实现会）。
- 判据：新增 `tests/integration/forget-pin-command.test.mjs` 7 条（模块层与 CLI 层、trash 副本、缺 id）；全量 `scripts/run-tests.sh` 963/963。**没改既有判据。**
- **生效面**：只动 CLI 入口与两个 CLI-only 模块（`grep` 现测只有 `scripts/cli.mjs` 引它们）⇒ 钩子与 daemon 都**不需要**重启；`~/.claude/plugins/ccmem` 仍是本工作树的软链。
- README 以英文重写并已推（主题行 `docs(readme): cover the config file, semantic search and maintenance`），只动文档；三仓 main 均已推（`ls-remote` 现测）。下面 §1.000 及更早的结论仍成立。

### 1.000 2026-10-21（Orca 会话 `9ec98639`）—— 先读 §1.0000 之后再看这节

- **已在 main（`--ff-only`，未推——以 `ls-remote` 现测）**，按主题行 `git log --grep` 取：
  - `fix(daemon): a locked database no longer kills the daemon`：新 `isDatabaseBusy`（`scripts/lib/db.mjs`，只看 `error.errcode` 5／261／517）；`runTask` 开头那条 `UPDATE … status='running'` 撞锁 ⇒ 任务留 `queued`、attempt 不变、下一轮再来；tick 的 `scheduleCronTasks` 与到期任务 `SELECT` 同样护住，忙的一轮后停 1 s。其它错误行为不变。
  - `fix(cli): restart/start check what launchd actually manages`：launchctl 启动后跑 `launchctl print gui/<uid>/com.ccmem.daemon`；没有 job 或 job 的 pid ≠ 锁持有者 ⇒ `start` 报 `started_unmanaged`（exit 1）、`restart` 以 phase=start 失败，都指向 `ccmem admin daemon install`；bootout 失败且无 job 时如实说没有 job。⚠️ `launchctl print` 的 pid 解析只对 fake 跑过。
  - `fix(daemon): …SIGTERM handler before the lock`（**超出人裁，待人审**）：原来先拿锁、后装 SIGTERM 处理，`stop` 落在间隙里 daemon 带着锁行死、`stop` 等满预算报 `stop_timeout`。探针：main 上 25/40 留锁行，修后 0/40；它让生命周期测试时红时绿。
  - **Orca 纠正导入**（spec `docs/superpowers/specs/2026-10-21-orca-correction-import-design.md`）：新 CLI `ccmem orca-correction upsert|withdraw`（cwd＝目标仓、stdin 一个 JSON v1、stdout 一个 JSON；退出码 0 完成／64 输入被拒不要重试／1 其它稍后重试）；幂等键＝项目＋tag `orca:correction:<id>`（一个 `BEGIN IMMEDIATE` 事务内判定），同内容 ⇒ `unchanged`，内容变 ⇒ 旧行归档（audit `orca_correction_superseded`）再插新行，撤回 ⇒ 归档（`orca_correction_withdrawn`），**从不删**。行：`source='external'`、`type='rule'`、trust 0.8、tags `orca-correction`／`orca:correction:<id>`／`retrieval_only`。**无 schema 迁移；export v0.7 不变**（Orca 读取端不用改）。`retrieval_only` 行不进注入缓存（会话开局稳定段的唯一来源，全局与项目都排除）、周汇总批次、跨项目提升输入；每次 prompt 的检索照常能取到（人裁「只在文档相关内容时才被检索出来」）。
  - npm test 最后一次 956/956；没改既有判据；变异 M1–M14（导入）、M1–M9（daemon，M3 挂死被 300 s 闹钟杀、没红在它自己的断言上）。
- ⚠️ **daemon 侧要重启才生效**（锁冲突护栏、SIGTERM 次序、`retrieval_only` 在 daemon 自己的缓存重建与汇总里被排除）。在人自己的终端：`cd /Users/biran/code/skills/orca/ccmem && /usr/local/bin/node --no-warnings --experimental-sqlite scripts/cli.mjs admin daemon restart`；判别：输出的 `daemon restarted pid=N` 与 `launchctl print gui/$(id -u)/com.ccmem.daemon` 的 pid 一致，`daemon_lock.acquired_at` 晚于重启。**Orca 那边开「纠正写回」必须在这次重启之后**（Orca 侧默认关）。CLI 与钩子路径已即时生效。
- **残余（登记未修）**：派活之后那几笔写入（标记 completed／failed）仍没护锁冲突，撞锁仍可能让 daemon 崩、行留 `running` 到下次启动回收；`scheduleCronTasks` 拿到租约后插入时库忙会丢这一期（main 上原来就如此）；两个并发 upsert 的事务保护没有测试；`contradiction-audit` 仍读这些行；有人手动 `promote` 一行的话，它照样不进稳定段；10-20 沙箱里 `restart` 打印「restarted」的确切原因仍未证成（新检查只盖住了症状）。
- `$TMPDIR` 存量 `ccmem-*` 2026-10-21 现数 753（删法见 §4）。

### 1.00 2026-10-20／21（Orca 会话 `308b874c`）—— 已被 1.000 接手

- **已在 main**（人已推）：`fix(daemon): keep the installed CCMEM_CLAUDE_P_COMMAND on plist rewrite`——调用方没显式设 `CCMEM_CLAUDE_P_COMMAND` 时，install／restart 重写 plist 沿用已装的值（cmux 终端里 `which claude` 是会话级 shim，曾把它写进 plist、终端一关 daemon 的 `claude -p` 就断）。走 CLI 路径，不需要重启 daemon。npm test 936/936。
- **生产 daemon（2026-10-20 现状）**：死键处置已生效（daemon 已重启）。过程：agent 在 Claude Code 沙箱里跑 `admin daemon restart` 报 `restarted pid=53925`，但 launchd 里已没有 job（agent 没核 `launchctl`——教训）；该进程 2 分钟后在 `scripts/daemon/loop.mjs:371` `runTask` 抛未捕获的 `database is locked` 退出，无人拉起；人随后在自己终端跑 `admin daemon install`（`restart` 因 job 不在而 `Boot-out failed: 5`）⇒ launchd 托管、心跳正常。plist 的 PATH 已去掉过期的 cmux 临时目录。重启前备份：`global.db.bak.1792499094655`（integrity ok）、`com.ccmem.daemon.plist.bak.20261020`。
- **人裁「要修」——已在会话 `9ec98639` 修完（§1.000）**；原文：① `runTask` 那条 `UPDATE … status='running'` 在 try 外，锁冲突让整个 daemon 崩（判别只用 `error.errcode` 5／261／517）；② 沙箱里 `restart` 拿不到 launchd 时退回分离进程仍报 `restarted`，job 不在时只报 I/O error——要如实报、并指向 `admin daemon install`。登记（只建议、未批）：plist PATH 也照抄调用方 PATH（含 cmux shim 目录），可类似地保留已装值或滤掉非持久目录。
- ⚠️ **在 Claude Code 沙箱里**：`ps`／`pgrep`／`launchctl` 看不全；判活看 `daemon_lock` 的心跳；要真 `launchctl` 的操作交人在自己终端跑。`daemon.err.log` 因 embedding 429 的 `vec_backfill` 刷屏已约 220 MB。

### 1.0 2026-10-18（Orca 会话 `a3b2a7a7`）—— 已合、仍成立

- **已在 main**（人已合推）：`fix(cli): name the keys behind an in_sync plist that still differs`（§5.2）；`fix(test): point TMPDIR under the suite's data root`（每跑漏 16 → 0，925/925）；handoff 两笔（含死键与 v0.15 的裁定）。
- **人的裁定**（原话「同意你上面所有的建议」，2026-10-18）：死键处置见 §2.3 第 1 条（**已实施**，2026-10-20）；v0.15 范围见 §5.1 第 5 条（**未实施**）。
- **付费对照 A**（人批「先跑 claude 和 omp」）：报告 `~/ccmem-compare-20261018.md`（五列等人填）。Claude 那份转录：claude 5 条、工具报 `$0.519852`；omp 10 条、in 3439／out 2964 token。Codex 那份 `short_session`、OMP 那份 `empty_after_clean` ⇒ **Codex／OMP 转录的整理质量仍未测**，要等有实质内容的会话（本机 10-12 有 2–17 MB 的 Codex 转录）。
- Orca 侧本会话的设计与本仓的关系：Codex 阶段派活**关掉 hooks**（含 ccmem 的），所以 Orca 派出去的 codex 阶段**不会**写 ccmem；Orca 的纠正写回 ccmem 是以后单独的一件（§6.2）。

### 1.1 Codex／OMP 适配（Orca 会话 `d0843ec0` 实施，2026-10-17 合推、已装）

- spec `docs/superpowers/specs/2026-10-17-codex-omp-adaptation-design.md`、计划 `docs/superpowers/plans/2026-10-17-codex-omp-adaptation.md`；台账（git-ignored，主仓）`.superpowers/sdd/2026-10-17-codex-omp-adaptation/progress.md`——**每条 `Ruling:` 与挂账 minor 都在里面**。
- 做成的：三家共用一份记忆（Codex 命令钩子 `$CODEX_HOME/hooks.json`，人在 Codex 里 `/hooks` 批准；OMP TS 扩展 `<agent dir>/extensions/ccmem.ts`；都可 `uninstall`，先备份、原子写）；开局注入只一句短说明、稳定规则进 `.ccmem/context-<sha256 前 16 位>.md`（有上限：稳定 4096 B、其中项目 2048 B、整文件 12288 B；**Claude 也改了**——旧做法塞进 SessionStart 会被 Claude Code 截到约 2 KB）；整理结果不再悄悄截断；迁移 017 `memories.origin_agent`（**export 不变**）；后台 LLM 可选 Claude／Codex／OMP，额度用完**先问人**（`ccmem admin llm status|approve|reject`）。
- ⚠️ **迁移 017 必须由 CLI 跑**（钩子跑会超时被杀、留约 440 MB `.partial`；回滚 SQL 在 `scripts/migrations/017_v015_agents.sql` 头注释）。真实库已于 2026-10-17 升到 schema 17（备份 `global.db.bak.1792245593182`）；迁移的备份轮换按设计删了三份 9 月旧备份。
- ⚠️ **安装命令必须这样跑**：主仓里 `/usr/local/bin/node --no-warnings --experimental-sqlite scripts/cli.mjs install codex|omp`（钩子命令写死 `process.execPath` 与 `REPO_ROOT`；`bin/ccmem` 的 `exec node` 是无 fts5 的 nvm v22（2026-11-07 起新终端里是有 fts5 的 22.23.4，但钩子仍应和 daemon 一样写死 `/usr/local/bin/node`）；从工作树装则工作树一删就悬空）。已装：`~/.codex/hooks.json`（0600，三个钩子，`timeout: 5`）、`~/.omp/agent/extensions/ccmem.ts`、记录 `~/.claude/ccmem/installs/{codex,omp}.json`。
- **真 Codex 会话实测**（10-17）：SessionStart ✅、UserPromptSubmit ✅（走 B-circuit）、**Stop 未触发**（那一轮因模型额度报错终止；「出错的轮次不触发 Stop」是推断）。OMP 扩展的真加载未验。
- **其余付费验收没跑**（spec §7，人每次单独批准；命令在台账 Task 12 报告 §5）：codex 列整理质量、真 Codex／OMP 会话里模型确实读了 `.ccmem/…`（含 OMP `/new`）、cache 命中前后、真 Claude 额度用完的报错形状、Codex 严格 schema 是否接受 `maxLength`、OMP `session_stop` 时 `session_file` 是否已落盘。免费端到端：`scripts/acceptance/e2e-codex-omp.mjs`（51 ok）。
- ⚠️ 事故：Task 2 实现席第一次 RED 跑**真调了一次 `claude -p`**（旧 refiner 不认 mock，费用拿不到）⇒ `run-tests.sh` 在 PATH 最前放了只认 `-p --help` 的假 `claude`，并整套换临时 HOME。
- 登记未修：真实库 4,251 条活跃全局记忆（膨胀，与 L2.5 一起看）；一条记忆正文是原样 JSON 字符串（旧行没修）；`launchctl getenv CCMEM_CONFIG_PATH` 有值（默认路径，无害，但改道 data root 的跑都要 `env -u`）；`daemon-stop-wait-budget.test.mjs` 全量负载下偶发红、单跑 3/3；已发布 v0.7 spec 验收第 62 条 grep `slice(0, 80)` 本轮之后找不到（不改已发布 spec，此处记更正）；周汇总遇额度用完记 `weekly_synthesis_cluster_failed` 跳过、不重试。

### 1.2 仍成立的较早状态（2026-10-13）

- **生产 daemon 跑的是当前 main 的代码**（2026-10-13 起；此前一直是 09-08 启动的旧进程）。那次仓库外修复（人授权）：`~/.claude/plugins/ccmem` 软链改指新路径；`~/Library/LaunchAgents/com.ccmem.daemon.plist` 备份为 `.bak.20261013` 后改了 daemon main 路径与 `CCMEM_CLAUDE_P_COMMAND`（旧值是已不存在的 cmux shim）；改前 `sqlite3 .backup` 到 `global.db.bak.1791853763689`。重启后 `summarize_pending` 已恢复。
- 9-10 之后落地的三笔代码都在 main：本地路径 origin 不再崩（最多沿 8 跳）、迁移备份 WAL 安全（`VACUUM INTO`、校验、原子发布、只轮换有效备份）、`npm test` 走 `scripts/run-tests.sh`。迁移备份新代码在真实库上的行为**仍未单独验**。

---

## 2. 跨版本仍然成立的结论

### 2.1 测量与证据（这些是方法，换版本也不变）

1. **hook 一直在直接测自己的 embed 截尾率**：`metrics.jsonl` 每行 `prompt_submit` 的 `retrieval_path`（`A`／`B-fail`／`B-circuit`／`B-off`）。
   分母 = (`A` − 缓存命中 `retrieval_embed_ms===0`) + `B-fail`。**要尺子之前先 grep 现有数据的字段名**（曾为此白造一整套探针）。
2. **探针不能代表 hook**：daemon 常驻（热连接）vs hook 每 prompt 新进程，embedding 冷／热差约 **1.7×**（COLD p50 546 / WARM p50 322），
   差值几乎全在 TLS 握手（162–242ms）。跨进程比较延迟先问"两边都是新进程吗"。文本长度（≤2000 字符）几乎不影响延迟。
3. **`metrics.jsonl` 是全局文件、行不带项目归属**；本机常有别的仓库（尤其 ccloop）在跑测试、Claude Code 自己也会升级 ⇒ **外来负载是常态**。
   `load_1m` 分不开跑批与环境（只作协变量，不许当过滤判据）；**不要再找"更好的协变量"、不要换机器**（已否决）。
4. **分位数对比不可作判据**（v0.14 坐实，别复活）；**"0 fail" 不是基线**；**写进文档的计数必须来自单一冻结快照、带日期、带测量命令**。
5. **生产里是常量的量不含该变量的信息**；**花钱造对照前先查这个变量在生产里有没有已经变过**（变过就有免费、但通常是脏的对照，须点名同时变了什么）。
6. **花钱的批量跑：先验一次再放量，原始输出解析前先落盘**（`parseLlmJson()` 写死记忆 schema，对别的形状静默返回 `[]`，烧过 $2.94）。

### 2.2 产品层已定的事实与裁决（不得静默推翻）

- **`openai_timeout_ms` 800 → 1200 已生效，Task 5 读数判"达成"**（2026-08-26）：主臂 `61/295 = 20.68%` Wilson95 `[16.45%, 25.66%]`，
  敏感性臂 `50/273 = 18.32%`；基线 `48.5% [40.3%, 56.9%]`。判据 1 零命中、判据 2 未命中（p99 nearest-rank 1610ms）、
  **判据 3「不可操作化、未执行」——任何引用都必须写出这一句，不得说"三条都没命中"**。冻结快照已入库（`docs/superpowers/plans/2026-08-10-raise-openai-timeout-snapshot-20260826.jsonl`）。
  `A` 路径 `embedMs` n=234：p50 649 / p90 948 / max 2012，`P(800<ms≤1200)=23.5%`；1200 以上截尾，不许外推。
- **`summarize_pending`**：墙钟由**输出 token** 单独决定（r≈0.94–0.97），而输出 token 就是记忆本身 ⇒ **"消灭超时"这个目标是错的**，
  任何稳定压到 60s 以下的做法都是靠少抽。现配置：cap **120s**（不抬：生产真撞顶 0/60，最大完成 79.3s）、取窗 **4000** 字符（config 键，覆盖率 15%→47%、有效记忆 ×1.52、单价持平）、
  `--tools ""` 经 `llm.claude_p_extra_args_per_task` **按 taskType** 注入（成本 −58%；注入点 8 个调用方共用，**不能改默认值**）。
  **重开"抬 cap"的预登记条件**（满足任一）：`E3`（cap120/W4000）n≥100 且真撞顶 ≥2%；或完成调用 p90 >90s；或要上 **8000 档**——8000 必须与 cap 一起设计。
  统计这些条件时**必须剔除 `2026-09-07 23:12 → 09-08 07:05`（本地）**——那段 3 条"真撞顶"是 agent 自己造的负载。
  已否决：schema 加 `maxItems`、pin `--model`、`--effort low`（按有效条数是亏的）、`--disable-slash-commands`、debounce（在 tradeoff 曲线上，不免费）。
- **cost 行遥测**：`timeout_ms`、`stdout_chars`、`monotonic_ms` 可机械区分真撞顶／挂起／睡眠饿死。⚠️ **`stdout_chars` 在 json 路径上恒为 0**，别拿它估被砍调用烧掉的输出。
- **threat-scan**：`credential_assignment` 通用规则**已删**（`fix(threat-scan): drop credential_assignment`）——源码里那两个 `\b` 是字面 `0x08`，自 v0.4 起从未命中；
  "补 `\b`"实测 6 命中 6 假阳性且会自动隔离。接受的代价：`password: hunter2xyz` 不再被拦。保留 4 条具名规则。
  **`scan_patterns_version` 两处仍是 `2026.07` —— 裁决结果，不是漏做**（删规则只减命中，不需要重扫）。
  revalidation 全语料扫一遍 ≈ 一个 721ms 事务、零 LLM；`batch_size` 已按实测 100 → 5000。
- **W0–W4 全部在 main**：W0 `admin diagnose` 恒报 `config N non-default keys, M unknown keys`、**只报键路径、永不报值**；
  W1 `security.quarantine_all_sources_at_write`（默认 false；**本身被 `security.tier3.enabled` 门控**），删了死键 `block_user_explicit`；
  W3 威胁扫描绕过语料与加固（有意开着的口子：`synonym`、`disguised/03,04`、`intra_split/distance_*`、窗口 81–119 无守卫、提及／否定标记位置无关、`#6154` 既有误伤）；
  W4 `ccmem admin diagnose --cost`。
- **人类裁决（仍有效）**：OpenAI 是既定 embedding 方向；换模型检测器整体移除、签名契约返回 `null`；`CCMEM_CONFIG_PATH` 回落到数据根下 `config.json`；
  provider API key 不进 daemon 环境白名单（`renderPlist()` 唯一求值点）；熔断容忍 2 次失败；坏配置 = daemon 响亮地死、不回落默认（hook 不受影响）；
  `plist_rewrite` 被拦必须打到 stderr；启动等待 5000ms（判断不是测量，别无测量地重翻）；探针默认关、活动闸门只在入队处、不新增闸门配置项；
  **SDD workspace 保留**（SDD 流程最后一步让你删，本裁决优先）；**不在代码里 pin 任何模型 ID／别名**（可移植性）；
  fake `launchctl` 里不许有延迟写锁的 seam，慢启动只用测试自己拥有、在 `finally` 里清理的定时器。

### 2.3 仍有效的禁令（原 7 条去掉已解除的第 1 条，剩 6 条）

1. ~~那 7 个死键不删~~ **人已裁（2026-10-18，Orca 会话 `a3b2a7a7`）**：控制器按提案 `docs/superpowers/specs/2026-08-19-dead-key-disposition.md` 给了建议，人原话「同意你上面所有的建议」。建议原文：`security.quarantine.hard_delete_days` **删键、不接线**（接线＝批量不可逆删除；删除走 `forget`；要自动清理另开设计并带预演）；`retrieval.like_fallback.max_terms` **接线、默认值改 10**（与现行为一致，零行为变更）；`llm.claude_p_timeout_per_task.l4_review` 删；`security.cross_scope.similarity_min`、`consolidation.minBatchSize`、`inject.max_chars`、`cron.dead_letter_alert` 四个打包删。**已实施（2026-10-20，Orca 会话 `3d229487`）**：提交 `feat(retrieval): wire like_fallback.max_terms, default 10` 与 `chore(config): delete the six dead keys`，两侧同步；明细、判据与残余风险（拷过旧 `config.default.json` 的用户 `max_terms: 5` 会从死值变活值）见提案文末「🆕 2026-10-20 实施记录」。用户配置里的残留键无需迁移，`admin diagnose` 列为 unknown。生效：钩子即时生效；daemon 已于 2026-10-20 重启（§1.00），两边都在跑新代码（本机无行为差异：真实配置不含这 7 个键，且 10 即旧写死值）。
2. **不许改本机电源设置**（`pmset` 只可只读取证）。
3. **push 由人做**（人统一择时推，不要提醒）。合并已与 Orca 闸门对齐（人裁 2026-10-18，Orca 会话 `1710772d`，本仓 `CLAUDE.md` 证据纪律节）：`merge --ff-only` 合进 main、`branch -d`、不带 force 的 `worktree remove` agent 可以直接做；强制形式仍每次单独授权。
4. **Task 5 读数不许重跑**。 5. **不要再挂 cron、不要再做巡检**。 6. **不要在代码里 pin 模型**。

事故教训（不是编号禁令）：生产 daemon 常驻本机跑付费调用，曾有 92 个遗留忙循环 8 小时打瘫生产 ⇒ 别在这台机器上造 CPU 负载；清理后台进程用进程组，并用 `pgrep`／`ps` 谓词**确认为零**。

### 2.4 会咬人的代码事实

- `npm test` 钉 `CCMEM_DATA_ROOT` 且 `-u CCMEM_CONFIG_PATH`；只 unset 配置路径**不构成隔离**（会读到真实 config 含 key）。人的 shell 曾把 `CCMEM_CONFIG_PATH` 指向真实 config。
- `node --test` 每文件一进程、跨文件并发、文件内串行。`plist-drift` 与 `admin-daemon-command` 在模块级自带 data root。
- `loadConfig()` 无缓存每次读盘、递归深合并 ⇒ 改配置**不用**重启，但**层级必须对**（判据：同块其它键有没有回落默认）。
- mode 为 `off` 时 `mainLoop` 在 `scheduleCronTasks` 前就 `continue`；`mainLoop` 空闲睡 300s／活跃 30s，只有 `stop.mjs` touch wake 文件。
- `openDb()`：先 `busy_timeout=5000` 再 `journal_mode=WAL`（次序本身曾是缺陷）。`database is locked` 唯一判别是 **`error.errcode`**（5／261／517），`.code` 恒为 `ERR_SQLITE_ERROR`，耗时不能区分。
- `daemon_lock.holder_pid` 是 `NOT NULL` ⇒ `pid=null` 只能是读到"行不存在"。要和 pid 一起报的地方用 `isLockRowAlive(自己已读到的行)`。
- `restartDaemon` 未导出，只能经 `cmdAdminDaemon(db,{verb})`；`restart` 在四道闸门全过时自动重写 plist，指向类 key 的改动会被拦（通常是 G1）。
  G4 会真的 spawn `claude -p --help`（探针结果：`G4` = 跑完了说不支持，`G4_INDETERMINATE` = 根本没跑成）。launchd 的 stop 路径不 `waitFor`。
- 🔴 **任何会调 `cmdAdminDaemon` 的一次性脚本，开头必须硬护栏**：缺 `CCMEM_DATA_ROOT`／`CCMEM_LAUNCHAGENT_DIR`／`CCMEM_LAUNCHCTL_BIN` 任一或指向真实位置就 `exit 2`
  （LaunchAgent 目录缺省回落 `~/Library/LaunchAgents`，曾对生产服务跑过真 `kickstart`，没出事是运气）。
- `task_runs` 只由有租约的任务写 ⇒ **`revalidation_audit` 永远没有行**，它的状态只在 `audit_log`（主键列 `affected_ids`）。手工触发后台任务走 `admin/cron.mjs` 的 `MANUAL_RUN_TYPES`，别自己写 SQL 入队。
- `tasks` 表**没有清理**、无 `(status, scheduled_for)` 索引；`task_runs` 有 30 天清理。`openaiConfigFrom` 的 `maxRetries: 0` 是硬编码。
- `withHookSafety` 的 2000ms 预算从未开火过（hook 大半同步）；**真正的外部硬限是 harness 的 5000ms**。
- `last_scanned_patterns_version` 有两个写入方（revalidation 与付费 security_audit）一个读者——方向安全，**登记不修**。一次 bump 会把 security-audit poolC 顶到 `LIMIT 50` 持续 7 天（付费路径）。
- 版本号 pin 会藏在正则转义里（`/"version": "0\.13"/`）——bump 时连转义形式一起搜。
- 多进程同时冷启动**全新空库**会撞并发 migration（`duplicate column name`）；套件先串行建库撞不到。未修、未立项。

---

## 3. 修过的缺陷与仍然约束人的教训（一行一条）

**已修的产品缺陷**（都在 main，按标题可找）：
- bug-063 `admin daemon restart` 假阴性（三笔 `fix(daemon)`/`fix(cli)` + `failed_status` 收尾）。
- `pid=null` 读撕裂（`fix(daemon): derive alive from the lock row the snapshot already read`）。
- 写事务 517（`fix(db): start write transactions with BEGIN IMMEDIATE` 及收尾，全仓 4 处 BEGIN 均 IMMEDIATE，稳态开库不取写锁）。
- `openDb()` pragma 次序（`fix(db): arm busy_timeout before opening the WAL, not after`）——`:686` `database is locked` 的根因。
- `claude-p.mjs` stdin EPIPE 杀死整个 daemon（解释了 6 条无主的 `daemon exited while this task was running`）。
- `stop_timeout` 假阴性：`STOP_WAIT_TIMEOUT_MS = DB_BUSY_TIMEOUT_MS + 1000`（`let stop wait out the lock release`、`the same wait budget`）。
- `secretScan` 的 `sk-` 缺词边界；`credential_assignment` 删除；`plugin.json` 版本漂移（测试只验形状）；本地 origin 崩溃；迁移备份 WAL 安全。

**测试侧修复**：stale-retry 6 处同构副本；T18 泄漏常驻 daemon（按 pid 收尾）；根级 `test.after` 在过滤跑里抢先（改 `process.on('exit')`）；
`v013-quality-gate-rejects` 顺序依赖；10 个文件 `mkdtempSync` 无清理（每跑漏 24 → 0）；`npm test` 自己的 data root（`run-tests.sh`）。

**仍然约束人的教训**：
1. 每个回归测试先亲眼看它**红在自己命名的行为上**；崩溃红、"函数不存在"红不算；本来就绿的用定向变异补红；改了旧测试要重跑它守的旧变异。
2. 间歇修复**不许用自然频率验收**（4.2% 的抖动 8 次全绿概率 59%），要"修前变异逼红、修后同一变异全绿"。
3. 变异仪器要证明**条件被施加了**，不只是"跑过了"（钉注入的结果）；否定式断言配正面证据；仪器自己数触发次数。
4. 条件式仪器（只在失败时输出）的零行**不含信息**；只有无条件仪器（绿的也写）的零行才是证据。
5. 写"❌ 排除"前问：台架施加的条件与现场是同一件吗？（并发写 ≠ 并发开库，曾把真根因排除了一整轮。）
6. 在这台机器上"余量 N 倍所以排除"**不作数**（30 倍余量被负载打爆过）——在真实负载下直接采样。
7. 打了桩的测试必须配一条走真实现的；手抄产品分支逻辑就是打桩。
8. 只断言"早于失败点算出来的字段"的测试对失败点是瞎的（T18 因此绿了一轮）。
9. `--test-name-pattern` 单跑会踩顺序依赖与钩子抢跑；根级 `test.after` 的暴露条件是 **`test(...)` 注册与顶层 `await` 交错**（光有根级 after 不构成暴露，43 文件普查零暴露）。
10. `PRAGMA database_list` 认不出"同路径不同 inode"——用 `lsof -p`；`spawnSync` 对事件循环是观测器安全的，`setTimeout`／`fs.watch` 不是。
11. "同一个 bug 只有一处"是危险假设——修完先 grep 同构模式数总数；爆炸半径按代码实际跑的**每个分支**量，跑前量、跑后复量。
12. 探测器判据要同时有**必抓**与**必不抓**两组样本；会改用户数据状态的探测器解冻前，先在真语料副本上量它会做什么。
13. 0／不动的数字和异常升高的数字，**先解释来源再当结论**（已见十种来源：进程比代码旧、查错字段、分母为 1、错的 checkout、配置层级错……）；不能解释就写"不可判定"。
14. 你自己的重活会污染正在采集的观测；跑批之后**数进程**，不只看 load（load 平稳曾掩盖 19→249 的单调漂移）。
15. 读码推出来的影响面必须实测复核；撤回一个说法要去**原话所在处**作废它（只加新节不改旧文 = 没改）。
16. 删任何 worktree 前先 `git -C <wt> status --porcelain -uall`（未跟踪文件是唯一副本）；变异实验前先提交或用 `git clone --local` 副本，**别用 `git checkout --` 收尾**。
17. 中断 subagent 后、对任何文件下结论前先 `git status`／`git diff`；subagent 报的"全绿"要抽验。
18. 预测写成"机制 + 前提"，别写成一个数。报"贵"之前先量单次成本（全量 ≈ 19s／次、零 API）。

**来自 Orca 跨仓轮的教训（压缩，约束仍有效）**：环境改道要有真实目录快照护栏，`mode=ro` 仍可能写 SHM、不能当零触碰证明；
shell 正则遇 NUL 可截成空模式；跑过扫描器 ≠ 有效检查，恒返回 0 的扫描器给同样输出；快照含目录 mtime；grep 曾静默漏行，清点用逐行实读；
测试调用 ≠ 生产链调用；仓库外缺省路径走传入 env 而非 `os.homedir`；fake 会漏真实 API 约束、>16KiB stdout 异步退出丢数据、跨块多字节解码；
后台通知可能报最后一条命令的 RC；子 agent 不得替人署名、不杀非己进程。

---

## 4. 已登记的抖动与泄漏（还开着的）

| 条目 | 状态 |
|---|---|
| **T13**（`plist-drift.test.mjs`，与 T2 同时红在 `plist_rewrite.written === false`） | 🔴 **未闭合、无候选机制**。历史只红过 1 次（1/112，2026-08-07）；之后 0/48、0/48、0/230（无条件仪器、输入零方差）⇒ 95% 上界 ~1.3%，方向指向**机器状态**而非被测代码。**三条作废路线别再走**：① 仪器改打 `reason`（原仪器本就含 reason，零行由"事件没发生"解释）② 并发／fork 压力（230 次串行零方差、进程上限 6 倍余量）③ cmux 替换 wrapper 窗口（shim 有兜底；cmux 唯二两次安装在 08-29，不在任何观测窗口内）。建议先问"值不值得继续查"；**等它下次自己红**——`G4` 与 `G4_INDETERMINATE` 已可区分。⚠️ 2026-10-13 起生产 plist 的 `CCMEM_CLAUDE_P_COMMAND` 已不再是 cmux shim，旧记录里"探针链是 shim→wrapper→node"只对历史成立。 |
| `admin-daemon-command` `stop_timeout`（ⅩⅩⅩⅧ 那 2/230，run 8／39） | 机制已修（stop 预算），但**"那两次就是这么红的"仍未证**；残余：SIGTERM 到达时 daemon 卡在另一条被挡语句上，两段 busy 等待串起来仍会超预算，两条 stop 测试都不覆盖 |
| `:621` install falls back（`waitForDaemonLock` 3s） | 修后 432 次等待零超时，但三条锁修复同期落地、**归因未分离**；不算已解决 |
| `daemon-loop.test.mjs` 一次整文件红（2026-08-09，5333ms） | n=1，之后 0/48，**不可判定**，别当已知抖动 |
| `daemon status`／`restart` 负载敏感假阴性 | 未修、未开单 |
| `$TMPDIR` 存量 | 回归已修（`fix(test): point TMPDIR under the suite's data root`，在 main：每跑 16 → 0，且以后漏的测试也落在被删的 data root 里）。**存量待人删**：人同意「只删 `ccmem-*`、`tmp.*` 不动」，命令 `find "$TMPDIR" -maxdepth 1 -name 'ccmem-*' -mmin +60 -exec rm -rf {} +`（2026-10-18 现数 577）。旧记录：套件看不见这类泄漏（变异实测：漏回 12，10 条测试照绿）。 |
| `stop-daemon-flow.test.mjs` 的 `Promise.race` | 1000ms 硬上限框真实子进程工作 + 50ms 任务超时，负载敏感；登记"没动"，无修复证据 |
| 扫描器盲区 | 根钩子普查的扫描器只认行首 `test(`；循环／缩进里注册的测试它看不见（43 文件里没遇到 ≠ 不可能） |

抖动只在全量 `npm test` 下有代表性；按行号计数前先**逐条分类失败模式**；复现前确认命令与 `npm test` 同形；真要跑批一次跑够（32–48 次以上），并排时段避开 daemon 的付费调用。

---

## 5. 待办 / 等人

### 5.0 本轮（2026-12-02 上午，Orca 会话 `b1bc857e`）留给人的／下一位接手的

（上一轮 §5.0 四条：① 两份 1.58 GB 回滚备份与废纸篓旧备份——人本会话已删；② 一周后读 shadow OR——被本轮离线评测取代（结论 keep AND，影子已默认关）；③ time-bound 30 天到期可撤回——仍有效，并入下面第 3 条；④ pi 覆盖——已见 pi 注入 14 次，了结。）

0. **会话 `9dc99821`（2026-12-03）留下的**（2026-12-03 凌晨 Orca 会话 `f2558b8e` 核：本仓零代码改动；人对 ① ③ 已答复）：①每周上限 700 跟不上稳态（见 §1.最新）——**人裁「同意」先保持 700**，GAP 1 切 apply 后由人或 agent 按告警质量再定；②#570 的「used」信号攒一两周后用 `ccmem admin recall-report` 读一次，看 `used_count` 有没有区分力；③审计 spec 与 #570 的可逆决定（水位按 id、失败批重试一次后丢弃、旧格式进度行忽略；`judged_through` 存 `recorded_at`、没用上不写 used 行、候选换行压空格）——**人「同意」**。修好后的第一次周审计是 **2026-12-06（周日）04:17**，第 1 条从那之后才能做。⚠️ 会话 `f2558b8e` 核配置时把 `~/.claude/ccmem/config.json` 的 `embedding` 段整段打进了会话转录，里面有 `openai_api_key` ⇒ 人答（会话 `c9926f89`）：该 key 实际不用，不轮换；以后读这个文件仍只取需要的键。外部文档 `CCMEM-GAP.md`／`CCMEM-IMPL.md` 已补 12-03 进度（旁有 `.bak-20261203`）。
1. **GAP 1 切 apply**：等周日 04:17 的 contradiction_audit 积累 shadow 判定后，`node --experimental-sqlite scripts/analysis/supersession-verdict.mjs --db <只读库> --dump > decisions.jsonl`，由非作者的独立判官抽样打 `{alert_id, label: correct|wrong|lost}`，`--labels labels.jsonl` 退出 0（≥40 条、lost 为 0、正确率 ≥0.95）才可先按 Rule 13 备份 `config.json` 再设 `contradiction.auto_resolve.mode: "apply"`。人裁：评测达标即可由 agent 切（可逆）。现有 1,198 条告警没有方向，最长约 5 周才会被重新检测。
2. **GAP 2（查询扩展，入库存别名）与 GAP 3（无 LLM 合成落库）未做**；GAP 2 按 CCMEM-IMPL 需迁移——**迁移合入 main 前必须有人点头**（2026-12-03 晚人裁收窄，见本条末：加法迁移不再单独点头）：hook 每次跑仓库代码，main 一旦带未执行迁移，本机所有会话都读到「记忆已关」直到人 `admin migrate`（#581 也不会重启到它）。**会话 `c9926f89` 之后**：若该迁移是加法（#593 的代码判定），hook 改为只读照常注入、不保存；spec §9 两问**人已答「同意」**（Orca 会话 `74135111`，记在 spec 末「Ruling」节）：①加法（T1 代码判定）、且有测试证明 hook 读路径不需要它的迁移，**可以不再单独点头就合入 main**（执行仍归人；非加法迁移照旧要点头）；②迁移执行前会话一律不保存，**可接受**，不另起 Stop 捕获的 spec。GAP 2 的别名读路径要在新表／新列缺失时回退，才能享受这一条。评测框架（`scripts/analysis/eval-corpus*`）可直接加新臂。
3. time-bound 到期归档已达 974 条（每天在涨）：觉得过激可设 `expiry.time_bound_default_days: 0` 全撤或单条 `ccmem pin`；评审抽样 12 条大多是「截至某日」的状态快照。
4. 本轮可逆决定待审：切后端不问人（花费可能落到 codex/omp）；短 429 不计入 streak；#581 2 min 去抖、待迁移不重启；GAP 4 用模型标签作临时 ground truth、判分 sonnet、离题 case 合成；GAP 1 resurrect 的 keep_a/keep_b 改为替代（可 revert）而非归档、删掉原 spec 里的新命令 `ccmem supersede`（`save --replaces` 已覆盖）、merge 分支不写 `superseded_by`。
5. **会话 `c9926f89` 留下的**：①~~omp 的 prompt hook~~ 同会话已修（`context` 事件，见 §1.最新）；②~~#593 spec §9 两问~~ 人已答「同意」（见第 2 条）；③本轮可逆决定**人「同意」**（Orca 会话 `74135111`）：pi 把 custom 消息轮当 prompt、`CCMEM_DEBUG` 新开关、显式 `CCMEM_INSTALL_NODE_PATH` 不探测、recall-report「数据太少」阈值 30 条／5 会话、db-stats 独立动词、无 prompt 覆盖报 WARN（exit 0）而记录的 node 不在报 FAIL（exit 1）、#593 不做 daemon 自动迁移、CLI 只读视图不要求加法（任何待执行迁移都只读回答）。

### 5.1 ccmem 自己的

1. ~~daemon 重启后的行为复验~~ **已做**（Orca 会话 `6b7843ec`，2026-10-13，只读 `daemon-cost.jsonl`；重启时刻取备份文件名的毫秒 epoch 1791853763689）：重启后 `summarize_pending` 11 次，10 次 `exit_code=0`、1 次 1 ⇒ daemon 的 `claude -p` 已恢复。
2. **embedding 通道：坏在账号额度**（同一会话现测）：`daemon.err.log` 里的 403／`Connection error.` 全部**早于重启**（plist 的 StandardErrorPath 就是它，mtime 2026-09-08，重启后零新行）；
   但 `metrics.jsonl` 里重启后 9 次 `prompt_submit` 全是 `B-fail`／`B-circuit`，`retrieval_embed_error` 为 `429 You have no credits remaining` ×3、`Request timed out.` ×3 ⇒ **语义检索当前不可用，要人给 embedding 账号充值或换 key**（agent 不改凭据）。
3. **迁移备份新代码在真实库上**：代码已就绪且全量门过，但真实库**不作**修复后的迁移判据；下一次真实升级前仍须：先备份、只在副本演练、写清回退。
4. **7 个死键处置**：已实施并生效（§2.3 第 1 条、§1.00）。 5. **v0.15 范围**：人 2026-10-18 同意控制器建议（同上原话）——**先做 `summarize_pending` 超时**（32–47% 会话没被整理＝记忆在丢）**和 L2.5 引用检测**（trust 正反馈主来源、命中 0.1%；v0.13 spec §0.5）；`credential_assignment`、revalidation 排水往后；记忆膨胀（4,251 条活跃全局）与 L2.5 一起看。`$TMPDIR` 存量见 §4。
6. **hook embed 冷启动（B 线）**：~220ms TLS 握手，只剩"走常驻 daemon"或"不做"两条路（TLS 会话恢复已排除）；spec `docs/superpowers/specs/2026-08-10-hook-embed-cold-start.md`；设计改动，需人裁决。
7. 登记未做：~~`tasks` 表清理~~（2026-12-02 会话 `69b03fab`：daily_maintenance 已自动裁，`skipped` 行仍不裁）；裸 `start`／`stop` 失败仍丢 `reason`（与 bug-063 同类）；回填永久性失败无退避；`@xenova/transformers` 已停维护（迁 `@huggingface/transformers`）；
   机器睡眠饿死定时器（现在只是可见，没修）；`8000` 档从未实测；Finding 13 深层解（hook 工作切段）；revalidation 覆盖索引（数已量好）。

### 5.2 2026-10-13 新发现、需要人看的

- ✅ **「漂移检测误报」不是检测 bug**（2026-10-18）：spec `2026-08-02-finding10-plist-drift-design.md` §五 把 `status` 定义为**报警轴**——自由变 key（`PATH`、`CCMEM_CLAUDE_P_COMMAND` 等）与模板（`ProgramArguments`）的差异按设计判 `in_sync`、只单列在 `benign_changed`／`template_changed`。真缺口是 CLI 不打这两个列表，已修（`fix(cli): name the keys behind an in_sync plist that still differs`，在 main：stderr 打 key 名、不打值）。注意 `renderPlist()` 用**调用者 shell 的环境**，换个 shell 列表会变。
- ✅ Qoder `post-commit`／`post-checkout` 钩子已备份后删除（2026-10-15，人授权；Qoder 应用再启动可能重写）；`core.hooksPath` 已 unset（现用默认 `.git/hooks`）。
- 🔴 **`UserPromptSubmit` 钩子 5 s 超时**（人 2026-10-15 在两个 Claude Code 窗口里看到 `timed out after 5s — output discarded`）。Orca 会话 `026d10e3` 只读 `~/.claude/ccmem/metrics.jsonl` 量过：本仓代码 2026-10-12 后无改动（只有 handoff 提交），不是代码回归。`B-circuit` 路径（不调 embedding）中位耗时 10-06～10-12 为 68 ms、10-13 起 328 ms，最大 4301 ms；`B-fail` 路径（embedding 回 `429 You have no credits remaining`）中位 1232 → 1457 ms、p90 2812、最大 4821 ms；被杀的调用不留行 ⇒ 尾部被低估。成因：embedding 账号无额度（每次熔断关着就多一次被拒的 embed 调用）＋本机负载（42 users、load 18–44）。建议的临时办法 `embedding.enabled=false`（走 `B-off`，历史 27 ms，n＝1）**人决定先不改**，在处理额度／换 key。
- ⚠️ 已过期（2026-12-02 会话 `69b03fab` 注：本机 embedding 已切原生 ollama `bge-m3`，见 §1.A；openai 键无额度只影响回滚）：**embedding 账号无额度**（§5.1 第 2 条，2026-10-13 现测）：hook 语义检索全落 `B-fail`／`B-circuit`，要人充值或换 key；agent 不碰凭据。
- 仓库外刻意保留的残留：`~/.ccmem-inspect-reminder.log`（"通知有没有送达"的唯一证据）与改名为 `.disabled-20260826` 的巡检提醒 plist。别当垃圾删。

### 5.3 Codex／OMP 适配（已合并、已安装，付费验收只跑了 A 的 claude＋omp）

见 §1.0。付费验收清单在那里，每一次人单独批准；Codex 钩子等人 `/hooks` 批准。

---

## 6. Orca 那条线

### 6.1 对外接口（Orca 依赖它；改了要先同步 Orca，结论保留）

- ccmem 是 Orca 的决策记忆层，**只走 CLI/DB 边界**，不 vendor、不 submodule；关联键 `projectKey + decisionId`，双方 `normalizeRemoteUrl` 口径必须同步。
- Orca 面板只调 `ccmem export --json --scope global` 再 `--scope project`（cwd 为目标仓库、env 透传、30s／64MiB）；不用 list/show/save，不直读 SQLite。
- export 顶层只认 `version`（0.7）／`exported_at`／`memories`；行字段 `id,scope,project_key,type,content,pinned,source,trust_score,tags,created_at,updated_at`；
  `type` ∈ rule/fact/episode/consolidated，`source` 六个既有值，`tags` 为字符串数组 JSON 文本或 null，时间为 0..8.64e15 整数毫秒，`project_key` 非空。
  **列／枚举／version／projectKey 规则一变，Orca 整区报 `ccmem-output-invalid`。**
- 已知缺口（登记，不立项）：export 不校验 scope；list/show 缺 json／project-key；无 remote 时 cwd 与 realpath 可能得到不同 path 键；Q7 不立项 ccmem→Orca 字段；
  Orca 自动 decision 写回**未实现**；correction 写回已实现但**默认关**（§6.2，会话 `9ec98639`；面板只读不代表自动记忆链已运行）。Orca 的真实 ccmem 测试必须去掉 `CCMEM_CONFIG_PATH` 并改道 HOME／data root。
  不关 auto memory 时，真 claude 启动可在真实 `~/.claude/projects` 下建空 memory。

### 6.2 Orca 滚动状态（**本小节每轮就地整段替换，不许增长；只放指针**）

- 2026-12-18 晚，Orca 会话 `c371d66d`：Orca 这轮不改 ccmem 接口（`export` 字段、`work.memory`、correction 写回都不变）。Orca 侧的改动（#657 归档复用 evidence 制品、#668 Overview、#670 孤儿回收、#709 会话预算 70%）见 Orca handoff §3.最新；ccmem 侧见本仓 §1.最新。真机 current-link 迁移等待人执行，见 Orca §八 第 000 条。

## 6.5 用 magpie 测 ccmem 的 context 占用与 cache 影响（方法论；2026-11-10，Orca 会话 `3153bf70` 起草）

**目的**：在不同 agent（claude／codex／omp）× model 下，粗估 ccmem 注入占多少 prompt、对 prompt cache 有什么影响，作为深层优化的尺子。**人裁（原话）**：「尽量对magpie的侵入修改越小越好，甚至只是留一个导出开关。后续的分析可以参考magpie的写法另写一个程序」「magpie 精度 没必要那么关心，有个粗估就好」。

**做法：magpie 零改动，只读它已经写的文件。** magpie 是人用的本地模型代理（源码 `/Users/biran/code/skills/models/magpie`，`github.com/yetone/magpie`；`sourceget find magpie` 可找到；更新很频繁，所以不给它打补丁）。分析程序在本仓 `scripts/analysis/magpie-context.mjs`（主题行 `feat(analysis): estimate ccmem's prompt share and cache behaviour from magpie's logs`；判据 `tests/unit/magpie-context.test.mjs`），只读 `~/.config/magpie/` 下三类文件，按 route id 连起来：

| 文件 | 何时有 | 内容 |
|---|---|---|
| `usage.jsonl` | 一直写 | 每次调用的 in／out／cache_read／cache_write、`route_id`、`session`、`archive` 指针 |
| `routing/<本地日期>.jsonl[.gz]` | 一直写，留 30 天 | 每个请求的 prompt 分段 token 估算（system／tools／skills／memory／files／results／chat），**没有正文** |
| `request-archive/<UTC 日期>/<id>.json` | **只在人打开「请求存档」后** | 完整请求体与响应体（密钥已脱敏），1 GiB 上限、旧的先删 |

**导出开关就是 magpie 自带的「请求存档」**（2026-11-11 人已打开，本机目录，见 §6.2）：桌面版「用量」页，用量明细表头最右边的开关。⚠️ 它按有没有配 S3 同步 bucket 自动选去处（`internal/gui/archive.go:109-125`）：没配 ⇒ 写 `requestArchiveLocal`，存本机；**配了 ⇒ 写 `requestArchive`，上传到 bucket 且同步到所有机器**。开之前鼠标停在开关上看提示：提示里出现 bucket 名就不要开。存档里是对话与代码原文 ⇒ 实验期间才开，做完关掉并删 `~/.config/magpie/request-archive/`。

**三个子命令**（都支持 `--json`；默认只输出数字、id、名称，正文片段只在 `--show-text` 时给）：
- `requests`：逐请求 in／cache_read／cache_write／out、命中率 cache_read÷(in+cache_read+cache_write)、ccmem 估算占用与比例、magpie 的分段。
- `cache`：同一会话（含子 agent）相邻两次**已存档**请求的公共前缀长度、第一个不同点（`append`／`changed <tools[i]|system[i]|messages[m].content[j]>`／`shrunk`）、该块里有没有 ccmem 标记、`cache_control` 断点位置（比较前先剥掉 `cache_control`）。
- `summary`：按 agent × model × 有无 ccmem 标记汇总：条数、in 中位、prompt 中位与 p90、平均命中率、ccmem token 中位与占比。

**ccmem 怎么被认出来**：靠 ccmem 自己输出的文本标记（程序里的 `CCMEM_MARKERS`，只认行首）：`## ccmem context`、`=== ccmem: retrieved for current prompt ===`、`=== ccmem: stable context ===`、`<!-- content-hash: `、`<!-- ccmem: no relevant memories -->`；另外被 Read 读进来的 `.ccmem/context-*.md` 在 magpie 分段里按路径单列。估算用 magpie 同款粗规则（约 4 个 ASCII 字符／token、非 ASCII 每字 1 token），再按服务商报的 prompt 总数等比缩放。

**实验配方**
1. 人打开「请求存档」（先看提示，确认是本机）。记下开始时间。
2. 同一组脚本化任务，ccmem 开／关各跑若干轮；需要时在 codex、omp 下重复。真模型调用花钱 ⇒ 每次先问人。
3. `node scripts/analysis/magpie-context.mjs summary --since <开始时间>` 看整体占比与命中率；`… cache --since <开始> --agent claude-code` 看每轮检索注入后 `first diff` 是不是 `append`、`ccmem@diff` 是不是 `no`——是就说明注入没打断缓存前缀；`… requests --session <前缀>` 看逐条。
4. 关掉存档，删存档目录。

**要先验证的假设**：①每轮检索注入只改最新那条用户消息，不打断前面的缓存前缀；②开局那句说明只影响会话第一次缓存写入；③codex／omp 把注入放在哪——**还没拿真实存档核过**。

**粗估的边界（别把数当精确值）**
- 不分词：token 是按字符估、按总数缩放的，中文偏差大；只看趋势与 A/B 差值。要精确只能另调 `count_tokens`（同一请求体去掉 ccmem 段前后各算一次），目前不做。cache_read／cache_write 本身是服务商报的，准。
- Claude Code 里 magpie 把所有 system-reminder 合并成一项 `reminders`，程序把它单列为上界（`routeReminderTokens`），**不算作 ccmem**；没开存档时只能数到 `.ccmem/context-*.md` 文件项，漏掉内联注入。
- magpie 每个分段只留 24 项，其余并入 other。
- 协议被 magpie 转换时（`call.from ≠ call.to`），发往上游那份请求体不存，前缀比对看的是 agent 发出的那份；Responses／Chat 的前缀顺序（instructions、tools、input）是假设，Anthropic 是 tools → system → messages。
- 用户正文里恰好在行首出现标记会被误算。`--since` 给纯日期按 UTC 零点算。

## 7. 怎么找回旧全文

本文落地前的全文（约 7700 行，含 Ⅰ–ⅩⅬⅡ 全部过程记录、巡检流水、逐轮"怎么自己查状态"表）：

```sh
c=$(git -C /Users/biran/code/skills/orca/ccmem log --format=%H -n1 \
      --grep='docs(handoff): condense ccmem handoff' -- docs/handoff/handoff.md)
git -C /Users/biran/code/skills/orca/ccmem show "$c^:docs/handoff/handoff.md"
```

旧全文里的路径是搬家前的（`/Users/biran/code/skills/ccmem`、`/Users/biran/code/skills/loop/Orca`）；节号（Ⅹ、ⅩⅩⅩⅧ.5.4 等）只在旧全文里有意义。
其余长期材料仍在仓库里：`docs/superpowers/{specs,plans}/`（含预登记、补遗、冻结读数脚本与快照、死键清单与处置提案、W0–W3 设计与计划）、
`docs/ccmem-v0.14-spec.md`、`docs/ccmem-v0.14-dogfood.md`；`.superpowers/sdd/**` 被 gitignore、只主仓库那份算数、按裁决保留。
OpenWolf 记账（旧文记载，现状未核）：`.wolf/buglog.json`、`.wolf/memory.md` gitignore，`.wolf/cerebrum.md` 入库；未修的 finding 不记 bug。
附录 A 不变量（旧文记载 120–144）没有 runner，是人工 checklist。
