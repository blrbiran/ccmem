# ccmem —— Handoff 参考（按主题）

> 2026-12-25 由 Orca 会话 `c0a392e9` 从 `handoff.md` 拆出。当前状态、待办、常用规则在 [`handoff.md`](handoff.md)；**先读那份**，做到某个主题时再读这里的对应节。
> 内容基本照搬原文，合并了重复。后来的结论推翻了前面的，只留后来的。带日期的数字是当时的测量，不是现状。
> 旧全文（拆分前）取提交 `docs(handoff): split the handoff into current state and a reference by topic` 的父提交；更早的见 `handoff.md` §7。
> `scripts/analysis/eval-corpus*`、`task-recall.mjs`、`orca-run-memory-v1`、`orca-task-memory-v1`、`ccmem eval build|judge|report` 已在 2026-12-25 删除。下面提到它们都是历史，旧代码最后存在于 `eae0971`。
> 本文不写活 SHA；提交按标题找。spec 路径省略目录时，都在 `docs/superpowers/specs/`。

目录：R1 检索与排序｜R2 投递与 hook 服务｜R3 抽取与写入收敛｜R4 记忆的寿命、替换、过期、周综合｜R5 daemon 与后台模型｜R6 安装、发布与 CLI｜R7 迁移、备份与旧库｜R8 评测与裁决｜R9 Codex／OMP／Pi 适配｜R10 安全扫描、配置键｜R11 测试：抖动、教训｜R12 用 magpie 量占用与缓存

---

## R1 检索与排序

### R1.1 现行规则

- 一个文本只有一套排序：提示词、`ccmem list <查询>`、Orca 的 run 都用它（`scripts/lib/retrieval.mjs`；run 的入口见 `handoff.md` §1.最新）。
- **排序**（#795 #798）：一个分数＝余弦＋0.24×词面份额−0.014×ln(1+天数)。下限与「同一事实」阈值按 embedding 签名放在 `retrieval.calibration`，换模型要重新标定，没有记录的模型不设下限。没有 embedding 时按词面份额排、不设下限。FTS/Jaccard 融合、LIKE 回退、AND/OR、shadow OR、exact-cue、replacement 及其开关都删了；FTS5 只剩写入去重在用（2026-12-25 核过：只有 `scripts/lib/dedup.mjs` 查它）。（2026-12-25 核过代码：这些开关已不存在。）
- **没有向量时的词面排序 #801**（主题行 `fix(retrieval): without an embedding, unknown Chinese words match…`；依据写在 spec `2026-12-24-session-scoped-recall-design.md` §4 的具名更正）：只改「没有向量」这条路，也就是 embedding 关着、失败或熔断时。
  - 分词器不认识的中文词（弹窗、回滚、派单）会被切成单字，单字不算词，所以整句里配不上。现在连着的单字按两两相邻补成词。
  - 提示词里没有任何记忆包含的词，权重改为 0；以前它们会把每条记忆的得分一起压低，长提示词只剩「新旧」在排序。
  - 实测（200 对条数相同的结果，真实提示词，两次独立判定）：每份有用的多 0.089 条（95% 区间 0.012–0.242），没用的少 0.131 条（0.059–0.329）。
  - **有向量时一个字没动**：同样两处改动会让没用的每份多 0.064 条（0.005–0.126）；`min_score` 也没动。不要把这两处搬到有向量的路上。
  - 合入的实现和测量时用的原型，在 236 条提示词上逐条相同。标注花费自报约 6.07 美元。
- **`list` 不默默丢参数 #803**（主题行 `fix(cli): list refuses a flag its chosen list cannot use`）：`--quarantined`、`--never-injected` 和查询词、`--days`、`--score` 或彼此同用时，以前默默忽略并给出整份列表，现在 exit 64 并点名。
- **`ccmem list`**：文本与 `--json` 是同一次查询的两种写法，末行 `ccmem: 1-20 of N`；`list`／`show` 不再顺手写库。
- 选行的下限按 embedding 签名放（#453）：bge-m3 是 0.60，在真库副本上校准。#414：写入去重查 FTS 时逐 token 用引号字面量。#415：FTS 探针在 temp schema，`optimize` 每天跑。#584 不是缺陷（余弦对全作用域算）。#524：重复的 FTS 触发器由 `admin migrate` 修。
- `loadRowsByIds` 带 scope 子句：等 embedding 期间被改到别的项目的行，不会按旧项目注入。
- **量出来的依据**（2026-12-24）：检索在留出的一半 prompt 上，有 embedding 时浪费条数 −27%、有用条数不变；没有时有用 +14%、浪费 −17%。标签是模型打的，没有人复核。私有数据在 `~/.claude/ccmem-eval/history-20261223/`，不得进仓库。
- **没做到／没证明**：没有 embedding 时检索的 CPU p95 从 53 ms 升到 77 ms（p50 持平），接受；没用最终代码重放整份历史，只对冻结库做了只读核对。
- **复现旧实验**：论文 `ccmem_paper` 用的臂在 ccmem 提交 `0bbb546`；`eval-corpus` 的旧臂最后存在于 `1f91e5b`。

### R1.2 embedding

- **embedding**：本机已切原生 ollama（`bge-m3`，1024 维，签名 `ollama:bge-m3:1024`），openai 键保留以便回滚；`list/show --json` 给 Orca 面板。
- ollama 模型保温：`embedding.ollama_keep_alive` 默认 `"30m"`，有校验。空闲超过 6 min 后 embedding p50 是 1,409 ms，热态约 330 ms。
- 写入：vec_backfill 失败后指数退避（30 s 起、封顶 1 h）。`vec-backfill` 重算向量。
- **以 openai 为 provider 时才相关的结论**：
  - **`openai_timeout_ms` 800 → 1200 已生效，Task 5 读数判"达成"**（2026-08-26）：主臂 `61/295 = 20.68%` Wilson95 `[16.45%, 25.66%]`，
  敏感性臂 `50/273 = 18.32%`；基线 `48.5% [40.3%, 56.9%]`。判据 1 零命中、判据 2 未命中（p99 nearest-rank 1610ms）、
  **判据 3「不可操作化、未执行」——任何引用都必须写出这一句，不得说"三条都没命中"**。冻结快照已入库（`docs/superpowers/plans/2026-08-10-raise-openai-timeout-snapshot-20260826.jsonl`）。
  `A` 路径 `embedMs` n=234：p50 649 / p90 948 / max 2012，`P(800<ms≤1200)=23.5%`；1200 以上截尾，不许外推。
  - `openaiConfigFrom` 的 `maxRetries: 0` 是硬编码。
  - hook embed 冷启动（spec `2026-08-10-hook-embed-cold-start.md`）：约 220 ms TLS 握手；TLS 会话恢复已排除。当时剩下的「走常驻 daemon」已由 warm hook 服务做到（R2.2，默认开）。
  - 2026-10-15 的 5 s 超时：账号无额度，每次熔断关着就多一次被拒的 embed 调用，加上本机负载。不是代码回归。现在本机用 ollama，不再相关。**被杀的 hook 不留指标行，尾部会被低估**，这一条仍成立。
- `@xenova/transformers` 已停维护（该迁 `@huggingface/transformers`，登记未做）；它的 `sharp` install script 被 npm 策略拦下，只有 transformers 嵌入需要。

### R1.3 判过、不要重开的检索方案

- **replacement（交互替代）与 applicable（按证据挑）两条线**：2026-12-18 付费评测，修好大库饱和与多行 prompt 之后，两候选仍劣于默认：hook 增益 −1.74（CI95 [−2.36, −1.12]），多行修复后 −1.48（CI95 [−2.08, −0.90]），噪声 0 → 0.12；orca-run 增益 −1.21（CI95 [−1.81, −0.57]）。**默认都不切，不再追这条线**。代码已删。
- **BM25 CJK 排序（D9 Q2）**：在 `~/.claude/ccmem-eval/and-vs-or-2026-12-02/` 包上离线评测，付费 judge 132 次 `claude -p`，工具报的 `total_cost_usd` 是 1.239761。判定 exit 3：两臂都没过「不变差」（C-order Δrelevant −0.04，C-full −0.27）。**不合入**；分支 `feat/644-r8-lexical-bm25` 已删，只在 `/Users/biran/code/skills/orca/branch-backups-20261224/` 的 bundle 里。D9 Q3（LIKE 回退加 ESCAPE）当时做了，LIKE 回退后来已删。
- **GAP 4，FTS 用 OR 还是 AND**（spec `2026-12-02-eval-corpus-pooled-model-labels-design.md`）：结论是不换成 OR。真实 case 平均 gain 0.1、95% CI [-0.13, 0.33]，丢失比例 0.33，合成离题 case 上 OR 平均多 1.9 行噪声。`2026-11-25-fts-or-relevance-gate-design.md` 的校准也没有设置达标。shadow OR 测量让 hook 每 prompt 多 p50 132 ms。这些开关后来随旧检索一起删了。
- **GAP 2，分词 AND**：离线工具只验过合成样本，没有读真实语料做质量比较，默认值没改。工具已删。
- `docs(retrieval)` #699「长 prompt 读头尾」上线时没有评测证据。
- **#694 的两个候选**：Pi 延续候选 `feature/694-task-lineage-724800` **拒合**（扩展预检可取走后来同文输入，需宿主提供请求身份）；作用域索引候选 `candidate/694-visible-scope-index` 不合（会把 hook 冻结在 v24）。
- 查过、不做：#796 的补充去重；#798 的「是否用过」不进排序分。
- cosine 循环四种写法逐位相同，都是约 11.5 ms，没有不改结果的提速。

### R1.4 「用上了没」与 trust

