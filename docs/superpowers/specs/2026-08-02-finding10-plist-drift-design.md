# Finding 10 修复设计：plist drift 检测 + 带门禁的重写

> 状态：设计已由人类批准（2026-08-02），经一轮作者自评修订（2026-08-03），**尚未实现**。
> 对应 dogfood 条目：`docs/ccmem-v0.13-dogfood.md` Finding 10。
> 本文档不写 commit SHA。

## 一、问题

launchd plist 的 `EnvironmentVariables` 字典是**执行 `install` 那一刻 `buildDaemonEnv()` 的求值结果**，
此后仓库代码怎么改都不改变它，而且**没有任何东西会把这件事告诉用户**。

后果：任何改动 `buildDaemonEnv()` 白名单、`PATH` 拼装或 node 路径解析的修复，
**对既有安装都是静默无效的**。Finding 9 是第一次踩中，但机制是通用的。

## 二、代码事实

> **行号是 2026-08-02/03 逐处复核的实现前坐标**，本设计一落地它们必然位移。
> 上一轮刚栽过"六处 off-by-one 不变量引用"，所以：**引用这些行号前先核，不要照抄。**
> 未标注文件的均为 `scripts/lib/admin/daemon.mjs`。

| 事实 | 位置 |
|---|---|
| 写 plist 的**唯一**一处，在 `installDaemon()` 体内 | `:526` |
| `restartDaemon` = `stopDaemon` + `startDaemon`，二者之外无别的动作 | `:693` |
| `restartDaemon` 的**唯一调用点**是 verb 分发 | `:722-723` |
| `startDaemon` 的 launchd 分支只 `kickstart` / 回落 `bootstrap`，读磁盘现有 plist | `:614-621` |
| `stopDaemon` 的 launchd 分支只 `bootout` | `:661-668` |
| `renderPlist()` 会用**当前**环境重新求值，但**生产代码零调用点** | `:336` |
| `renderPlist()` 与 `installDaemon()` 的求值路径**逐字相同** | `:336-342` vs `:502-523` |
| `readPlist()` 只是 `readFileSync`，**没有解析器** | `:383` |
| `getLaunchAgentDir()` 认 `CCMEM_LAUNCHAGENT_DIR` 环境覆盖 —— 测试缝 | `:346-347` |
| `buildDaemonEnv` 的 `PATH` 取自调用方 shell，且会前插 `claudeBinDir` | `:50`、`:60-62` |
| `CCMEM_CLAUDE_P_COMMAND` 由那个 `PATH` 解析而来 | `:54-55` |
| passthrough 只在值非空时写入字典 | `:78` |
| `installDaemon()` 写 plist 前有两道门禁：claude 解析不出 / 探针不过 | `:506`、`:514` |
| `probeClaudeJsonSchemaSupport` 是 **`spawnSync` 且无 `timeout`** | `:263-264` |
| verb 分发 | `:709-733`（`status/start/stop/restart/install/uninstall`） |

**两条决定本设计走向、且与初稿假设相反的事实：**

1. **plist 里可能有凭据，取决于安装时的 shell。** `DAEMON_ENV_PASSTHROUGH`（`:15-25`）含
   `ANTHROPIC_API_KEY`、`ANTHROPIC_FOUNDRY_API_KEY`，经 `:83-88` 进 `daemonEnv`——但 passthrough
   只在安装那一刻的 shell 里该变量确实是非空字符串时才会被复制（`typeof value === 'string' && value`），
   随后由 `renderDaemonPlist` 写进 plist。这些凭据平时活在 `config.json`，不是环境变量，
   普通 shell 里通常没有设置。
   人类裁决 #5 讲的是 **provider（embedding）API key** 不进白名单
   （`tests/integration/v013-daemon-config-path.test.mjs:83` 钉的是 `OPENAI_API_KEY`），
   **不是"plist 不含凭据"**——但也不是"plist 今天就必然含凭据"。两种绝对化的说法都错，
   真实情况是条件命题：取决于安装时的 shell 是否导出了这些变量。
   **安全规则不因此放松**：仍然禁止打印/落盘/写入任何 plist 或配置内容，只可 grep key 名。

2. **daemon 会把记忆正文经由继承自 plist 的环境发出去。**
   `scripts/daemon/claude-p.mjs:118` 把 `process.env` 整个展开进子进程环境，
   `:175` 将 prompt 写入 `claude` 的 stdin，而 prompt 来自
   `summarize-pending.mjs` / `weekly-synthesis.mjs`——**内容是用户待入库的记忆正文**。
   ⇒ 环境里决定"发到哪个端点"的变量，是一条数据外发目的地。

   > **未实测的一环**：`claude` 二进制自身是否真的认 `ANTHROPIC_BASE_URL`。
   > 那是 Claude Code 的行为，不在本仓库，本轮未在本机验证。
   > 分类决定建立在这条外部知识上，若要坐实需起假端点观察实际连接目标。

## 三、被否决的方案，以及价值分布的实话

1. **只检测、不自动改** —— 零行为变更风险，但人类选择要自动修复路径。
2. **`restart` 无条件重写 plist** —— 引入**反向的静默失败**：
   `installDaemon()` 写 plist 前有两道门禁，`restartDaemon()` 这条路径上一道都没有。
   从 `claude` 不在 `PATH` 的 shell 里 restart，会让 `CCMEM_CLAUDE_P_COMMAND`
   **从 plist 里消失**，把本来好的安装改坏。

采用第三条：**检测 + 带门禁的重写**。

> ### 自动重写覆盖什么、不覆盖什么
>
> **不覆盖 Finding 9 自己那一类。** 按 §六 的 G2，该类修复两条路都传播不到既有安装：
>
> - 操作者 shell **没有**导出 `CCMEM_CONFIG_PATH`（`scripts/lib/config.mjs:296-298`
>   写明这是常态：该变量无任何持久来源）⇒ 新 env 里没有这个 key，重写与否都一样；
> - 操作者 shell **导出了**真实覆盖路径 ⇒ 有效配置文件改变 ⇒ **G2 拦下，仍不写**。
>
> **这不是缺陷，G2 拦得对**——拦下来还报警，强过悄悄改指。指向类的修复走人工
> `uninstall && install`，这是刻意的。
>
> **覆盖 Finding 10 列举的另外两类**：`PATH` 拼装（`:60-62`）与 node 路径解析的修复，
> 加上渲染器模板本身的变更（§五 第三轴）与未来新增的非指向非凭据类 key。
> 这几类不掺操作者身份与数据去向，是自动重写最该也最安全去修的东西。
>
> 前提是**报警与重写必须解耦**（§五）：`PATH` 变不值得报警，但**必须重写**，
> 否则 Finding 10 点名的三类静默无效里，这条会原封不动地留着。

## 四、key 分类

**分类原则（人类裁决 2026-08-03，选项 D）：**

> **凡决定"daemon 用谁的身份、把数据发到哪、读哪个文件"的 key，值不得静默变；
> 凡只决定"怎么做"（模型、超时、参数、本地 `PATH`）的 key，自由变。**