- **#570**（spec `2026-12-02-extraction-judged-usage-design.md` 含 Revision 1）：抽取顺带判哪些注入过的记忆被用上，模型返回 `used_memory_ids`；不加调用。没有候选时 prompt 与 schema 逐字节不变。候选是会话里送过的行，最新的在前，最多 50 条、每条前 200 字。每会话合并成 `memory_feedback` 两行 `judged_by_extraction`／`used_by_extraction`（`outcome_locked=1`、`evidence='extraction'`），缺失／null／裸数组＝没判过；feedback 总数排除这两类。「used」＝**在抽取模型看到的那几轮里用上**，不是整个会话（覆盖整会话要多一次判定调用，spec 已排除）。prompt 增量（测试实测）：1 条 +510 字符，50 条 +10,751 字符；中文字节更多（未测）。
- `ccmem admin recall-report` 只读，默认 14 天，可 `--by-agent`；<30 条已判记忆或 <5 个会话时只说数据太少（#570 #576）。2026-12-24 起它不再把抽取的记录说成「用量下限」。
- **trust**（spec `2026-12-02-trust-and-expiry-design.md`）：由 `base(source, tags)` 派生，反馈只记录、不改 trust。#566：反馈按实际渲染的 id 记。#705：不再用下一条 prompt 的措辞给上一轮打分。
- L2.5 引用检测的命中当时是 0.1%（v0.13 spec §0.5）。

---

## R2 投递与 hook 服务

### R2.1 投递（2026-12-24 起）

- **投递**（#701 #796；spec `docs/superpowers/specs/2026-12-24-session-scoped-recall-design.md`，主题行 `feat(recall): deliver each memory once…`）：不再写 `.ccmem/context-*.md`，也不再请模型去读。开局送稳定规则；每条 prompt 送它该得的记忆；压缩之后重送稳定规则加最近送过的几条。`recent_injections` 就是账本：`prompt_idx` 0 的 `window_start` 行开一个窗口，之后每条 prompt 一行（没送也写 `[]`），最近 20 条 prompt 内送过的不再送。`injection.*` 开关全部删除。
- **召回**（主题行 `fix(recall): only a person's words recall…`）：任务通知、其它会话或插件转来的消息、斜杠命令包装不再触发召回，也不占账本的一行；`metrics.jsonl` 记 `recall_skipped: not_a_person`（真实流量里已见到）。规则只有一处：`scripts/lib/transcripts/conversation.mjs` 的 `personWords`，抽取与召回共用。
- **依据**：真会话 A/B（sonnet，每臂 5 场、每场 10 题）答对：文件投递 21/50、旧 `inline_bounded` 40/50、新 45/50；均价 0.218／0.184／0.178 美元。
- **没做到**：Claude Code 回退（rewind）之后稳定规则要等下次压缩才重送。没在真会话里走到：Codex、omp、pi 的压缩后重送（Claude 的在 A/B 里走到了，隔离库）。
- `omp -p`、不带 `--plugin-dir` 的 `claude` 不加载 ccmem，这不是故障。
- `context_snapshots`／`context_write_log` 两张表与 `injection_cache.rendered_text` 列不再写，留着不删（删要不可逆迁移），每日维护会把旧行清空。
- 宿主会截断或限制 hook 输出：旧做法把稳定规则塞进 SessionStart，被 Claude Code 截到约 2 KB。现在一次投递最多 8,192 字节（`scripts/lib/delivery.mjs` 的 `DELIVERY_MAX_BYTES`，低于每个宿主的上限），放不下的整条跳过，不写半条（#744）。
- 稳定区上限 4,096 字节，其中给项目行保留 2,048（`stable-section.mjs`）；`ccmem admin diagnose --injections` 报每个项目放得下几条（2026-12-03 实测约 5,000 条可注入里放得下 9–11 条，#585）。它只报本地投递，`provider cache: unmeasured`（#701）。Linux 隔离的真 Pi 文件投递验过一次（合成端点），不证明模型使用或 provider cache。

### R2.2 hook 服务（默认开）

- **为什么**：prompt hook 每周约 3,471 次，当时 p50 807 ms，是人最常等的那一下。spec：`2026-12-09-warm-hook-service-design.md`、`2026-12-09-hook-service-concurrency-design.md`。
- **机制**（warm-hook spec §9 是 review 处置，§10 是实测）：
  - daemon 的 worker 线程监听 `<dataRoot>/hook.sock`（0600），`scripts/hook.mjs` 是薄客户端。以下几种情况原样 inline：服务不在；服务拒绝（代码树变了、cwd 不可读、root 不符）；100 ms 内没有 ready。
  - `ready`/`go` 两段握手保证一条 prompt 不会被处理两次。
  - 常驻向量索引与全表扫描逐位相同，资格每次都读库，刷新靠 TEMP 表的 SQL 差集，**无 schema 变更**。「改向量必改 `updated_at`」由 `tests/unit/vector-writes-bump-updated-at.test.mjs` 钉住。
  - 稳定区填充是 O(n)。
- **回退**：两种办法，都没有 schema 变化。
  - `~/.claude/ccmem/config.json` 里设 `"hook_service": {"enabled": false}`。客户端立即生效；daemon 重启后不再起 worker。
  - 或者回退提交：daemon 按 #581 自重启，socket 消失后 hook 自动 inline。
- daemon RSS 约 135→277 MB（常驻向量约 80 MB 加 worker）。
- 首条 prompt 预热、embed 与读取重叠、连续向量索引、stop/session_start 走服务都在 main；数字在 warm-hook spec §11–§13 与 Orca master spec §9.12。
- **acceptor 线程与准入**：准入队列＋协议 v2——`refused:busy`；按截止时间判；排队后客户端已走就跳过；ready 后没有 go 的计数；代码戳是 1 s 定时器。A6 探针：旧的单 worker 2,936 个样本里 1,367 个超过 100 ms，acceptor 是 40 个（钳制）／0 个（不钳制）。
- **尾巴的真原因**：daemon 被 launchd 默认调度钳制（PRI 20），不是「串行队列挡住 ready」（27 次拒绝里只有 1 次和正在服务的请求重叠；7 天 5,732 次 hook 里互相重叠的只有 2.42%）。所以 plist 加 `ProcessType Interactive`；daemon 拉起的 `claude -p` 子进程用 `taskpolicy -c utility` 降回 PRI 20。
- **线上结果**（acceptor 部署后 4 h、154 次 hook）：窗口拒绝 0（之前 26/60＝43%），`refused:busy` 1 次，走服务 153/154；p50 stop 157 ms、session_start 185 ms、prompt 559 ms（卡在 embedding 上）。100 ms 窗口不改。读法：`node docs/research/2026-12-09-hook-refusal-readout.mjs <metrics.jsonl 副本> <起点 ms>`。
- **embedding 之后的串行段**（concurrency spec §17）：
  - 向量索引拆成 `prepare`（refresh、列表、加载）＋打分；`prepare` 和 stale 计数在 embedding 请求在途时做，结果或错误在原位置重放。带 **epoch**（reset/hold/forget 递增）：预算超时后被遗弃的 handler 与下一请求共享索引时，过期的列表会重新准备（review 抓到的真 bug，复现见 §17.6）。索引为空或要全量重建时不提前做（快速失败的 embedding 不白付重建）。
  - 稳定区：每个缓存行的字节数只量一次（三个项目上 31→15.5、17→6.6、14→5.3 ms），边界内容 oracle（空、孤立代理、Unicode 空白）逐字节相同。
  - 指标：`retrieval_list_ms` 与 `service_vector_ahead`（不叫 `retrieval_vector_ahead`：`service_` 前缀才不撞 `hook-service.test.mjs` 的「指标行除计时与路径外相等」判据）；提前做的请求里 `retrieval_cosine_ms` 只含打分、`retrieval_db_ms` 约 0；`ccmem admin diagnose --injections` 分开统计两类，避免混合窗口里看起来像假提速。
  - bench（110 条，负载 28→34）串行段 p50 153→97 ms、p90 261→189；`ms_business` p50 315→277。`docs/research/2026-12-09-prompt-tail-readout.mjs` 只读 bench 的 `--out` 目录，不读线上指标文件。
  - **线上读过**（2026-12-25，`metrics.jsonl`；只算走服务、且 `retrieval_embed_ms` > 0 的 prompt；`ms_business` − max(embed, ahead)，p50/p90 ms）：部署前 197/469（n 311），部署后到 12-24 新投递上线 94/144（n 4,695），之后 93/147（n 176）。不是对照：第一段不到一天，还和 acceptor、launchd 调度的改动重叠。

### R2.3 用数字关掉的提速方案（重开条件在 spec）

- 延后写：回复之后的记账写入 p50 合计约 0.6 ms → 不做。重开条件：线上 p50 ≥ 20 ms（concurrency spec §17.2）。
- 项目 key 的 `git` spawn 约 39 ms（在 embedding 之前），没动，warm-hook spec §10 的理由仍成立。
- (c) 常驻词法索引、(e) 稳定区缓存：词法和稳定区读取已经和 embedding 等待重叠（57 条 prompt 上 `retrieval_ahead_ms` p50 53 ms，每条都短于 embedding），哪个都缩短不了 hook。
- 计算 worker 保持 K=1：7 天内 busy 超过 2% 或重叠超过 5% 再开。

### R2.4 预算与硬限

- `withHookSafety` 的预算只管得住异步工作；hook 大半同步，2,000 ms 预算从未开火过。**真正的外部硬限是 harness 的超时**（`hooks/hooks.json`，2026-12-25 核过：session-start 2 s、prompt-submit 5 s、stop 3 s）。
- 登记未做：Finding 13 的深层解（hook 工作切段）。
- metrics 每条 hook 带 `session_id`（#576）；`recall_skipped: not_a_person` 是正常跳过。

---

## R3 抽取与写入收敛

### R3.1 游标：每段对话只抽一次

- spec `2026-12-18-transcript-cursor-design.md`（到 Rev 8），plan `docs/superpowers/plans/2026-12-19-transcript-cursor.md`。**2026-12-19 起已上线**（迁移 025）。
- **人裁**：抽取输入只收**用户 prompt＋agent 正文**（工具调用／结果、thinking、hook 上下文、除排队 prompt 外的 attachment 一律不收）；游标不按字节设上限、不丢内容；块 16,000 字符。
- 依据（Rev4）：对话只占 transcript 字节 0.18%，每回合对话 p50 2.6K／p99 27K／最大 35K 字符，16K 一块装下 97.8% 回合。
- 结构：`session_context` 的 `target_byte/observed_byte/observed_fp/observed_tail/observed_failures/transcript_agent`；队列行 payload 只有 `{session_id}`；`ensureSummarizeQueued` 是 queued 行唯一写者；`scripts/lib/transcripts/conversation.mjs` 的 `conversationText` 是对话边界的唯一入口。至少一次投递；种子在迁移里决定；短轮次等待＋静默冲刷；块带已处理上下文前缀但不计入任何尺寸判断；行上限 4 MiB；单一 reset 规则；applied 审计不存正文。
- 排队 prompt 只存在 `attachment.queued_command`。连续失败的块会卡死会话，所以失败由任务自身计数并重排，第 3 次写 `observation_gap{chunk_failed}` 前进；重试上限 1 h，非后端错误计入游标失败。
- **没拿到回答的调用不算到内容头上**（Rev 8，主题行 `fix(summarize): a call that gave no answer no longer costs its chunk`）：没有任何回答的调用由 `claude-p.mjs` 标 `callFailed`；只有当后端在该任务入队之后答过别的调用时，才把这次失败算给这段内容。后端整体不通时只等，不扣次数。
- 登记 transcript 路径（#656 Rev7）：SessionStart/UserPromptSubmit/Stop 都经 `registerSession` 登记（规则只在 `TRANSCRIPT_PATH_ASSIGN` 一处），sweep 不排除 legacy 行。hook 写清单证明**单写者队列、幂等键、`queue_depth` 都不需要**。
- **daemon 扫尾**（Rev6，#656 #743）。为什么够：Stop 只把 `target_byte` 往大推（取 max），中间某次 Stop 因锁超时丢写，下一次会覆盖它，内容不丢；唯一缺口是会话最后一次 Stop 丢了。`summarize-queue.mjs` 的 `NEXT_TARGET_BYTE_SQL` 是 target 推进的唯一规则（Stop 与扫尾共用），`queueIfBehindTarget` 是「落后才排」的唯一判断。`sweepLostStops` 每 5 分钟最多一次：`updated_at` 在 72 h 内且静默 ≥60 min、transcript 静默 ≥60 min 且长于 target 的会话，只回读尾部找最后完整行（≤2 MiB，64 KiB 一步），期间有 hook 就让位，写审计 `summarize_stop_swept`、排队。配置 `summarize.stop_sweep.{quiet_ms,lookback_ms}`；计数在 `admin daemon status --json` 的 `extraction.stop_swept_24h`。
- **扫尾的已知代价**：静默超过 60 min 的长回合会被提前扫一次（多一次抽取调用，不丢不重）；宿主在最后 Stop 后追加非对话行时，每个结束的会话会被扫一次，但任务以 `empty_range` 结束、不调模型。
- 上线读回一例：一次调用 30 s、0.196 USD（工具报数）；旧尾窗每次约 0.015–0.074 USD，但每回合可能多次。回滚见 025 迁移头注释（优先用备份恢复；那份备份已被轮换掉）。
- claude-mem 对照：没有同类游标；指纹防改写与 I6 相同；值得借的只有自产内容标记剥离（已含在 #746）；密钥脱敏可后做；MCP 渐进披露、`.zst` 解码、观察类型现在不值得。
- 无 transcript 不入队，坏输入记 `skipped`（#496，`skipped_24h`）；`admin daemon status` 有「newest extracted memory」行。人工跑：`admin cron run summarize_pending --session <id>`（#447）。`summarize_pending` 写判定失败只记错误类与 SQLite 码，不把已保存的记忆当任务失败（#635）。`daemon.wake` 首次 +30 s，`daemon.wake.now` 立即（#475）。
- 记忆带 `session_id`／`transcript_path` 溯源（#446 P0，迁移 020）；存量行 NULL，audit 回填归人。

### R3.2 写入收敛（converge）

- spec `2026-12-18-write-time-convergence-design.md`、`2026-12-24-batched-extraction-design.md`。起因实测：30 天 +209 条／天、抽取 1,710 USD、审计 519 USD，约 34% 新行并非新主张。
- **会话内替换**（主题行 `feat(converge): in one session the later statement replaces the earlier one`）：`converge.mode` 默认由 `shadow` 改为 `apply`。模型指出某条纠正了本会话先前抽取的一条时，同一事务写新退旧；以前这种新条目多半被去重当成重复丢掉（五天 744 条合格替换里丢了 641 条）。只动本会话自动抽取、未置顶、内容没变、寿命不长于新条目的行；规则仍是规则。查：`ccmem audit list --action memory_replaced`（`by: converge`）；撤：`ccmem revert <旧 id>`（旧条恢复，新条留着，要手动 `forget`）；停：`config.json` 设 `converge.mode: "shadow"`。跨会话自动替换没做。**上线后首批真实数据**（2026-12-24 上午）：16 条替换逐对读过，没有丢掉仍成立的内容；同期新写 11 条、重述 1 条、去重跳过 3 条。`claude ENOENT` 是 CLI 自更新的瞬间，两次都由重试补上，没丢会话，不用改。
- 校验（S1 起）：只有经过校验的 `same_as` 会抑制插入，抑制时写 `memory_restated` 审计。校验包括：目标在 shown set 中、相似度不低于下限、目标的作用域和生命周期覆盖新条目、事务内摘要复核；注入通道只按 dedup 级判定。每个条目都写一条 `converge_shadow` 审计，带最近邻的 cosine/Jaccard（供 Q5 的直方图）。Q4 的指令文件剥离在所有模式下都生效；`off` 其余等于收敛前的行为。
- 人裁：spec §10 Q1、Q2 接受；Q3（0.85 档存量付费计划）当时不授权；Q5 等近邻余弦直方图再定。**没做**：S3–S5 里的 backstop/triage、存量计划；跨会话自动替换。
- **攒批没上线**：spec `2026-12-24-batched-extraction-design.md` §10。一小时攒一批的调用少一半以上，但一次只写差不多同样多的条目：没有对应内容的占 18–25%，两次照旧抽取之间的噪声是 7–13%。代码留在分支 `work/2026-12-24-batch-extraction`（工作树已删）；分支末笔是看过结果后才加的提示词，条数多七成，**只算线索，不算验收**。重开要换新的会话片段、事先定好方案、另批预算。
- **付费**：工具报数 10.82 美元，超出自定的 10 美元上限 0.82（后几臂开跑前没核余额）。私有产物在 `~/.claude/ccmem-eval/2026-12-24-batch-replay/`，内含真实对话，不得进仓库。
- **观察周**：`shadow` 五天的基线存在 `~/.claude/ccmem-eval/2026-12-24-s1-baseline/`。替换从 2026-12-24 起生效，#698 改为 **12-31 以后**读；#742／#743 的抽取节奏没变，仍按 12-26。看三个数：替换条数、被撤回的替换、同会话近似条目是否变少。
- 去重（#567）：候选＝最近 N ∪ FTS OR ∪ 余弦近邻。`save --replaces` 可人工指定。限时记忆的 `expires_in_days` 由模型给出并保留（#568）。
- **记忆存正文**：模型把记忆包成 JSON 字符串返回时，写入前先拆开，拆不开照原样存。存量已拆开 1,336 条，只剩 1370 号按设计保留；修复前备份是 `global.db.bak.1798085502322`（2026-12-25 还在）。
- **质量闸**：`path_list` 已删，纯路径罗列由 `too_specific`（路径占一半以上）拒；被拒过的旧内容不追回。
- 归因（#576）：唯一的 INSERT 让派生记忆继承父记忆一致的 agent；新行归因 100%，存量 12,691 行无 `session_id`、没有 transcript 路径，无从回填（保持 unknown）。

### R3.3 花费与超时

- 现行配置（2026-12-25 核过 `config.default.json`）：`transcript_excerpt_max` 16000、`claude_p_timeout_per_task.summarize_pending` 180000。旧的「cap 120 s、取窗 4,000 字符」及为它登记的重开条件（含「8000 档」）已被游标取代。
- 仍成立：墙钟由**输出 token** 单独决定（r≈0.94–0.97），而输出 token 就是记忆本身 ⇒ **「消灭超时」这个目标是错的**，任何稳定压到 60 s 以下的做法都是靠少抽。
- 已否决：schema 加 `maxItems`、pin `--model`、`--effort low`（按有效条数是亏的）、`--disable-slash-commands`、debounce（在 tradeoff 曲线上，不免费）。
- **后台调用隔离**（`fix(llm): run every claude -p call isolated from the interactive setup`）：以前每次后台调用都继承交互环境（CLAUDE.md、技能、插件、hook、MCP），每次约 361K token 缓存创建；30 天 summarize 约 1,793 USD、矛盾审计 519 USD、周综合 70 USD。`scripts/daemon/backends/claude.mjs` 的 `ISOLATION_ARGS`：`--safe-mode --strict-mcp-config --no-session-persistence --tools "" --system-prompt <短提示>`；评测 judge 共用。`--safe-mode` 实测仍保留认证、模型选择和 settings `env`（provider 切换照常）；`--bare` 需 API key，OAuth 下不能用。`llm.claude_p_extra_args_per_task` 按 taskType 追加，默认空；注入点 8 个调用方共用，不要改默认值来调一个任务。
- **人裁**：后台模型不钉死、跟随当前 provider（人时而用 Claude 订阅、时而用 magpie 等，都靠 `~/.claude/settings.json` 的 `env`）。
- cost 行遥测：`timeout_ms`、`stdout_chars`、`monotonic_ms` 可机械区分真撞顶／挂起／睡眠饿死。⚠️ **`stdout_chars` 在 json 路径上恒为 0**，别拿它估被砍调用烧掉的输出。
- 2026-12-18 凌晨 21 次 120 s 超时是外部 CLI/API 延迟（同窗成功调用 p50 50–100 s），不是输入过大。`claude ENOENT` 或退出码 126/127 是 CLI 自更新的瞬间，重试会补上。
- 花费签名：2026-09-06 从 20 次真实调用拟合的单价 cache_creation 10.00 / cache_read 0.50 / output 25.00 $/Mtok（残差 0%），花费是 `(cacheCr, cacheRd, out_tok)` 的线性函数，可按两份代码各自预测；**价格会变，用前重拟合**。

---