| 桶 | key | 处理 |
|---|---|---|
| **指向类** | `CCMEM_DATA_ROOT`、`CCMEM_CONFIG_PATH` | 值不得变；**打印新旧值**（本地路径，人要看见改指到哪） |
| **指向类** | `ANTHROPIC_BASE_URL`、`ANTHROPIC_FOUNDRY_BASE_URL`、`CLAUDE_CODE_USE_FOUNDRY` | 值不得变；**只打 key 名** |
| **凭据类** | `ANTHROPIC_API_KEY`、`ANTHROPIC_FOUNDRY_API_KEY` | 值不得变；**只打 key 名，永不打值** |
| **自由变** | `PATH`、`CCMEM_CLAUDE_P_COMMAND`、`CCMEM_CLAUDE_P_ARGS_JSON`、`CCMEM_CLAUDE_P_TIMEOUT_MS`、`ANTHROPIC_DEFAULT_{HAIKU,OPUS,SONNET}_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL` | 不拦，不报警，**参与重写** |

**本表只管环境字典里的 key。** node 路径不是环境变量，它是 `ProgramArguments` 的内容，
按 §五 的第二轴处理——不要把它混进这张表（初稿混过一次）。

**唯一的刻意例外，写明理由不留暗门**：`CCMEM_CLAUDE_P_COMMAND` 决定哪个本地二进制被执行，
按原则字面也算"身份"，但归自由变——它消失由 G1 挡、它指向变坏由 G4 的探针挡，两头都有人管。

**分类必须是全覆盖的，且由测试保证**（见 §八 T12）。
理由：Finding 10 的教训正是"别处改了、这里静默不覆盖"。
若分类靠一份人肉清单，下次有人往 `DAEMON_ENV_PASSTHROUGH` 加 key，它会默默落进自由变。
断言负责逼出决定，上面那条原则负责指出往哪边归。
**不使用 `/_API_KEY$/` 之类的正则去猜**——有了全覆盖断言就不需要猜，而猜会误判。

## 五、检测

**快路**：`renderPlist()` 与磁盘 plist **字节相等即 `in_sync`**。
两者求值路径逐字相同（见 §二），这条比较有意义，且不需要解析器。

**慢路**（仅在不相等时走）：`renderDaemonPlist`（`:314-334`）渲染七块
（`Label` / `ProgramArguments` / `RunAtLoad` / `KeepAlive` / `StandardErrorPath` /
`StandardOutPath` / `EnvironmentVariables`），所以比对**必须拆三轴，不能只看环境字典**：

| 轴 | 比什么 | 怎么比 |
|---|---|---|
| **① 环境字典** | `EnvironmentVariables` | 解析成 K/V 后按 §四 分类逐 key 比 |
| **② `ProgramArguments`** | node 路径等启动参数 | 整段字符串比 |
| **③ 其余模板** | 剩下五块 | 剔除 ①② 后的残余整段字符串比 |

① 的解析步骤：

1. 截出 `<key>EnvironmentVariables</key><dict>` 到其配对 `</dict>` 之间的文本；
2. 按 `renderEnvDict`（`:301`）的固定形状抽 `<key>K</key><string>V</string>` 对；
3. 反转义 `escapeXml`（`:362`）的五个实体（`&amp; &lt; &gt; &quot; &apos;`）。

**若该区间内有任何未被匹配吃掉的非空白残留，判定为 `unknown`，不得判 `in_sync`。**
手改过的、或旧格式的 plist 属于"不可判定"——不能从解析不出来推出"没有 drift"。

**轴 ③ 存在的理由**：渲染器模板变了（例如以后加一个 `ProcessType`）时，
字节不等而环境字典完全相同。这是**纯代码版本差异、不掺任何操作者环境**，
是自动重写最该也最安全去修的场景。初稿只解析环境字典，这种情况会落进未定义分支——
要么误报 `in_sync` 把它咽掉，要么误判 `unknown`。

### 报警与重写是两个轴，不得压成一个

初稿把两者压成一个，后果是 `PATH` 只要没别的差异就永远不会被重写，
而 `PATH` 拼装的修复**正是 Finding 10 点名的三类静默无效之一**——设计本身会让它继续静默无效。

|  | `PATH` / 模板变 | 指向类 / 凭据类变 |
|---|---|---|
| **报警给人看** | 不该（噪声，Finding 2 的读法） | 该 |
| **重写** | **该**（否则修复传不过去） | 不该（门禁拦下） |

**报警轴 —— `status` 三态**，只回答"值不值得人看一眼"：

- `drifted`：轴 ① 里**指向类 / 凭据类 / key 增删**有差异；
- `in_sync`：其余（含只有自由变 key、轴 ②、轴 ③ 有差异）；
- `unknown`：轴 ① 解析失败。

自由变 key 的差异单列 `benign_changed`，轴 ②③ 的差异单列 `template_changed`，
**都不影响三态**。

**重写轴 —— 独立成一句**：

> **字节不等 且 轴 ① 可解析 且 G1–G4 全过 ⇒ 重写。**

于是 `in_sync` 但 `benign_changed` / `template_changed` 非空时**照写**，
这正是 `PATH`、node 路径、模板变更得以传播的路径。

**检测三态与四个列表**：`unknown` 时 `added` / `removed` / `changed` /
`benign_changed` / `template_changed` **一律为空数组，不缺省**
——解析不出来就是没有可报的条目，不是"没有条目"。

**检测不 spawn 任何进程。** 探针只属于门禁。
（准确说法：无子进程；`resolveCommandFromPath` 仍会对 `PATH` 每一段做 `existsSync`。
这就是 `status` 能顺带报 drift 的原因。）

## 六、门禁

`restart` 在**真要写之前**判四条，**全过才写**。
（初稿是三条；凭据类独立成门，`blocked_by` 才能指出是哪一类被拦，故探针由 G3 改编号为 G4。）

| 门 | 判据 |
|---|---|
| **G1** | `keys(new) ⊇ keys(old)` |
| **G2** | **指向类 key 的有效值不得变** |
| **G3** | **凭据类 key 的值不得变** |
| **G4** | 新解析出的 `CCMEM_CLAUDE_P_COMMAND` 过 `probeClaudeJsonSchemaSupport`，**带 timeout** |

### G2 的"有效值"

比的是 **daemon 实际会读哪个文件 / 连哪个端点**，不是字典里有没有那个 key。
配置文件的解析规则**直接复用 `loadConfig`**（`scripts/lib/config.mjs:307`
`userPath && existsSync(userPath) ? userPath : getConfigPath()`），不另发明：

```
effectiveDataRoot(env)    = env.CCMEM_DATA_ROOT ?? getDataRoot()
effectiveConfigPath(env)  = (env.CCMEM_CONFIG_PATH && existsSync(env.CCMEM_CONFIG_PATH))
                              ? env.CCMEM_CONFIG_PATH
                              : join(effectiveDataRoot(env), 'config.json')
```

其余三个指向类 key 的有效值 = 其字面值，**缺省记为 `null`**
（于是"旧无、新有"= `null` → 值，判为不同 ⇒ 拦）。

四种情形自然全中：

| 旧 plist | 新 env | 有效值 | 结果 |
|---|---|---|---|
| 无 `CCMEM_CONFIG_PATH` | = 默认路径 | 相同 | 放行（新增无害） |
| 无 | stray 且文件存在 | **不同** | **拦** |
| 无 | stray 但文件不存在 | 检查时相同 | **拦**——见下方 time-of-check 说明 |
| 有 X | 无 | 不同 | G1 与 G2 双拦 |

**time-of-check ≠ time-of-use，所以"文件不存在"不能放行。**
初稿在这一格写了放行，理由是 `loadConfig:307` 会回落默认、daemon 读的没变。
**那只在检查那一刻成立。** 放行意味着 `CCMEM_CONFIG_PATH=<不存在的路径>` 被**持久化进 plist**；
哪天那个文件被创建出来（手滑、别的工具、恢复备份），daemon 下次启动就读它了——
我们亲手写下一颗延时地雷，而且它绕过了 G2 自己。
指向不存在的文件本来就是异常环境，拦下报清楚即可，
不值得为它设计"写入时剔除该 key"那套机械。