## R4 记忆的寿命：忘记、恢复、替换、过期、周综合

- **`forget` 是归档，不是删除**（人裁原话「forget 同意改成归档」）：设 `decay_status='archived'`＋`updated_at`，写审计 `forget`（含 `previous_decay_status`），重建注入缓存。检索、注入缓存、export 只读 `active`/`probation`。不写 trash 文件（归档行就是备份）。**代码里没有任何地方硬删归档行**，所以归档行永久保留。规格更正在 `docs/ccmem-v0.1-spec.md` 附录 F。
- **`ccmem unarchive <id>`** 能恢复任何归档：从隔离区来的回隔离区，试用期的回试用期；过期日期清掉并记成「人恢复的」，不会再被自动归档。不是归档状态 exit 64，找不到 exit 2；`orca_correction_*` 由 Orca 管，不在这里恢复；被替换掉的还要再用 `ccmem revert`。
- id 严格解析：`scripts/lib/memory-id.mjs` 的 `parseMemoryId` 只收 `123`／`m123`，坏 id 在开库前 exit 64（原来 `forget 1abc` 会忘掉 #1）。
- **替换**（spec `2026-12-02-fact-supersession-design.md`）：唯一写入方 `supersede.mjs`；同作用域，或全局替项目；项目行不能替全局行。`save --replaces` 预检，`ccmem revert <旧 id>` 可撤。`resurrect --contradictions` 的 keep_a/keep_b 是替代（可 revert），不是归档；merge 分支不写 `superseded_by`。
- **周矛盾审计与 auto-resolve 已退役**（`feat(daemon): retire the weekly contradiction audit and its auto-resolve (#698)`；2,735 条告警没有一条被确认）。`contradiction_alerts` 表保留、到期自清；原定「S2 时再定」这张表，S2（会话内替换）已上线，表的去留没有新裁决；存量告警仍可用 `resurrect --contradictions` 处理。因此「GAP 1 切 apply」这件待办作废，判定脚本 `supersession-verdict.mjs` 已不在仓库。
  - 审计时期留下的事实：整轮真实对数 739,608，约 24,654 次调用；命中率在余弦 0.70–0.90 基本持平 ⇒ 提阈值会按比例丢矛盾。30 天内 17,464 条活跃行的 `updated_at` 全被 revalidation 改过 ⇒ **水位别按 `updated_at` 定**，要按 id。
  - W48 的同步配对阶段把 daemon 卡住约 1 h，180 s 超时晚 53–61 min 才触发。长循环要隔一段让出事件循环。
- **过期判定**（#799；怎么撤见 `docs/operations.md` 的 Undo an automatic archive）：标记过期与之后的归档（原文写 14 天；2026-12-25 核过代码与 `docs/operations.md`，`adaptive_decay.candidate_expire_archive_days` 默认是 30 天）各写一条带批次的审计行，`ccmem revert --batch <审计号>` 可整批撤回，撤回的记忆不再被自动标记。2026-12-20 标记的 35 行早于这条记录，不能整批撤。#795 里那条从不触发的半衰期规则也在这一轮删了。
- **time-bound 到期**（spec `2026-12-02-trust-and-expiry-design.md`，迁移 023）：没写日期的按 `created_at + expiry.time_bound_default_days(30)` 到期，可撤回。
- **周综合 #761**（spec `2026-12-21-weekly-synthesis-cluster-commit-design.md`）：周综合不是已退役的周矛盾审计。严格旧库只让 `consolidated` 存 `parent_ids`；`rule`／降级输出在审计保留来源并据此判断 `origin_agent`。模型、改写和 embedding 在事务外；单簇去重、写入、成功审计和受影响的注入缓存同事务提交，失败的簇不留下半写，周汇总记部分失败且不结清失败租约。**精确同租约重放仍缺有界簇清单／回执。** 验收方式见 `handoff.md` §5.0。
- **综合版本化**（迁移 022，spec `2026-11-28-weekly-synthesis-reversible-versions.md`）：`version/root_id/parent_id/superseded_by`；`ccmem revert <id>` 只还原最近一次合并；此前已原地覆盖的 66 次原文已丢。
- 2026-12-25 上线的「额度用完后只补做剩下的」是另一件事：剩下的清单放在重试任务的 payload 里，不碰下面这五项前提（spec `2026-12-25-weekly-synthesis-quota-retry-design.md`）。
- **GAP 3（无 LLM 合成落库／断点续做）只有设计**（`2026-12-03-gap3-weekly-synthesis-resume-design.md`，末尾有五项前提）：先证明 daemon 锁原子接管、排队调用 fencing 和同进程忙库结算；再定父响应／应用游标、缺失或回滚的未知状态、embedding 签名。不是合成重试实现，未定迁移；**不要直接把错误抛回 daemon 重付成功的调用**。原重试／修表混合分支 `fix/635-judgment-write-synthesis-retry` 不合入。逐簇、二次调用、应用游标需要可恢复断点；按 lease 隔离，恢复重核适用作用域。
- 周汇总遇额度用完记 `weekly_synthesis_cluster_failed` 跳过、不重试（登记，2026-10-17）。

---

## R5 daemon 与后台模型

### R5.1 锁、启停、接管

- `acquireDaemonLock` 读锁行＋接管在同一 `BEGIN IMMEDIATE`，接管 UPDATE 条件于刚读的行并核 affected-rows；每次获取铸新 epoch（`config_kv.daemon_owner_epoch`，无迁移）；心跳／释放按 epoch 条件。未托管 stop 只按同一次读取的凭据（PID、主机、获取时间、epoch）删锁行与 epoch key，后继持有时回 refused；锁写与 launchd/detached 入口都走获取凭据（`scripts/daemon/lock.mjs`、`main.mjs`）。
- `scripts/daemon/owned-write.mjs` 的 `consumeOwnedWrite` 在同一写事务内验 data root（realpath）与 epoch；生产里没有调用方（2026-12-25 核过，只有 `lifecycle-replica.mjs` 用）。#656 的 slice 2（spool intake、单写者）已由游标 Rev7 判定不需要，见 R3.1。以后若新增生产 writer，先证排他；围栏须在消费事务里同时核锁行存在、凭据一致与心跳新鲜。旧设计在 Orca `docs/superpowers/specs/2026-12-04-ccmem-durable-intake-design.md`。
- #460：`stop`／`restart` 在锁行是别的主机、别的进程或 plist 的数据根不同时拒绝，不发信号。
- `start`／`restart` 以 `launchctl print` 里的 pid 是否等于锁持有者为准，不一致就报 `started_unmanaged`。
- 库忙（`error.errcode` 5／261／517，`isDatabaseBusy`）不再让 daemon 退出：任务留 `queued`，下一轮再来。
- #396：install／restart 先 `stat` 程序路径，plist 带 `ThrottleInterval 60`，`crash-guard` 1 h 内第 11 次启动拒绝。
- 日志轮转是 `admin daemon rotate-log`，不自动轮转（日志是人的数据）。
- `daemon_lock.holder_pid` 是 `NOT NULL` ⇒ `pid=null` 只能是读到「行不存在」。要和 pid 一起报的地方用 `isLockRowAlive(自己已读到的行)`。
- `restartDaemon` 未导出，只能经 `cmdAdminDaemon(db,{verb})`。launchd 的 stop 路径不 `waitFor`。

### R5.2 代码变了自己重启、自己迁移

- #581（spec `2026-11-30-daemon-code-freshness-design.md`）：代码戳覆盖 daemon 加载的全部文件，连续 2 min 不变或 current 切换才重启；`daemon.self_restart_on_code_change: false` 关。
- daemon 自己应用待迁移（spec `2026-12-20-daemon-applies-migrations-design.md` rev3）：代码稳定 120 s 或 current 切换就重启，新 daemon 拿锁前在一个事务里备份＋迁移＋写 `schema_migrated` audit；迁移本身失败记 `<dataRoot>/daemon-migration.json`，同一代码不重试。补救文字只在 `db.mjs` 的 `MIGRATION_REMEDY`。人工 `admin migrate` 只在没有 daemon 时用。
- 旧 daemon 带着拒绝重启的 guard：从 2026-12-20 那一版之前升级的机器要跑一次 `ccmem admin daemon restart`。
- 约束漂移由 daemon 启动时自动修复，见 R7.3。

### R5.3 plist

- 只有 `admin daemon install` 取并规范化当前环境。status/restart 以现装 plist 为准；换 nvm Node、PATH、凭据或端点用 install，没动过的手改值不会被 restart 恢复。留存的绝对命令不把被过滤的目录塞回 PATH；探针按发布的实际 PATH 解析。原子替换失败只在旧 plist 字节、文件身份、数据根仍匹配时恢复旧 job。无 sidecar。（spec `2026-08-02-finding10-plist-drift-design.md`，#627/#633/#642）
- **「漂移检测误报」不是检测 bug**：spec §五 把 `status` 定义为**报警轴**——自由变 key（`PATH`、`CCMEM_CLAUDE_P_COMMAND` 等）与模板（`ProgramArguments`）的差异按设计判 `in_sync`、只单列在 `benign_changed`／`template_changed`；stderr 打 key 名、不打值。`renderPlist()` 用**调用者 shell 的环境**，换个 shell 列表会变；`plist=differs: PATH` 在非 nvm shell 里看到不是漂移。
- `restart` 在四道闸门全过时自动重写 plist，指向类 key 的改动会被拦（通常是 G1），返回 3。G4 会真的 spawn `claude -p --help`（`G4` = 跑完了说不支持，`G4_INDETERMINATE` = 根本没跑成）；不因单纯 PATH 变化放过已证实的退化。
- 重写时沿用已装的 `CCMEM_CLAUDE_P_COMMAND`（cmux 的 `claude` 是会话级 shim）。#625：install 以安装 shell PATH 上第一个 nvm 版本目录为准；幂等、跨 nvm 升级。
- `install` 会把 shell 里非空的 `ANTHROPIC_*` 复制进 plist ⇒ 装之前先 unset 不想带进去的。restart 以现装 plist 为准，不再需要自己拼环境。刚重启几秒内 status 可能报 `code-changed`，半分钟后复查。
- `launchctl getenv CCMEM_CONFIG_PATH` 有值（默认路径，无害，但改道 data root 的跑都要 `env -u`）。
- provider API key 不进 daemon 环境白名单（`renderPlist()` 唯一求值点）。