### 边界语义（必须实现成显式分支，不能靠"应该不会发生"）

- **检测为 `unknown` ⇒ 不写**，`blocked_by: 'unparsable'`。
  解析不出旧 env 就判不了 G1–G3（**此处的 G1–G3 不是笔误**：这三门都要拿旧 env 作比，
  G4 只看新 env，但旧的判不了就已经不能写了），此时重写等于在看不见的前提下改配置。
- **字节相等 ⇒ 不写**，`blocked_by: null`、`written: false`。没有差异就没有要写的东西。
  **判据是字节相等，不是 `in_sync`**——`in_sync` 只是报警轴的取值，
  它与 `benign_changed` / `template_changed` 非空并存，那种情形要写（§五 重写轴）。
- **G4 在新 env 不含 `CCMEM_CLAUDE_P_COMMAND` 时空过**（没有东西可探）。
  正常路径下先被 G1 拦下（旧 plist 由 `installDaemon()` 写出必然含该 key，见 `:504-512`）；
  空过分支只为手改过的 plist 兜底，**不得反过来当成"探针通过"记入输出**。

### 探针 timeout

**取 5000ms 常数，不进配置。** 理由：`claude -p --help` 是本地进程启动，量级远低于此；
restart 是人为动作，宁可等也不要误判；新增配置项就是新增一个可与代码分歧的面（Finding 12 的形状）。
**这个值是设计决定，不是实测导出的。**

**timeout 只在 restart 这条路径上传，`installDaemon()` 的调用点一个字不改**
——install 是一次性人为动作，其无超时行为不在本轮范围内。

### 门禁不过时

**不写 plist，但 `restart` 照常完成并返回 `restarted`。**
restart 的本职是把 daemon 起回来；用一个可疑的配置问题去阻断重启，
是拿一个可疑问题换一个确定的停机。差异与拦截原因写进返回结果。

## 七、输出形状

`daemon status`（无子进程）：

```
plist_drift: {
  status, added: [...], removed: [...], changed: [...],
  benign_changed: [...],      // 自由变 key
  template_changed: [...]     // 轴 ②③：'ProgramArguments' / 'template'
}
```

`daemon restart` 在此之上多一段：

```
plist_rewrite: {
  written: bool,
  blocked_by: 'G1'|'G2'|'G3'|'G4'|'unparsable'|null,
  reason: string        // 单行人类可读；不含任何值，除下述唯一例外
}
```

**被 G2 / G3 拦下时，`reason` 必须给出补救动作**（`uninstall && install`）。
只说"被 G3 拦下"是把人停在半路——凭据轮换的人尤其需要，
他的 daemon 此刻正拿着 plist 里的旧 key 在跑。

**值一律不打印，只打印 key 名**，唯一例外是 `CCMEM_CONFIG_PATH` 与 `CCMEM_DATA_ROOT` 的新旧值
——G2 拦下来时，人必须看见它想把你改指到哪才能裁决。

**这条不是防御深度，是硬性必需**：按 §二 事实 1，plist 环境字典**可能含 Anthropic 凭据**
（取决于安装时的 shell 是否导出了对应变量）。一个照直觉实现 diff 的人会打印新旧值，
那就是把凭据打进终端和日志——而"这台机器这次恰好没有"不构成安全边界。

## 八、测试与不变量

测试打在 `cmdAdminDaemon(db, { verb })` 这一层，**不打在检测函数上**。
理由：Finding 5 的教训是"纯函数有测试 ≠ 接线有测试"，
而这里的接线就是 **verb 分发有没有真的调到检测**。
用 `CCMEM_LAUNCHAGENT_DIR` 指向临时目录，测试不碰真实的 `~/Library/LaunchAgents`。

| 测 | 内容 | 怎么验红 |
|---|---|---|
| T1 | 磁盘 plist 缺 `CCMEM_CONFIG_PATH` ⇒ `status` 报 `drifted`、`removed` 含它 | 未接线时报 `in_sync` |
| T2 | **只有 `PATH` 不同** ⇒ `status` 仍 `in_sync`、`PATH` 落 `benign_changed`，**且 `written: true`、磁盘 plist 的 `PATH` 已更新** | 两个方向都要验：不做分类时报 `drifted`；把不写的条件写成 `in_sync` 时 `written` 为 `false` |
| T2b | **只有模板不同**（改 `renderDaemonPlist` 加一块）⇒ `status` `in_sync`、`template_changed` 非空、**`written: true`** | 只解析环境字典的实现会判成 `in_sync` 且不写 |
| T3 | G1：新 env 少 key ⇒ 不写，`blocked_by:'G1'`，**磁盘 plist 字节不变** | 去掉 G1，它会被改写 |
| T4 | G2：stray `CCMEM_CONFIG_PATH` **指向真实存在的文件** ⇒ 不写，`blocked_by:'G2'` | 去掉 G2，它会被改指 |
| T5 | G2：旧无 / 新有 `ANTHROPIC_BASE_URL` ⇒ 不写，`blocked_by:'G2'` | 按"旧有才比"的初稿写法，它会放行 |
| T6 | G3：`ANTHROPIC_API_KEY` 值变 ⇒ 不写；**且整个返回结果中不出现该值**，只出现 key 名 | 打印值的实现会红；断言自带正面对照（同一检查对 key 名必须命中） |
| T7 | G4：探针失败 ⇒ 不写，`blocked_by:'G4'` | 去掉 G4，它会写 |
| T8 | **正面对照**：新增一个自由变 key（用 `CCMEM_CLAUDE_P_TIMEOUT_MS`，**不得用指向类或凭据类 key**）、其余不变、探针过 ⇒ **写了**，磁盘 plist 含新 key | 这条保证 T3–T7、T11 的"没写"不是因为压根不会写 |
| T9 | 门禁失败时 `restart` 仍返回 `restarted` | 让实现返回 `restart_blocked`，断言 `'restarted'` 即红 |
| T10 | 残留文本不可解析 ⇒ `status` 报 `unknown`，**不是** `in_sync` | 把 unknown 折叠成 in_sync，它会变绿 |
| T11 | 同一份不可解析的 plist ⇒ `restart` 不写，`blocked_by:'unparsable'`，字节不变 | 不显式分支时它会走进重写 |
| T12 | **分类全覆盖**：枚举 `daemonEnv` 所有 key 来源（`PATH`、`CCMEM_DATA_ROOT`、`CCMEM_CLAUDE_P_COMMAND`、`passthroughKeys`、`DAEMON_ENV_PASSTHROUGH`），每个 key 必须归入三桶之一 | 往任一来源加一个未分类 key，它必须红 |

**T8 是 T3–T7 与 T11 的正面对照**，按 dogfood §六「反面的"什么都没发生"需要正面对照」配的。
**T6 自带正面对照**（凭据值 0 命中 / key 名 ≥1 命中），按同一条纪律。

**每条测试必须先被亲眼看着变红，且确认红的原因是预期的那个**（不是表名写错、不是桩没回调）。

**附录 A 新增不变量 #143**：
*`restart` 只在**字节不等、轴 ① 可解析、G1–G4 全过**时重写 plist；
其余一切情形（字节相等 / `unknown` / 任一门不过）plist 字节不变，且 restart 仍成功。*

（**注意措辞**：条件是字节不等，**不是** `status === 'drifted'`。
`status` 属报警轴，`in_sync` 时照样可能要写——把这条写成 `drifted` 就复刻了初稿那个错。）

附录 A **无 runner，是人工 checklist**，所以按既定做法：
**镜像文件 + 单独回退本条修复 + 看它变红**，不靠"看起来对"。

## 九、明确不做

- 不改 `installDaemon()` 的**行为**。**但要改它的一行调用**（人类裁决 2026-08-03）：
  `:526` 现在直接调 `renderDaemonPlist(...)`，而 `renderPlist()`（`:336-342`）又自己拼一遍同样三行。
  今天逐字相同，但**它们是两处**——谁改了一边没改另一边，drift 检测就在和一个错的基准比，
  而且不会有任何症状。改成 `installDaemon` 复用 `renderPlist()`，一处求值。
  这比加一条"断言两者相等"的测试更彻底：不是去测分歧，是让分歧无法存在。
- 不给 `diagnose` 接线（输出面限定 `status` + `restart`）。
- 不动 `buildDaemonEnv()` 的白名单内容。
- 不碰 Finding 15（v0.14 分析线的闸门，需人类裁决取样方式）。

## 十、验收判据

1. `npm test` 全绿，且**基线数在动代码前先量过**
   （必须同时钉 `CCMEM_DATA_ROOT` 与 `-u CCMEM_CONFIG_PATH`，缺一会读到含 API key 的真实配置）。
2. T1–T12 **及 T2b**（共 13 条）每条都被看着变红过，红因确认无误。
3. 不变量 #143 用镜像文件验过红。
4. **实测复核影响面，不用读码结论**：真实执行 `install` →
   往 `buildDaemonEnv()` 加一个**自由变**测试 key（**临时改动，不提交**——
   §九"不动白名单内容"指的是不提交白名单变更，取证用的临时 key 用完即还）→
   `restart` → 检查磁盘 plist，确认修复前不重生成、修复后重生成。
   （Finding 5 被读码推断误判过两次，此步不可省。）
   **取证只 grep key 名，不打印 plist 内容、不落盘、不进任何文档**
   ——本机那份 plist 按 §二 事实 1 很可能含 Anthropic 凭据。
5. 任何 0 计数配正面对照；不能解释的 0 写"不可判定"。

## 十一、已复核并撤回的担心

**"daemon 自重启会走这条路径，于是每次自重启都尝试改写 plist"** —— **不成立，已核**。
`restartDaemon` 的唯一调用点是 verb 分发（`:722-723`）；
`scripts/daemon/self-restart.mjs` 不经过它。记在这里，免得下一轮有人重新怀疑一遍。

## 十二、2026-12-02 补记：#625 改了 install（原文以上各节不动）

> 记录者：Orca 会话 `3fed6364` 派出的 agent，分支 `fix/625-install-idempotent`。

§九「不改 `installDaemon()` 的行为」是本设计那一轮的范围，**#625 按人裁改了它**：

- install 幂等：渲染结果与磁盘 plist 字节相等、且 `launchctl print` 报的 `program` 就是要装的 node ⇒ 不写、不重载、rc=0；
  否则写 plist → 若 job 已加载则 `bootout`（同 restart 的 bootout，3 视为已卸）→ 等旧 daemon 放锁 → `bootstrap`。
- `renderPlist()` 现在是 `planPlist().text`；install 写的就是 `planPlist` 求出的那份文本（§九「一处求值」不变）。
- nvm：`PATH` 去掉同一 nvm 根下其它版本的目录（某个已配置后端只能从那里解析时保留并告警）；
  `CCMEM_CLAUDE_P_COMMAND` 仍默认沿用已装值，**只在**它属于别的 nvm 版本或已不存在、且替代者过 claude 探针时替换，否则保留并告警。
  install 用探针判；status／restart 求值不 spawn（§五「检测不 spawn」不变），只按文件存在判，restart 的 G4 仍探针。

## Correction (2026-12-03, Orca session 74135111, Claude Opus 5.5)

> Written by a design subagent of Orca session `74135111`, branch `design/plist-env-capture`, on ccmem `201efc7`.
> Owner ruling, same session ("按你的建议"): reverse "restart regenerates the plist from the current shell
> environment". Motivating tester issues: #627, #633, #642 (Orca tester ledger `issue-20261023.md`). Audit:
> `audit-ccmem.md`, the section "Do #627, #633 and #642 share one fix?". **Not implemented yet.**
> The text above, §十二 included, is kept as written. This section overrides it where they disagree.
> Line numbers below were measured at `201efc7` with `grep -n`; re-measure before you quote them.

### C.1 What is reversed, and why

The text above makes the caller's shell the source of the expected plist, for three commands:

- §五, the rewrite axis (`:166`): "bytes differ and axis ① parses and G1–G4 pass ⇒ rewrite", where the "new" side is
  `renderPlist()`, an evaluation of the **current** environment;
- §八 T2 (`:294`): "only `PATH` differs ⇒ … `written: true`, the plist's `PATH` is updated" — a PATH refresh from the
  caller must reach the installed plist;
- Appendix invariant #143 (`:313`): restart rewrites whenever the bytes differ from that evaluation;
- §六 G4 (`:189`, `:227-228`): the probe judges only the new env.

In code all three go through `planPlist()` (`scripts/lib/admin/daemon.mjs:675`), which reads `process.env.PATH`,
`process.env.CCMEM_CLAUDE_P_COMMAND` and `resolveInstallNodePath(process.env)` / `process.execPath`. Three tester issues
come from that one root:

- **#642**: Codex and cmux put session-scoped dirs at the front of PATH (`~/.codex/tmp/arg0-macos/codex-arg0XXXXXX`,
  `~/.cmuxterm/cmux-cli-shims/<UUID>`). `install` writes them into the plist, where they die with the session. Two
  installs from two sessions give two different plists.
- **#627**: `daemon status` renders "expected" from the caller's shell, so `plist=differs (…): PATH, ProgramArguments`
  flips with the shell that asks. The alarm (`in_sync`/`drifted`) does not flip, but the word does.
- **#633**: restart's G4 probes the command the caller's PATH resolves. A broken `claude` first on the caller's PATH
  blocks the rewrite. Reproduced at `db453a9`: `plist-drift.test.mjs` 51/0 on a clean PATH, 48/3 with a failing `claude`
  first on PATH (T2 rewrite side, T13, "CLI reporting: a successful rewrite adds no extra stderr noise").

The new rule, in one line: **only `admin daemon install` captures the environment, and it captures it normalized.
`status` and `restart` compare against what install recorded, never against the caller's shell.**