### R5.4 任务、失败、切后端

- **`tasks.outcome`**（迁移 027；设计 `2026-12-23-cli-command-table-and-task-outcome-design.md` Part B）：任务怎么结束由结算它的那个进程写一次（`scripts/lib/task-outcome.mjs`），健康、cron、日汇总都读这一列，不从 `error_excerpt` 的文字猜。后端没回答且已排好重试的记 `backend_retry`，不计失败（#782，daemon status 有 `backend_retry_24h`）；重试与结算在同一事务。旧行按旧规则回填，与旧分类器在真库副本 19,326 行上 0 差异。生产里见过一次 `backend_retry`（2026-12-25 00:02，`summarize_pending`）。
- **失败切后端**（spec `2026-12-02-unhealthy-backend-failover-design.md` 含 Revision 1/2）：spawn 失败标 `backendUnavailable`（退出码 126/127 也算），重试不计 attempts，退避 1 min 起翻倍、封顶 1 h；首选后端非额度连续失败 ≥3 且最近一次 <30 min 即「down」，转给 `backend_order` 里下一个可用后端，每 30 min 探测一次；带 retry-after 的短 429 不计；`daemon status`／`admin llm status` 有 `llm failover` 行；`llm.failover_on_unhealthy: false` 关。超时单列、成功清零（#445）。
- 后台 LLM 可选 Claude／Codex／OMP，**额度用完先问人**（`ccmem admin llm status|approve|reject`）。没有 retryAfter 的额度错误会让任务永久失败（潜在；真实额度错误都带），接受。codex 失败摘录读 stdout 的 `turn.failed.error.message`（#448）；codex 默认不传 `-m`（#459）。
- 所有任务类型的跳过都由一个 `settleSkipped` 结算；旧 CHECK 库的保留标记与 SQL 判定只在 `task-runs.mjs`（#750）。#613：失败 lease 冷却 1 h 同周期只重领一次，lease 按 `started_at` 30 天裁。
- #507：每日维护裁 tasks（失败 30 d／成功 90 d）与运维噪声审计（`retention.*`，不自动 VACUUM）。登记未做：`tasks` 的 `skipped` 行不裁；`audit_log` 无 `ts/action` 索引（2026-12-25 核过迁移文件，仍没有）。
- **#507 历史日报不回算**（2026-12-12）：`6f2e2e0` 修的是新生成日报的口径；`writeMetricsDailyRollup` 只写昨天的 UTC 日，行里存四项汇总和值的写入时间，`metrics_rollup_written` 只记 `day_key`，都不记任务类型明细或计算口径。`pruneTasks` 可能在日报过期前就删掉生成该行的失败任务（默认 30 天与 90 天）；剩余任务与汇总不一致也不能证明原汇总有误。隔离反例：取 `6f2e2e0^` 的 writer，分别只喂一条失败的 `vec_backfill` / `summarize_pending`，用现行 `pruneTasks` 裁掉源行；整条日报、审计行、空任务表均一致，但用 `2dfb447` 的 writer 在完全任务输入上重算，前者应排除、后者应保留。因此不按日期、异常值或残存任务猜测，也不改诊断数值：`getMetricsDiagnostics` 仍直接汇总窗口内的日报，旧行在窗口内就可能影响 LLM 指标；没有完整源任务证据的旧日报保留到自然过期。
  2026-12-26 更正：日报已停写停读（#814，spec `2026-12-26-stats-on-read-design.md`），`--metrics` 查询时现算；旧表和旧行留着，等下次有迁移时再删。
- `task_runs` 只由有租约的任务写 ⇒ **`revalidation_audit` 永远没有行**，它的状态只在 `audit_log`（主键列 `affected_ids`）。手工触发后台任务走 `admin/cron.mjs` 的 `MANUAL_RUN_TYPES`，别自己写 SQL 入队。
- mode 为 `off` 时 `mainLoop` 在 `scheduleCronTasks` 前就 `continue`；`mainLoop` 空闲睡 300 s／活跃 30 s，wake 文件能打断。
- `cron list --issues` 列 24 h 内失败任务；`diagnose` 的 `failures_24h` 统计所有 `_error`/`_failed` audit（#635）。`stats` 的告警行写 "a record, not a to-do"。

### R5.5 诊断入口

- `admin diagnose` 按 agent 报 24 h 注入数、「磁盘会话数 vs ccmem 见到的会话数」；对「有会话、零 prompt hook」的 agent 报 WARN（exit 0）；记录的 node 不在了报 FAIL（exit 1）并给修法。#559 codex 子会话与续写单列；#452 codex 请求关闭 hook 单列（Orca 派发的会话计入，已知噪声）。
- `admin db-stats` 只读：每表行数与字节、WAL、最多的审计动作、相邻备份（逻辑字节、旁车、不可测项），不认领不清理。
- `--retrieval`／`--feedback`／`--cost`／`--migrations` 分开运行。`CCMEM_DEBUG=1` 打栈。
- `stats` 的 `countNeverInjected` 先算一次「注入过的 id 集合」：真库 60 秒以上没跑完 → 128–190 ms。

---

## R6 安装、发布与 CLI

### R6.1 一条链：所有安装面都经过 `<dataRoot>/current`

- 只保留一种安装模式。开发机 `current → 本仓主检出`，`git pull` 照样生效。`release use/rollback` = `current`/`previous` 两链原子 rename；先查 `surfacesOutside`，切过去还有面跑别的树就拒绝并给命令；daemon `via_current:false` 无 `--restart` 时拒绝；`--restart` 校验 daemon 实际加载的 root。数据根**不搬**（`~/.ccmem` 与 `$HOME` 下 `<cwd>/.ccmem` 撞名）；默认路径收敛到 `scripts/lib/paths.mjs`。spec `2026-12-18-current-link-install-design.md`。
  - `bin/ccmem` 经**符号链接**调用（PATH 链接、npm link、Orca 的 `ORCA_CCMEM_BIN`）时 exec `<dataRoot>/current` 指向的那份（按真实路径 exec，不会二次跟随；current 的 `bin/ccmem` 是软链则不跟，防循环）；**按路径直接调用就跑那一份**（试 worktree 用 `<worktree>/bin/ccmem`）。默认数据根与 `paths.mjs` 的 `defaultDataRoot()` 由测试钉在一起；测试模式下只跟随显式 `CCMEM_DATA_ROOT`；空 HOME／空数据根不跟随；current 无可执行 bin 时 stderr 说一行再跑自己。函数行 `CCMEM_LAUNCHER_FOLLOWS_CURRENT=1` 同时是 status 读的标记。
  - `release status`：链接末端是会跟随的启动器、且 current 可运行时报 `through-current`（`via its launcher`），并打印启动器路径。
  - `install claude` 先确保 current，再每个链接各自检查、各自写；写不了的那个报错（带 `sudo ln -sfn` 写法），另一个照写，最后 exit 1。末端是跟随启动器的 bin 链接视为已就绪，不改写。全新机器（PATH 上没有 ccmem）默认链接放 `/usr/local/bin`、`~/.local/bin` 中第一个在 PATH 上且可写的。`ccmem install`（无参数）先确保 current 一次，再跑完所有计划项，最后汇总失败（`failed: … ; the others ran`）。
  - `release build` 的源：经 PATH 调用时取启动器跟随前所在的树（`CCMEM_INVOKED_ROOT`，cli 启动即从环境里删掉，不遗传给子进程）；源在 releases 目录里则拒绝（`release-build-source-is-a-release`）。否则 `git pull && ccmem admin release build` 会把已装的 release 重打一遍。
- 启动器多一跳约 +14 ms（经 PATH 跟随中位 123 ms 对直接 108 ms，各 10 次，负载 12–16）。
- 不带参数的 `ccmem install` 读 `readSurfaces`，对不经过 `current` 的面（direct／dangling／stale marketplace）按 claude → daemon → codex → omp → pi 依次各跑一次对应安装（每次是独立 CLI 调用，检查、备份、输出与单独跑完全一样）；没装的面不动。面 → 安装只在 `surfaces.mjs` 的 `TARGET_OF` 一张表。
- `release status` 有 `marketplace` 行；`install claude` 只删「名叫 ccmem、directory 源、目录已不存在」的条目，先备份再原子替换。
- 为什么不需要 sudo 了：两台机器的 `/usr/local/bin` 都归 root，旧流程一个 root 链接卡住六个面。**没验过：真 launchd 安装。**
- hook 记的 node（#625）：依次取 `CCMEM_INSTALL_NODE_PATH`（显式的不探测）、daemon 的候选 node（探 node:sqlite＋FTS5）、当前 node。

### R6.2 发布制品

- （12-12～12-17，主路径后来换成 current 单链，v1 逐面改写与 `.next` 已删）制品发布 stage＋claim＋rename，`show --verify`/`use` 共用校验；`release inspect` 只读分报完整性、选择、磁盘入口、未知运行身份；首次写入前预检；重试已选中的 B 保留回退边。**未证**：受管 intent 统一恢复、实际 loaded argv/route/ready、迟到 supervisor、旧入口排他。
- **#593**：stash `candidate #593 startup refusal receipt — not qualified, do not ship` 原样，独立复审拒发布（不能绑定启动尝试、非原子写）。2026-12-25 还在 stash 里。

### R6.3 CLI

- **命令表**（spec `2026-12-23-cli-command-table-and-task-outcome-design.md` Part A，更正 C-A1–C-A8）：`scripts/lib/cli/registry.mjs` 一张表写明每条命令收什么、帮助怎么说、怎么开库、跑哪个函数；`scripts/cli.mjs` 只剩分发。加命令只加一项，`cli-registry-walk.test.mjs` 会自动用坏参数和 `--help` 走一遍。用户可见：未知、重复、多余、缺少的参数一律 exit 64 且不开库；`show --json` 找不到时 exit 2（以前 exit 0 加 `memory: null`）；`--json` 下的拒绝也在 stdout 给 `{status,error}`。Orca 依赖的调用形状由 `cli-contracts.test.mjs` 钉住，改之前先看它。
- `retrieval-check` 的坏 `--corpus`、`--k` 具名拒绝，且先于开库（#783）。任意位置的 help flag 只打印用法（#615）。意外错误是一行 ccmem 加 diagnose 提示（#525）。读者先关管道时静默结束，只覆盖 `scripts/cli.mjs`，**hook 与 daemon 未处理**。
- CLI 只读视图用 SQLite 只读连接：原来 `stats` 等会经 `maybeRunTier15` 写 `task_runs`，读写连接关闭时还会把 WAL checkpoint 进 `global.db`。

---

## R7 迁移、备份与旧库

### R7.1 迁移怎么走

- daemon 加载的 `scripts/migrations/` 也在代码戳里。
- 现行：daemon 自己应用待迁移（R5.2），人工 `admin migrate` 只在没有 daemon 时用（`admin daemon stop` → `admin migrate` → `admin daemon start`）。仓库里最新是 027（2026-12-25 核过文件）。
- `admin migrate --dry-run [--json]`（#754）打印 from、to、待跑的迁移文件、是否先备份（库里有数据才备份），用的是 `admin migrate` 和 daemon 共用的 `pendingMigrations`（只读连接），什么都不写；其它参数 rc 64。
- **待迁移时 hook 只读照常注入**（#593，spec `2026-12-03-read-on-pending-migration-design.md`）：待执行迁移全部是「加表／加列／建索引」（引号感知词法器＋白名单，代码判，失败即非加法）时，SessionStart／UserPromptSubmit 用只读连接注入、跳过所有写、告诉人「只读、本会话不保存」；非加法照旧「记忆已关」。代价：空闲时每个 hook 多约 6–11 ms（负载 ~200 下，在噪声内）。CLI 只读视图不要求加法。已发布迁移里 016–020、022、023、026、027 是加法，015、021、024、025 不是（2026-12-25 用 `isAdditiveMigration` 逐个跑过）。
- **为什么 hook 从不迁移**：`openDb()` 曾在 hook 里对 1.73 GB 库做 `VACUUM INTO`（12 s，超 hook 时限），留下 226 个 `.partial`（131 GB，已删）。
- 不要在 Orca `test:full` 跑到一半时做生产迁移（Rule 17 守卫会假红 19 个套件）。合入带迁移的 main 会触发 daemon 自动迁移，同样算。
- 行首 `ADD COLUMN` 列已存在即跳过、020 索引 `IF NOT EXISTS`（#454）；017/018 的 `CREATE` 也已改成 `IF NOT EXISTS`（失败形状是「版本 16 但已有 017/018 的表」的库；直接改已发布迁移，循 `ca68827` 先例）。
- 各迁移：017 `origin_agent`、018 `orca_run_outcomes`、020 溯源、021 task 历史 `reclaimed_ms`、022 综合版本化、023 显式到期与归因、024 pi 归因（加列-拷贝-删列-改名，先删 FTS 触发器再按 `db.mjs` 重建）、025 游标、026 两个索引 `idx_tasks_dispatch`／`idx_feedback_session`（只加不改）、027 `tasks.outcome`。017、025、026、027 的回滚写法在各自 SQL 文件头。
- **027 的回滚不要用迁移前的备份整库还原**（会丢之后存的记忆）；步骤在 `027_task_outcome.sql` 文件头。
- 多进程同时冷启动**全新空库**会撞并发 migration（`duplicate column name`）；套件先串行建库撞不到。未修、未立项（2026-12-25 读码仍在：空库不走 `BEGIN IMMEDIATE` 那条路，走不加锁的旧迁移路径；没有复现）。

### R7.2 备份

- ccmem 自己只写 `global.db.bak.<ms>` 一种名字，任何生产者一起按 `migration_backup.max_keep`（默认 2）轮换，连同 -wal/-shm。`admin store backup` 用 `VACUUM INTO`，不覆盖已有文件。
- 非数字名的备份是人手工 `cp` 的，ccmem 不为它没创建的文件提供删除命令，`admin db-stats` 单列（#662，建议「决定不改」，转测试者）。
- 迁移备份 WAL 安全：`VACUUM INTO`、校验、原子发布、只轮换有效备份。12-23 的 027 是 daemon 在真实库上自动做的，核对过完整性与记忆条数。
- 因此正文里点名的旧备份大多已被轮换掉。2026-12-25 只剩 `global.db.bak.1798048158278`（12-24 新投递上线前）与 `global.db.bak.1798085502322`（拆 JSON 前）。

### R7.3 旧库形状的修复（#635/#661/#693/#752）

- spec `2026-12-12-repair-legacy-schema-design.md`、`2026-12-19-daemon-schema-repair-design.md`（到 rev4）。
- `admin diagnose --migrations` 以真正只读连接比较当前库 `memory_feedback`／`tasks` 与随版本迁移所建表；待迁移不比对；不是全库检查，不自动修表。诊断带 `indexes: {missing, extra, changed}`。
- daemon 启动时自动修约束漂移：拿锁后修、marker 在备份前写、同一 plan id 最多一份备份、不做 rehearsal、任何异常不阻止 daemon 起来（315 MB 合成库 2.1–3.2 s）。
- #635/#661 rev3：一个谓词 `convergibleLayout`（`feedback-schema.mjs`）同时管修复闸门与诊断；同名同序同精确类型的列收敛 NOT NULL/DEFAULT，收紧列里的 NULL 按 shipped 字面量默认值填（整数按 BigInt 绑），记进 plan 与 audit 的 `fills`；shipped 无默认值则备份前拒绝。
- #752 rev4：重建时索引一律收敛到 shipped 定义；规则只在 `feedback-schema.mjs`（`tableIndexes`／`indexDifference`／`indexBlocker`），只在 shipped 唯一索引缺失或改动（`unique_index_<表>`）、或 shipped 索引名被别的表占用（`index_name_<表>`）时于备份前拒绝；两表各自预检，被拒的写进 audit 的 `refused`。诊断带 `indexes: {missing, extra, changed}`。
- `repair-legacy-schema` 跟随最新迁移版本，不钉死版本；只修精确识别的旧表，单事务内备份、演练、校验后提交。健康统计把旧 `failed` surrogate 归 skipped。
- 测试者有自建形状的库：先备份、找维护者修；仍需完整脱敏 DDL 才能判，**不放宽修复准入**。

---

## R8 评测与裁决

### R8.1 数据与工具在哪

- `scripts/analysis/history-eval.mjs`（AGENTS.md Rule 13 有它的读写登记）：从真实历史冻结、重放、判分。包在 `~/.claude/ccmem-eval/`（0700/0600，**含真实对话，不得进仓库**）：`history-20261223/`（12-24 排序）、`2026-12-24-batch-replay/`、`2026-12-24-s1-baseline/`、`hook-20261218/`、`orca-run-20261218/`、`and-vs-or-2026-12-02/` 等，2026-12-25 都在。
- `ccmem eval replay --bundle <合成 json>`：隔离、离线的合成词面重放。`scripts/analysis/lifecycle-fixture.mjs`（`ccmem-lifecycle-fixture-v1`，owner-fenced 事务从空副本写 A→B、撤回成新版本）。它们都是合成证据，不是生产 writer、认证来源或 v1 乱序修复。
- `scripts/acceptance/memory-consumer-pair.mjs` 做真实 CLI＋Orca 包配对。`scripts/analysis/retrieval-eval.mjs` 插入时不带 `lastTouchedAt`（登记未修，2026-12-25 核过仍是）。
- 若以后用 `orca-run-20261218` 评 run 记忆，先给 orca-goal 换 worker 视角的 rubric（Orca spec `2026-12-19-run-bundle-task-knowledge-design.md` R4，未实现）。当时 Orca 默认每任务约 8 行无关（精度 0.16）。
- 论文 `ccmem_paper` 用的臂在 ccmem 提交 `0bbb546`。

### R8.2 裁决一览

| 题目 | 结论 | 详见 |
|---|---|---|
| replacement／applicable | 劣于默认，不再追 | R1.3 |
| BM25 CJK 排序 | 两臂都没过「不变差」，不合入 | R1.3 |
| FTS 用 OR | 不换 | R1.3 |
| 新投递（直接进对话） | 45/50，胜过旧两种，已上线 | R2.1 |
| 没有向量时的词面权重 | 改；有向量时不要搬 | R1.1 |
| 攒批抽取 | 没过付费对照，没上线 | R3.2 |
| 会话内替换 | 已上线（`converge.mode: apply`） | R3.2 |
| 周矛盾审计 | 退役 | R4 |
| `openai_timeout_ms` 1200 | 达成；判据 3 未执行 | R1.2 |

### R8.3 量的方法（换版本也不变）

1. **hook 一直在直接测自己的 embed 截尾率**：`metrics.jsonl` 每行 `prompt_submit` 的 `retrieval_path`（`A`／`B-fail`／`B-circuit`／`B-off`）。
   分母 = (`A` − 缓存命中 `retrieval_embed_ms===0`) + `B-fail`。**要尺子之前先 grep 现有数据的字段名**（曾为此白造一整套探针）。
2. **探针不能代表 hook**：daemon 常驻（热连接）vs hook 每 prompt 新进程，embedding 冷／热差约 **1.7×**（COLD p50 546 / WARM p50 322），
   差值几乎全在 TLS 握手（162–242ms）。跨进程比较延迟先问"两边都是新进程吗"。文本长度（≤2000 字符）几乎不影响延迟。
3. **`metrics.jsonl` 是全局文件、行不带项目归属**；本机常有别的仓库（尤其 ccloop）在跑测试、Claude Code 自己也会升级 ⇒ **外来负载是常态**。
   `load_1m` 分不开跑批与环境（只作协变量，不许当过滤判据）；**不要再找"更好的协变量"、不要换机器**（已否决）。