What is given up: a PATH fix in the operator's shell no longer reaches the daemon through `restart`. The way to apply
one is `ccmem admin daemon install` (idempotent since #625). A **code** change still reaches existing installs through
`restart` (template, `ProgramArguments` layout, `buildDaemonEnv()` composition that adds entries), which is what
Finding 10 was about (§一: "any fix that changes the whitelist, PATH assembly or node path resolution is silently
ineffective for existing installs"). One part of that sentence is now covered only by install: a fix that *removes*
something from the captured env (see C.3).

### C.2 Install: PATH normalization (#642)

`planPlist()`, before anything else reads the PATH (nvm filtering, claude discovery, backend resolution), runs one pure,
exported function:

```
normalizeDaemonPath(pathString, { tmpRoots, codexHome }) → { path, dropped: [{ dir, rule }] }
```

Production passes `tmpRoots = [os.tmpdir(), realpath(os.tmpdir())]` (deduplicated) and
`codexHome = process.env.CODEX_HOME ?? ~/.codex`. Each PATH entry is checked against the rules in this order; the first
rule that matches drops it and is recorded:

| rule id | drops an entry that… | observed case |
|---|---|---|
| `relative` | is empty or not absolute (`""`, `.`, `bin`) | launchd runs the job from `/`, so a relative entry means nothing there |
| `missing` | is not an existing directory (`statSync(dir).isDirectory()` false or throws) | dead dirs from an earlier session |
| `tmpdir` | equals a `tmpRoots` entry or lies under one (prefix + `/`) | macOS deletes files in `$TMPDIR` left unused for 3 days |
| `codex-tmp` | lies under `<codexHome>/tmp/` | `~/.codex/tmp/arg0-macos/codex-arg0DtTEjR` |
| `uuid-segment` | has a path segment that contains `/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i` | `~/.cmuxterm/cmux-cli-shims/CBBA3763-…` |
| `duplicate` | is string-equal to an entry kept earlier | — |

- Kept entries keep their relative order. Nothing is sorted: PATH order is precedence.
- There is deliberately no separate `cmux-cli-shims` or `codex-arg0` rule. The two observed cases are covered by
  `uuid-segment` and `codex-tmp`. A second rule that matches the same entries could never be seen red on its own
  (Orca Rule 9), so it would be an untested branch.
- Not dropped: `codex-path` under `~/.nvm/…`, `/Applications/cmux.app/Contents/Resources/bin`, the nvm dir of another
  version that #625 keeps for a backend. None of these match a rule.
- An explicit `CCMEM_CLAUDE_P_COMMAND` in the install shell is still honored as is (2026-10-20 ruling, Orca session
  `308b874c`), even when its dir matches a rule. `buildDaemonEnv()` prepends its dir as today. That is an explicit
  intent, not a session leak.
- Backend resolution: install resolves each configured backend (`configuredBackends(cfg)`) on the raw PATH and on the
  normalized PATH. When the resolved binary differs, or exists only on the raw PATH, install adds a warning naming the
  backend, both paths and the rule that dropped the dir. A required backend that no longer resolves fails install
  through the existing checks (`version_check_failed`), and the reason names the dropped dir.
- The install result carries `path_dropped: [{ dir, rule }]` (empty array when nothing was dropped). The CLI prints one
  stderr line per dropped dir: `ccmem: left <dir> off the daemon PATH (<rule>)`.

Effect on idempotency (#625): two installs from two sessions whose PATHs differ only in session dirs render the same
bytes, so the second one returns `unchanged`.

### C.3 Install: the install record (baseline)

Install writes `<dataRoot>/daemon-plist-install.json`. It is a new file, separate from the existing
`daemon-install-state.json` (that one marks the container fallback and is cleared on paths that have nothing to do with
the plist).

```json
{
  "version": 1,
  "written_at": "2026-12-03T00:00:00.000Z",
  "node_path": "/Users/…/.nvm/versions/node/v24.22.3/bin/node",
  "env": { "PATH": "…", "CCMEM_DATA_ROOT": "…", "CCMEM_CLAUDE_P_COMMAND": "…", "…": "…" },
  "credential_keys": ["ANTHROPIC_API_KEY"],
  "path_dropped": [{ "dir": "/Users/…/.cmuxterm/cmux-cli-shims/CBBA3763-…", "rule": "uuid-segment" }]
}
```

- `env` is the final `daemonEnv` that install renders into the plist, **minus every key `classifyKey` puts in the
  credential bucket**. Credential values are never written to this file. `credential_keys` lists their names only.
- When a baseline is rendered (C.4), credential values come from the plist on disk, for the keys named in
  `credential_keys`. A name in `credential_keys` that the plist on disk lacks is drift (C.4).
- `node_path` is `plan.nodePath`, the node install puts in `ProgramArguments`.
- Write order, same as the codex/omp install manifests (the record before the target): write the record, then the plist.
  If the plist write fails, the record describes a plist that is not on disk, and `status` reports the difference. That
  is accurate. A record written after the plist would fail quietly instead: the install would look like a legacy one.
- The `unchanged` path (#625, same bytes and same program) still writes the record when it is missing or its content
  differs. That is how an existing install adopts a baseline without being reloaded.
- Mode: created `0600`. An existing file keeps its mode. `uninstall` deletes it on every path that deletes the plist.
- Residue on failure: record written and plist write failed ⇒ record stays, and `status` shows the difference until the
  next successful `install` or `uninstall`.

Why the final env rather than the raw inputs: a rebuild calls `buildDaemonEnv(record.env, cfg)`, which is idempotent on
its own output. It prepends the claude dir and backend dirs only when they are missing, and every dir it could prepend
is already on `record.env.PATH`. So the rebuild does not depend on the caller's config either, and no config-path
plumbing is needed. The cost: a later code fix that **adds** a key or a PATH entry reaches old installs through
`restart`; a fix that **removes** one does not, and needs `install`. Install-time-only logic (normalization, nvm
filtering, claude discovery) is never re-run on the record.

### C.4 Status and restart: compare against the baseline (#627)

One new function, `planBaselinePlist()`, replaces `renderPlist()` in `describePlistDrift()` (`daemon.mjs:1399`) and
`rewritePlistIfAllowed()` (`:1334`). It reads nothing from `process.env` except `CCMEM_DATA_ROOT` and
`CCMEM_LAUNCHAGENT_DIR`, which say where the record and the plist live.

| baseline | when | env input | node path |
|---|---|---|---|
| `install` | the record exists, parses and has `version: 1` | `record.env` + credential values from the plist on disk for `record.credential_keys` | `record.node_path` |
| `plist` | no record, or it does not parse (legacy install, see C.6) | the plist on disk's own env dict | the plist's `ProgramArguments[0]` |

Both render as: `CCMEM_CLAUDE_P_COMMAND` goes through the existing existence-only `refreshStaleClaudeCommand` against
the **baseline** PATH, never the caller's. Then `buildDaemonEnv(env, cfg)`, then `renderDaemonPlist(env.CCMEM_DATA_ROOT,
daemonEnv, nodePath)`. `renderPlist()` keeps its meaning: install's view of the caller's environment.

Status (`describePlistDrift`):

- The fast path, slow path, three axes and three verdicts of §五 are unchanged, with `planBaselinePlist().text` in place
  of `renderPlist()`.
- Added: every name in `record.credential_keys` that the plist on disk lacks goes into `removed`, and the verdict is
  `drifted`. Without this branch it would be invisible, because the baseline takes credential values from the disk.
- New fields: `plist_drift.baseline: 'install' | 'plist'`, and `plist_drift.session_path_dirs: [{ dir, rule }]`.
  The second is `normalizeDaemonPath` run over the plist on disk's PATH: a pure function with `existsSync` and
  `statSync` only, so §五 "detection spawns nothing" still holds.
- Printing PATH dirs is a deliberate exception to §七 "print key names, never values", in the same class as the
  `CCMEM_DATA_ROOT` exception: local directory names, needed to act on the hint.
- CLI text (`scripts/cli.mjs:1192-1203`): the `plist=` token is computed as today, but now from the baseline, so it no
  longer depends on the shell. ` baseline=plist` is appended for a legacy install. When `session_path_dirs` is
  non-empty, one stderr line: `ccmem: the installed daemon PATH has N session-scoped or missing dirs (<first dir>, …); run
  \`ccmem admin daemon install\` to drop them`.

Restart (`rewritePlistIfAllowed`):

- "Expected" is `planBaselinePlist().text`. The rest of §五/§六 stands: bytes equal ⇒ no write; unparsable ⇒
  `blocked_by: 'unparsable'`; G1–G4 (G4 as amended in C.5) all pass ⇒ write. A gate that fails still lets the restart
  finish (`restarted`).
- Restart never writes the record. With baseline `plist`, the render reproduces the plist's own env, so restart writes
  only what a code change adds. It never writes a dir from the caller's PATH.
- `CCMEM_CLAUDE_P_COMMAND` set in the caller's shell is **ignored** by restart. This reverses the part of the
  2026-10-20 ruling that applied to restart; install still honors it. When it is set and differs from the baseline's
  value, restart adds `plist_rewrite.note`, and the CLI prints it on stderr: `ccmem: restart ignores
  CCMEM_CLAUDE_P_COMMAND from this shell; run \`CCMEM_CLAUDE_P_COMMAND=<path> ccmem admin daemon install\` to change
  it`.
- Reason strings: `'plist already matches the current environment'` becomes `'plist already matches the installed
  baseline'`, and `'plist regenerated from the current environment'` becomes `'plist regenerated from the installed
  baseline'`.

Invariant #143 restated: *`restart` rewrites the plist only when its bytes differ from the baseline render, axis ①
parses, and G1–G4 pass (G4 as in C.5). In every other case the plist bytes are unchanged and restart still succeeds.
Nothing restart writes depends on the caller's `PATH`, `CCMEM_CLAUDE_P_COMMAND`, `CCMEM_INSTALL_NODE_PATH` or
`process.execPath`.*

### C.5 G4: refuse only when the change itself breaks claude (#633)

§六 G4 (`:189`) and the boundary note (`:227-228`, "G4 only looks at the new env") are replaced by this table. G4 still
runs only when claude is configured and the new env has `CCMEM_CLAUDE_P_COMMAND`. The `:232` empty-pass note stands. The
probe still runs `(command, env)` with `PLIST_PROBE_TIMEOUT_MS`. It still probes when only PATH changed and the command
is the same, because `claude` is `#!/usr/bin/env node` and the PATH picks the node that runs it (that is why `:108`
leaves PATH to G4). The tester's proposal "skip G4 when the command is unchanged" is rejected for that reason.

| new env probe | old env probe (run only if the new one did not pass) | result |
|---|---|---|
| pass | not run | write |
| fail | pass | **block `G4`** |
| indeterminate | pass | **block `G4_INDETERMINATE`** |
| fail or indeterminate | indeterminate | **block `G4_INDETERMINATE`**: whether the change breaks claude is unknown |
| fail or indeterminate | fail (or the old env has no command) | write, `plist_rewrite.warning`: `claude fails its probe under both the installed and the new environment (<new reason>); the rewrite does not make it worse` |

"Old env" means `oldEnv.CCMEM_CLAUDE_P_COMMAND` probed with `oldEnv`, both parsed from the plist on disk. The warning
goes to stderr and the exit code stays 0. Only `blocked_by` sets exit 3, as today.

### C.6 Migration: existing installs (no record) after the upgrade

1. **First `status`:** baseline `plist`. Expected = the current code's render of the plist's own env and node path. For
   a plist written by the current template, that render equals the bytes on disk, so status says `plist=in_sync
   baseline=plist` **in every shell**, which closes #627 for legacy installs too. If the template or composition
   changed since that install, status shows `template_changed` / `benign_changed` as before, also shell-independent.
   A plist that carries session dirs (the tester's) is not called drift. The `session_path_dirs` stderr line names them
   and the command that drops them. Status writes nothing.
2. **First `restart`:** the same baseline. It writes only what a code change adds, gated as usual. It never adds the
   caller's PATH, and never creates the record. The session dirs a legacy plist already holds stay until `install`.
3. **First `install`:** captures the normalized env, writes the record, and writes the plist if the bytes differ
   (probably, since session dirs are dropped and the PATH is this shell's). From then on the baseline is `install`.
4. An unreadable record (bad JSON, unknown `version`) is treated like a missing one (baseline `plist`). Status adds
   `plist_drift.baseline_error` with the parse error, and the CLI prints `ccmem: ignoring <path>: <error>; run \`ccmem
   admin daemon install\` to rewrite it`.

Nothing is migrated automatically. Normalizing a legacy plist's PATH at restart was considered and rejected: it would
make restart rewrite PATH again, the thing this correction removes. Install is the one place where the environment
changes.

### C.7 Criteria (each must be seen red; a test that changes gets the ruling comment)

Run on a `git clone --local` copy under `/private/tmp` (for example `/private/tmp/ccmem-plist-env-mut`), with
`env -u CCMEM_CONFIG_PATH -u CCMEM_DATA_ROOT TMPDIR=/tmp node --experimental-sqlite --test <file> > <out> 2>&1; echo $?`.
Every mutation is one edit, reverted before the next.

| id | criterion (test) | mutation that must turn it red |
|---|---|---|
| N1 | `normalizeDaemonPath` (unit, injected `tmpRoots`/`codexHome` and fixture dirs): one fixture per rule, each matched by **that rule only**, plus kept dirs between them; asserts the exact kept list in order and the exact `dropped` list with rule ids | delete any one rule (six mutations, six reds); sort the kept list |
| N2 | `install` twice (`cmdAdminDaemon`, fake launchctl), PATHs differing only in a `codex-tmp` dir and a `uuid-segment` dir (cmux-shaped) ⇒ plist bytes identical, second result `unchanged`, neither dir in the plist, first result's `path_dropped` names both | `planPlist` uses the raw `process.env.PATH` |
| N3 | a backend (`codex`) resolvable from a kept dir ⇒ still resolves and its dir stays; a backend resolvable only from a dropped dir ⇒ install warning names backend, dir and rule | skip the raw-vs-normalized comparison (warning disappears) |
| N4 | the record after install: exists, mode `0600`, `env.PATH` equals the plist's PATH, `credential_keys` = `['ANTHROPIC_API_KEY']`, and the file's bytes do **not** contain the sentinel value set in the caller's `ANTHROPIC_API_KEY` (positive control: the plist does contain it) | write the full `daemonEnv`; drop the `mode`; skip the write on the `unchanged` path (separate assertion: delete the record, re-install, it is back) |
| N5 | #627: install under PATH A; `status` under PATH B (other dirs, a failing `claude` first, another `CCMEM_INSTALL_NODE_PATH`) returns a `plist_drift` deep-equal to the one under PATH A, `in_sync`, all lists empty | `describePlistDrift` uses `renderPlist()` |
| N6 | drift is still seen against the baseline: remove `CCMEM_CONFIG_PATH` from the plist on disk ⇒ `drifted`, `removed` has it (T1 wiring, rewritten on a record); remove `ANTHROPIC_API_KEY` ⇒ `drifted`, `removed` has it | build the baseline from the plist even when a record exists; delete the `credential_keys` branch |
| N7 | T2 rewritten: record PATH `/installed/bin…`, plist on disk PATH `/stale/bin`, caller PATH `/caller/bin` ⇒ restart `written: true`, the plist PATH equals the record's, and contains neither `/stale/bin` nor `/caller/bin` | `rewritePlistIfAllowed` uses `renderPlist()` |
| N8 | T13 rewritten the same way: the plist bootstrap saw equals `planBaselinePlist().text` | move the rewrite after `startDaemon` (the existing T13 mutation) |
| N9 | positive control: template-only difference (one template line edited on disk, record intact) ⇒ restart `written: true` | return early whenever a record exists |
| N10 | legacy: no record, the plist rendered by the current code ⇒ `status` `in_sync`, `baseline: 'plist'` under two caller PATHs; `restart` ⇒ `written: false`, bytes unchanged, **no record created** | fall back to `renderPlist()` when the record is missing; write the record in restart |
| N11 | G4 truth table (pure `evaluateGates`, probe stub that records calls): (a) new pass ⇒ ok, one call; (b) new fail, old pass ⇒ `G4`; (c) both fail ⇒ ok with `warning`; (d) new indeterminate, old pass ⇒ `G4_INDETERMINATE`; (e) new fail, old indeterminate ⇒ `G4_INDETERMINATE`; (f) same command, PATH differs ⇒ the probe is called, with the new PATH | skip the probe when the command is unchanged ⇒ (f); block on any new failure (today's rule) ⇒ (c); never probe old ⇒ (b) and (c); probe old first always ⇒ (a) call count |
| N12 | restart ignores the caller's `CCMEM_CLAUDE_P_COMMAND` (the test "restart control: an explicit CCMEM_CLAUDE_P_COMMAND still replaces the installed one", rewritten and inverted): the plist keeps the record's command, and `plist_rewrite.note` names the install command | honor the caller's value in `planBaselinePlist` |
| N13 | `uninstall` removes the record | delete that `rmSync` |
| N14 | hermetic suite (#633's own reproduction): with a fake `claude` that exits 127 put first on PATH (`printf '#!/bin/sh\nexit 127\n' > <dir>/claude && chmod +x <dir>/claude`), `PATH=<dir>:$PATH env -u CCMEM_CONFIG_PATH -u CCMEM_DATA_ROOT TMPDIR=/tmp node --experimental-sqlite --test tests/integration/plist-drift.test.mjs > <out> 2>&1; echo $?` prints `0`, and the pass count equals the clean-PATH run | revert `rewritePlistIfAllowed` to `renderPlist()` (`201efc7` gave 48/3) |
| N15 | CLI: `status` prints ` baseline=plist` for a legacy install and the `session_path_dirs` line when the plist holds a `uuid-segment` dir; `restart` prints the C.5 warning line and exits 0 | delete each print (one red per line) |

Tests that integration fixtures must adapt to the `tmpdir` rule: any `install` test that puts a fake `claude`, `codex`
or `omp` on PATH from a `mkdtemp(tmpdir())` dir. Either give it `CCMEM_CLAUDE_P_COMMAND` (honored, C.2) or point
`process.env.TMPDIR` at a separate empty dir for the install call, so the fixture dir is not under `os.tmpdir()`.

Tests whose body changes (each rewritten whole, with
`// Ruling: human approved rewriting necessary criteria (Orca session 74135111, 2026-12-03)`), measured with
`grep -n "renderPlist()" tests -r` and the test titles at `201efc7`. In `tests/integration/plist-drift.test.mjs`:
"T1 wiring: daemon status reports plist_drift", "T2 rewrite side: a benign-only difference is still written", "T13:
rewrite must land before bootstrap reads the plist off disk", "T19: an already-matching plist is left byte-identical and
says why", "T17: a real spawn failure reaches the caller as indeterminate, not as a capability gap", "CLI reporting: a blocked
gate writes the remedy to stderr", "CLI reporting: a successful rewrite adds no extra stderr noise", "CLI reporting:
daemon status surfaces plist drift by key name only", "CLI reporting: an in_sync plist that still differs names the
differing keys", "restart keeps the installed CCMEM_CLAUDE_P_COMMAND instead of the caller PATH claude", "restart
control: an explicit CCMEM_CLAUDE_P_COMMAND still replaces the installed one". In
`tests/integration/admin-daemon-command.test.mjs`: the install tests with PATH fixtures under `tmpdir()`, found when the
`tmpdir` rule lands. "T7: G4 refuses when the probe fails" and "T16: a probe that could not run is not reported as a
missing capability" change only if their probe stub must now answer for the old env too (under C.5, T7's block needs the
old env to pass).
`daemon-hardening.test.mjs:214` and `v013-daemon-config-path.test.mjs:71` call `renderPlist()` as install's view and
should not change.

### C.8 Files to change

| file | change |
|---|---|
| `scripts/lib/admin/daemon.mjs` | new exported `normalizeDaemonPath`; `planPlist` (`:675`) normalizes first and returns `path_dropped`; backend raw-vs-normalized warning; `installDaemon` (`:1008`) writes the record before the plist and on `unchanged`; `uninstallDaemon` (`:1146`) removes it; new `readPlistBaseline` / `planBaselinePlist`; `describePlistDrift` (`:1399`) and `rewritePlistIfAllowed` (`:1334`) use the baseline; the credential-name branch; restart's `note`; the two reason strings |
| `scripts/lib/admin/plist-drift.mjs` | `evaluateGates` (`:130`) G4 per C.5, returning `warning` on the both-fail row |
| `scripts/cli.mjs` | status ` baseline=plist`, the `session_path_dirs` and `baseline_error` lines (`:1192-1220`); restart `warning` and `note` lines next to the `blocked_by` line (`:1164-1168`); install `path_dropped` lines |
| `tests/unit/` (new file) | N1 |
| `tests/integration/plist-drift.test.mjs` | N5–N12, N14, N15, plus the rewrites listed in C.7 |
| `tests/integration/admin-daemon-command.test.mjs` | N2–N4, N13, the fixture adaptations |
| `CLAUDE.md` (ccmem), Rule 13 table | **proposed, needs the human**: a row for `<dataRoot>/daemon-plist-install.json` (written by `admin daemon install`, credential names only, `0600`, residue as in C.3). The implementer proposes the text and does not edit `CLAUDE.md` without the human's nod |

Not in scope: `admin diagnose` (as §九), and the `CCMEM_CLAUDE_P_COMMAND` stale-refresh rules of §十二, which stay
install-only except the existence check C.4 runs against the baseline PATH. There is also no "this shell would write
PATH differently" hint in `status`. The audit offered it; once status no longer reads the shell it has no use.

### C.9 Review resolution (2026-12-03, Orca session 74135111, Claude Opus 5.5)

The controller selected review finding 7 on `0526248`. This section takes precedence over C.1–C.8. The installed
plist is the sole baseline. C.3, its sidecar, credential split, migration states, and record-failure cases are withdrawn
(findings 7, 8, 14). There is no new user-data file or Rule 13 entry. Existing installs use their plist immediately.

**Install (#642).** Apply C.2 before discovery and nvm filtering. Use fixed `/tmp`, `/private/tmp`, `/var/folders`, and
`/private/var/folders` roots. Caller `TMPDIR` cannot expand the set. Tests can inject fixture roots. Check normalized path
components, including canonical targets of existing symlinks, and keep the first spelling of each duplicate literal
entry. The known Codex home `tmp` tree and `codex-arg0*` components, cmux shim roots, and UUID-bearing path segments
are session routes. A UUID-named permanent tool dir is also excluded and reported. If no entries survive, normalize
and use the default system PATH. Report dropped entries and why on install, including when install is unchanged or fails.
If the candidate differs after discarding a directory, or cannot resolve, name the backend and removed directory. An
implicitly retained Claude in a session directory is stale even if it exists. Rediscover and probe on stable PATH;
never carry that stale command back into the plist. Honor an explicit Claude override and report when install keeps its
excluded directory. Status reports that an installed Claude directory may need a different override on reinstall.
New plist files use `0600`, new launch-agent directories use `0700`, and existing modes are preserved. Pin umask `022`
in the permissions check (findings 6, 11, 13, 15).

**Status and restart (#627).** Both parse the on-disk env and node path, then render the current template via the same
renderer as install. The installed env supplies captured values. Config and default roots come from the installed
context, not the caller's config, PATH, `CODEX_HOME`, `TMPDIR`, node override, or Claude override. Resolve relative
paths as launchd would from `/`. Use an account home for defaults. Missing or malformed program arguments, like an
unparseable env, give `unknown` and block rewrite. Never rerun install's Claude version swap or replace a recorded
command on existence alone. The installed PATH is the input for composition, and only computed additions can be
written. The same holds for an existing launchd plist used by the fallback wrapper. If no plist exists, keep the
existing detached start behavior. Report missing program files and a missing recorded Claude using filesystem checks.
Print the paths and `ccmem admin daemon install` even if the daemon is down, and mention removal of the installed nvm
node in the program-path diagnostic (findings 1–4, 15).

Without historical bytes, hand edits to installed values become the baseline. Shell-only changes in pointing and
credential keys no longer raise drift or reach G2/G3 on restart. G1–G3 still guard actual rewrite candidates. If a
caller supplies different pointing or credential values, or an explicit Claude override, restart can name the keys
only and direct the operator to `ccmem admin daemon install`. Adding a passthrough key, removing a captured key,
changing shell PATH/node, and rotating credentials or endpoints require explicit install. A code-driven template or
computed composition update can still propagate. This narrows §十.4 and T2; replace T2's PATH-refresh criterion with
preservation of installed inputs when a template rewrite actually lands (findings 9, 10).

**G4 (#633).** The controller amends the ledger criteria that proposed skipping equal command strings. An unchanged
Claude command can run a different `node` via `#!/usr/bin/env node` if PATH changes. Use only the daemon env and minimal
account information for restart probes, with both probes at cwd `/` and the original timeout. A clean run with the flag
passes. A clean run without it fails. A missing/unresolvable command fails. Other spawn errors, nonzero exits (including
127), signals and timeouts are indeterminate. An absent old command counts as fail. Skip G4 if Claude is not configured
or there is no candidate command. G4 only runs when restart has a rewrite candidate.

| Candidate | Old passes | Old fails (includes absent) | Old indeterminate |
|---|---|---|---|
| Pass | Write, skip old probe | Write, skip old probe | Write, skip old probe |
| Fail | Block `G4` | Write with warning | Write with warning |
| Indeterminate | Block `G4_INDETERMINATE` | Write with warning | Write with warning |

Warnings distinguish failed and indeterminate checks, and the successful restart retains exit 0. A block retains exit 3
when restart succeeds. This replaces C.5's indeterminate-old refusal; the controller requires an observed old pass to
block. T7 needs different old/new results. T16 still checks the indeterminate diagnostic, but its fixture requires an
old pass for a block under this ruling. T17 should exercise a real nonzero exit or spawn error on the new side and
separately pin the missing-old outcome (findings 5, 12, 16, 17).

**Acceptance.** Exercise install/status/restart through the verbs, use local fake binaries for every G4 outcome and
record PATH-dependent probe calls. Verify the candidate was written before bootstrap and preserve a positive write
control. Vary caller config, Claude, PATH, node, temp and Codex home while holding the installed plist fixed. Verify
both missing-file diagnostics while stopped, malformed args, no Claude rediscovery on status/restart after a failed nvm
upgrade probe, discarded and explicitly retained shim behavior, empty normalized PATH, warning output and modes.
For each criterion, remove its implementation in a local clone and observe the named test go red. The historical
#633 counts came from `audit-ccmem.md` at `db453a9`, not a run at `201efc7`.

**Affected existing criteria.** The verb search includes `plist-drift.test.mjs`, `admin-daemon-command.test.mjs`,
`daemon-hardening.test.mjs` and `admin-daemon-rotate-log.test.mjs`. Change T7, T9, T16, T17, T19, T2 rewrite side, T13,
the CLI blocked-gate, #532, successful rewrite and two CLI status criteria in `plist-drift.test.mjs`, plus its shared
renderer assertion and two installed-command restart criteria. The daemon-hardening install refusal fixture must select
its fake Claude explicitly. Keep the other lifecycle and #625 criteria, using isolated shared fixtures for their fake
binaries. The rotate-log case already sets an explicit fake Claude. List actual amendments and mark them with the
session's ruling in the implementation.

### C.10 Implementation review resolution (2026-12-03, Orca session 74135111, Claude Opus 5.5)

This section supersedes the unsafe lifecycle edges in C.9, as requested in the implementation review of `0b332b6`.

- Install and restart replace the plist by renaming a synced staging file on the same filesystem. Stage privately;
  preserve a regular target's mode, otherwise use `0600` on first install. Refuse a symlink or non-regular target;
  do not truncate or follow it. Never replace a target whose file identity or mtime changed since it was inspected.
  If replacement fails after bootout, attempt to bring the daemon back on the unchanged plist and report the I/O
  failure (`plist_io` for restart) separately from startup success or failure.
- Install replaces the plist only after launchd accepts bootout (including already unloaded) and the ordinary lock
  wait. A refused bootout leaves both disk and loaded definition alone, so an identical retry still reloads the job.
- Before stop, restart, or start (including opportunistic wrapper respawn), an existing plist must be readable,
  provide valid program arguments and environment, and serve the same effective store as the caller. Resolve installed
  relative roots from `/`, and run the installed wrapper from `/`, matching launchd. The caller still resolves its own
  store from its working directory. A malformed existing plist never grants permission to use the calling shell's
  environment. A legacy fallback without a plist keeps its old no-plist behavior.
- Bare commands search for executable files, skipping denied matches and continuing along PATH. An implicit executable
  symlink into a session directory is not stable even if its parent is. Exclude that directory during install discovery
  so a PATH-based backend cannot select the discarded executable later. Explicit Claude overrides still win and warn.

Acceptance uses fake launchctl and disposable stores: observe old bytes, mode and startup payload after injected rename
failure; refuse a selected plist symlink without writing its target; leave old bytes after bootout failure and check the
identical retry really reloads; refuse cross-store or malformed wrapper lifecycle without mutating either store; and
check that non-executable files and implicit session links cannot shadow stable commands. Mutate each behavior in a
local clone and observe its criterion fail.

### C.11 Follow-up review resolution (2026-12-03, Orca session 74135111, Claude Opus 5.5)

Two residual cases in `c733643` refine C.10:

- PATH normalization applies to directories added during composition too. Keep an explicit or retained absolute
  Claude command without putting its excluded directory on PATH. An absolute command does not grant a PATH exception
  to its neighbors. Status and restart cannot add an excluded directory back. Probe the executable that normal
  lookup from `/` actually selects on the final PATH. Do not skip an excluded first match and pretend a later one
  would run. A fixture keeps a stable absolute Claude beside a session Codex symlink and proves the final PATH
  selects the competing stable Codex instead.
- After `PLIST_CHANGED`, install must not bootstrap the shared path, even if it now appears valid. On other staging
  errors after bootout, bootstrap the previous plist only if its re-read identity and bytes match the pre-bootout
  snapshot and its effective data root still matches. Otherwise report that no job was bootstrapped. Tests replace
  the plist while the old-store lock is held and force ordinary I/O failures with identity, content or store mismatches.