4. **分位数对比不可作判据**（v0.14 坐实，别复活）；**"0 fail" 不是基线**；**写进文档的计数必须来自单一冻结快照、带日期、带测量命令**。
5. **生产里是常量的量不含该变量的信息**；**花钱造对照前先查这个变量在生产里有没有已经变过**（变过就有免费、但通常是脏的对照，须点名同时变了什么）。
- **花钱的批量跑：先验一次再放量，原始输出解析前先落盘**（`parseLlmJson()` 写死记忆 schema，对别的形状静默返回 `[]`，烧过 $2.94）。
- 开跑每一臂之前先核余额：攒批那次因此超出自定上限 0.82 美元。
- 预登记的口径要在执行前写死；Task 5 的判据 3 就是执行时才发现不可操作。

---

## R9 Codex／OMP／Pi 适配

- spec `2026-10-17-codex-omp-adaptation-design.md`、`2026-12-01-pi-omp-coverage-design.md`；台账 `.superpowers/sdd/2026-10-17-codex-omp-adaptation/progress.md`，每条 `Ruling:` 与挂账 minor 都在里面。
- 三家共用一份记忆，四个 agent（claude-code／codex／omp／pi）都有 hook。Codex 是命令钩子 `$CODEX_HOME/hooks.json`；OMP、Pi 是 TS 扩展 `<agent dir>/extensions/ccmem.ts`。都可 `uninstall`，先备份、原子写。`memories.origin_agent` 不进 export。未知 `--agent` 行为按 claude-code、归因 NULL。
- **Codex 未被信任的 hook 会被静默跳过**；改 hook 命令需要人在 `/hooks` 重新批准。`trustedHookKeys` 认表头逐段与扁平点号键。
- Codex 实测（10-17）：SessionStart、UserPromptSubmit 触发；Stop 那次未触发（那一轮因模型额度报错终止；「出错的轮次不触发 Stop」是推断）。之后真实流量里 Stop 正常触发（2026-12-25 在 `metrics.jsonl` 里数到 31 次）。
- Orca 派出的 codex 阶段关掉了 hooks，不会写 ccmem。
- **别的扩展发起的轮次**（#579）：本机的 pi/omp 会话都是 cafe barista，每一轮都由 cafe 消息（`messageType: 'custom'`）启动。pi 扩展现在也认它。omp 对其它扩展发起的轮次不发 `before_agent_start`（从已装 19.4.1 的 JS 核实），所以改为 `agent_start` 标记、`context` 事件在每个 run 第一次模型调用前跑 prompt-submit，之后各次调用把注入放回。代价：run 中途转入的消息不注入，omp 重启后旧单失去注入（内存态）。探针脚本在 Orca 仓 `.superpowers/sdd/2026-12-03-omp-realrun/`（gitignored）。
- 2026-12-24 在真会话读回：Claude、Codex、omp（RPC 模式）都有稳定段和当条 prompt 的记忆。
- OMP 的注入文本不进抽取：它是 `custom_message` 条目，`normalizeOmpEntry` 只收 `message`（2026-12-25 读码）。Pi 走同一个函数，但真实 Pi 会话没核过。Codex／OMP 转录的整理质量未测（付费对照 A 里两份都太短）。
- **付费验收还没跑的**（spec §7，人每次单独批准；命令在台账 Task 12 报告 §5）：codex 列整理质量、cache 命中前后、真 Claude 额度用完的报错形状、Codex 严格 schema 是否接受 `maxLength`、OMP `session_stop` 时 `session_file` 是否已落盘。原清单里「模型是否读了 `.ccmem/…` 文件」已不适用（12-24 起不写文件）。免费端到端：`scripts/acceptance/e2e-codex-omp.mjs`。
- 已发布 v0.7 spec 验收第 62 条 grep `slice(0, 80)` 现在找不到（不改已发布 spec，此处记更正）。

---

## R10 安全扫描与配置键

- **threat-scan**：`credential_assignment` 通用规则**已删**（`fix(threat-scan): drop credential_assignment`）——源码里那两个 `\b` 是字面 `0x08`，自 v0.4 起从未命中；
  "补 `\b`"实测 6 命中 6 假阳性且会自动隔离。接受的代价：`password: hunter2xyz` 不再被拦。保留 4 条具名规则。
  **`scan_patterns_version` 两处仍是 `2026.07` —— 裁决结果，不是漏做**（删规则只减命中，不需要重扫）。
  revalidation 全语料扫一遍 ≈ 一个 721ms 事务、零 LLM；`batch_size` 已按实测 100 → 5000。
- **W0–W4 全部在 main**：W0 `admin diagnose` 恒报 `config N non-default keys, M unknown keys`、**只报键路径、永不报值**；
  W1 `security.quarantine_all_sources_at_write`（默认 false；**本身被 `security.tier3.enabled` 门控**），删了死键 `block_user_explicit`；
  W3 威胁扫描绕过语料与加固（有意开着的口子：`synonym`、`disguised/03,04`、`intra_split/distance_*`、窗口 81–119 无守卫、提及／否定标记位置无关、`#6154` 既有误伤）；
  W4 `ccmem admin diagnose --cost`；W2 是 `eval.disable_scope_isolation`（评测专用，默认 false，别在真实数据目录上打开）。
- `last_scanned_patterns_version` 有两个写入方（revalidation 与付费 security_audit）一个读者——方向安全，**登记不修**。一次 bump 会把 security-audit poolC 顶到 `LIMIT 50` 持续 7 天（付费路径）。
- 登记未做：revalidation 覆盖索引（数已量好）。
- **死键处置已了结**：人 2026-10-18 同意提案 `2026-08-19-dead-key-disposition.md`，10-20 实施。`security.quarantine.hard_delete_days` **删键、不接线**（接线＝批量不可逆删除；删除走 `forget`；要自动清理另开设计并带预演）；其余五个（`llm.claude_p_timeout_per_task.l4_review`、`security.cross_scope.similarity_min`、`consolidation.minBatchSize`、`inject.max_chars`、`cron.dead_letter_alert`）一起删；`retrieval.like_fallback.max_terms` 当时接线，后来随旧检索一起删了。用户配置里的残留键无需迁移，`admin diagnose` 列为 unknown。
- `loadConfig()` 无缓存每次读盘、递归深合并 ⇒ 改配置**不用**重启，但**层级必须对**（判据：同块其它键有没有回落默认）。
- 版本号 pin 会藏在正则转义里（`/"version": "0\.13"/`）——bump 时连转义形式一起搜。

---

## R11 测试：抖动、修过的缺陷、教训

### R11.1 已登记的抖动与泄漏

| 条目 | 状态 |
|---|---|
| **T13**（`plist-drift.test.mjs`，与 T2 同时红在 `plist_rewrite.written === false`） | 🔴 **未闭合、无候选机制**。历史只红过 1 次（1/112，2026-08-07）；之后 0/48、0/48、0/230（无条件仪器、输入零方差）⇒ 95% 上界 ~1.3%，方向指向**机器状态**而非被测代码。**三条作废路线别再走**：① 仪器改打 `reason`（原仪器本就含 reason，零行由"事件没发生"解释）② 并发／fork 压力（230 次串行零方差、进程上限 6 倍余量）③ cmux 替换 wrapper 窗口（shim 有兜底；cmux 唯二两次安装在 08-29，不在任何观测窗口内）。建议先问"值不值得继续查"；**等它下次自己红**——`G4` 与 `G4_INDETERMINATE` 已可区分。⚠️ 2026-10-13 起生产 plist 的 `CCMEM_CLAUDE_P_COMMAND` 已不再是 cmux shim，旧记录里"探针链是 shim→wrapper→node"只对历史成立。 |
| `admin-daemon-command` `stop_timeout`（旧全文 ⅩⅩⅩⅧ 那 2/230，run 8／39） | 机制已修（stop 预算），但**"那两次就是这么红的"仍未证**；残余：SIGTERM 到达时 daemon 卡在另一条被挡语句上，两段 busy 等待串起来仍会超预算，两条 stop 测试都不覆盖 |
| `:621` install falls back（`waitForDaemonLock` 3s） | 修后 432 次等待零超时，但三条锁修复同期落地、**归因未分离**；不算已解决 |
| `daemon-loop.test.mjs` 一次整文件红（2026-08-09，5333ms） | n=1，之后 0/48，**不可判定**，别当已知抖动 |
| `daemon status`／`restart` 负载敏感假阴性 | 未修、未开单 |
| 测试留下 daemon | ✅ 已修（2026-12-23，主题行 `test(daemon): stop the restarted daemon before the fixture removes its store`）：`node:test` 的 `t.after` 按**登记顺序**执行，夹具先删了库，后面的 `daemon stop` 找不到 daemon。要停进程的测试自己在 `finally` 里停，并断言进程已退出 |
| `stop-daemon-flow.test.mjs` 的 `Promise.race` | 1000ms 硬上限框真实子进程工作 + 50ms 任务超时，负载敏感；登记"没动"，无修复证据 |
| 扫描器盲区 | 根钩子普查的扫描器只认行首 `test(`；循环／缩进里注册的测试它看不见（43 文件里没遇到 ≠ 不可能） |
| `daemon-stop-wait-budget.test.mjs` | 全量负载下偶发红、单跑 3/3 |
| llm-failover A10、「a killed call records the output」 | stub 子进程现在跑在 PRI 20，对负载更敏感 |

- 2026-12-05 一次测试跑留下的 `daemon-wrapper.sh` 及其 daemon 活了 5 天。Orca 有「测试文件留下活进程即失败」的守卫（Orca `tests/setup/leakedProcesses.ts`），本仓可照抄，还没做。
- `hook-service.test.mjs` 的旧 flake 原因：测试等的是 socket 文件，它在 bind 时就出现，早于 listen；要等服务接受。
- `CCMEM_ENABLE_REAL_CLAUDE_P` 的值没有任何测试检查（设 bridge 命令才是开关）。daemon 类测试的 setup 在 `tests/helpers/daemon-test-builders.mjs`。
- `node --test` 每文件一进程、跨文件并发、文件内串行。`plist-drift` 与 `admin-daemon-command` 在模块级自带 data root。

抖动只在全量 `npm test` 下有代表性；按行号计数前先**逐条分类失败模式**；复现前确认命令与 `npm test` 同形；真要跑批一次跑够（32–48 次以上），并排时段避开 daemon 的付费调用。

### R11.2 修过的产品缺陷（都在 main，按标题可找）

- bug-063 `admin daemon restart` 假阴性（三笔 `fix(daemon)`/`fix(cli)` + `failed_status` 收尾）。
- `pid=null` 读撕裂（`fix(daemon): derive alive from the lock row the snapshot already read`）。
- 写事务 517（`fix(db): start write transactions with BEGIN IMMEDIATE` 及收尾，全仓 4 处 BEGIN 均 IMMEDIATE，稳态开库不取写锁）。
- `openDb()` pragma 次序（`fix(db): arm busy_timeout before opening the WAL, not after`）——`:686` `database is locked` 的根因。
- `claude-p.mjs` stdin EPIPE 杀死整个 daemon（解释了 6 条无主的 `daemon exited while this task was running`）。
- `stop_timeout` 假阴性：`STOP_WAIT_TIMEOUT_MS = DB_BUSY_TIMEOUT_MS + 1000`（`let stop wait out the lock release`、`the same wait budget`）。
- `secretScan` 的 `sk-` 缺词边界；`credential_assignment` 删除；`plugin.json` 版本漂移（测试只验形状）；本地 origin 崩溃；迁移备份 WAL 安全。

**测试侧修复**：stale-retry 6 处同构副本；T18 泄漏常驻 daemon（按 pid 收尾）；根级 `test.after` 在过滤跑里抢先（改 `process.on('exit')`）；
`v013-quality-gate-rejects` 顺序依赖；10 个文件 `mkdtempSync` 无清理（每跑漏 24 → 0）；`npm test` 自己的 data root（`run-tests.sh`）。

### R11.3 教训（常用的几条在 `handoff.md` §3，这里是全部其余）

2. 间歇修复**不许用自然频率验收**（4.2% 的抖动 8 次全绿概率 59%），要"修前变异逼红、修后同一变异全绿"。
3. 变异仪器要证明**条件被施加了**，不只是"跑过了"（钉注入的结果）；否定式断言配正面证据；仪器自己数触发次数。
4. 条件式仪器（只在失败时输出）的零行**不含信息**；只有无条件仪器（绿的也写）的零行才是证据。
5. 写"❌ 排除"前问：台架施加的条件与现场是同一件吗？（并发写 ≠ 并发开库，曾把真根因排除了一整轮。）
6. 在这台机器上"余量 N 倍所以排除"**不作数**（30 倍余量被负载打爆过）——在真实负载下直接采样。
8. 只断言"早于失败点算出来的字段"的测试对失败点是瞎的（T18 因此绿了一轮）。
9. `--test-name-pattern` 单跑会踩顺序依赖与钩子抢跑；根级 `test.after` 的暴露条件是 **`test(...)` 注册与顶层 `await` 交错**（光有根级 after 不构成暴露，43 文件普查零暴露）。
10. `PRAGMA database_list` 认不出"同路径不同 inode"——用 `lsof -p`；`spawnSync` 对事件循环是观测器安全的，`setTimeout`／`fs.watch` 不是。
12. 探测器判据要同时有**必抓**与**必不抓**两组样本；会改用户数据状态的探测器解冻前，先在真语料副本上量它会做什么。
14. 你自己的重活会污染正在采集的观测；跑批之后**数进程**，不只看 load（load 平稳曾掩盖 19→249 的单调漂移）。
15. 读码推出来的影响面必须实测复核；撤回一个说法要去**原话所在处**作废它（只加新节不改旧文 = 没改）。
18. 预测写成"机制 + 前提"，别写成一个数。报"贵"之前先量单次成本（全量 ≈ 19s／次、零 API）。

**来自 Orca 跨仓轮的教训（压缩，约束仍有效）**：环境改道要有真实目录快照护栏，`mode=ro` 仍可能写 SHM、不能当零触碰证明；
shell 正则遇 NUL 可截成空模式；跑过扫描器 ≠ 有效检查，恒返回 0 的扫描器给同样输出；快照含目录 mtime；grep 曾静默漏行，清点用逐行实读；
测试调用 ≠ 生产链调用；仓库外缺省路径走传入 env 而非 `os.homedir`；fake 会漏真实 API 约束、>16KiB stdout 异步退出丢数据、跨块多字节解码；
后台通知可能报最后一条命令的 RC；子 agent 不得替人署名、不杀非己进程。

---

## R12 用 magpie 量 ccmem 的占用与缓存影响

（方法论；2026-11-10，Orca 会话 `3153bf70` 起草。）

**目的**：在不同 agent（claude／codex／omp）× model 下，粗估 ccmem 注入占多少 prompt、对 prompt cache 有什么影响，作为深层优化的尺子。**人裁（原话）**：「尽量对magpie的侵入修改越小越好，甚至只是留一个导出开关。后续的分析可以参考magpie的写法另写一个程序」「magpie 精度 没必要那么关心，有个粗估就好」。

**做法：magpie 零改动，只读它已经写的文件。** magpie 是人用的本地模型代理（源码 `/Users/biran/code/skills/models/magpie`，`github.com/yetone/magpie`；`sourceget find magpie` 可找到；更新很频繁，所以不给它打补丁）。分析程序在本仓 `scripts/analysis/magpie-context.mjs`（主题行 `feat(analysis): estimate ccmem's prompt share and cache behaviour from magpie's logs`；判据 `tests/unit/magpie-context.test.mjs`），只读 `~/.config/magpie/` 下三类文件，按 route id 连起来：

| 文件 | 何时有 | 内容 |
|---|---|---|
| `usage.jsonl` | 一直写 | 每次调用的 in／out／cache_read／cache_write、`route_id`、`session`、`archive` 指针 |
| `routing/<本地日期>.jsonl[.gz]` | 一直写，留 30 天 | 每个请求的 prompt 分段 token 估算（system／tools／skills／memory／files／results／chat），**没有正文** |
| `request-archive/<UTC 日期>/<id>.json` | **只在人打开「请求存档」后** | 完整请求体与响应体（密钥已脱敏），1 GiB 上限、旧的先删 |

**导出开关就是 magpie 自带的「请求存档」**（2026-11-11 人打开过；已停用：最后一条存档指针是 2026-12-24 02:04，存档目录已不在，2026-12-25 核过）：桌面版「用量」页，用量明细表头最右边的开关。⚠️ 它按有没有配 S3 同步 bucket 自动选去处（`internal/gui/archive.go:109-125`）：没配 ⇒ 写 `requestArchiveLocal`，存本机；**配了 ⇒ 写 `requestArchive`，上传到 bucket 且同步到所有机器**。开之前鼠标停在开关上看提示：提示里出现 bucket 名就不要开。存档里是对话与代码原文 ⇒ 实验期间才开，做完关掉并删 `~/.config/magpie/request-archive/`。

**三个子命令**（都支持 `--json`；默认只输出数字、id、名称，正文片段只在 `--show-text` 时给）：
- `requests`：逐请求 in／cache_read／cache_write／out、命中率 cache_read÷(in+cache_read+cache_write)、ccmem 估算占用与比例、magpie 的分段。
- `cache`：同一会话（含子 agent）相邻两次**已存档**请求的公共前缀长度、第一个不同点（`append`／`changed <tools[i]|system[i]|messages[m].content[j]>`／`shrunk`）、该块里有没有 ccmem 标记、`cache_control` 断点位置（比较前先剥掉 `cache_control`）。
- `summary`：按 agent × model × 有无 ccmem 标记汇总：条数、in 中位、prompt 中位与 p90、平均命中率、ccmem token 中位与占比。

（2026-12-24 起每条 prompt 的记忆以 `ccmem: notes from earlier sessions.` 开头；下列其余标记只用于读旧存档。）
**ccmem 怎么被认出来**：靠 ccmem 自己输出的文本标记（程序里的 `CCMEM_MARKERS`，只认行首）：`## ccmem context`、`=== ccmem: retrieved for current prompt ===`、`=== ccmem: stable context ===`、`<!-- content-hash: `、`<!-- ccmem: no relevant memories -->`；另外被 Read 读进来的 `.ccmem/context-*.md` 在 magpie 分段里按路径单列。估算用 magpie 同款粗规则（约 4 个 ASCII 字符／token、非 ASCII 每字 1 token），再按服务商报的 prompt 总数等比缩放。

**已量过的一次**：2026-11 量过：注入中位约 1.2k tok，未打断前缀；旧投递方式，12-24 后未重测。

**实验配方**
1. 人打开「请求存档」（先看提示，确认是本机）。记下开始时间。
2. 同一组脚本化任务，ccmem 开／关各跑若干轮；需要时在 codex、omp 下重复。真模型调用花钱 ⇒ 每次先问人。
3. `node scripts/analysis/magpie-context.mjs summary --since <开始时间>` 看整体占比与命中率；`… cache --since <开始> --agent claude-code` 看每轮检索注入后 `first diff` 是不是 `append`、`ccmem@diff` 是不是 `no`——是就说明注入没打断缓存前缀；`… requests --session <前缀>` 看逐条。
4. 关掉存档，删存档目录。

**要先验证的假设**：①每轮检索注入只改最新那条用户消息，不打断前面的缓存前缀；②codex／omp 把注入放在哪——**还没拿真实存档核过**。

**粗估的边界（别把数当精确值）**
- 不分词：token 是按字符估、按总数缩放的，中文偏差大；只看趋势与 A/B 差值。要精确只能另调 `count_tokens`（同一请求体去掉 ccmem 段前后各算一次），目前不做。cache_read／cache_write 本身是服务商报的，准。
- Claude Code 里 magpie 把所有 system-reminder 合并成一项 `reminders`，程序把它单列为上界（`routeReminderTokens`），**不算作 ccmem**；没开存档时只能数到 `.ccmem/context-*.md` 文件项，漏掉内联注入。
- magpie 每个分段只留 24 项，其余并入 other。
- 协议被 magpie 转换时（`call.from ≠ call.to`），发往上游那份请求体不存，前缀比对看的是 agent 发出的那份；Responses／Chat 的前缀顺序（instructions、tools、input）是假设，Anthropic 是 tools → system → messages。
- 用户正文里恰好在行首出现标记会被误算。`--since` 给纯日期按 UTC 零点算。
