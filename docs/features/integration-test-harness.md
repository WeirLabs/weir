# 集成测试装置（weir-test-harness）

> 开发专用的进程外验收装置：用脚本化 mock LLM 启动一个真实的 headless DSH profile，把 Weir 的模块挂在宿主层跑通，并断言行为。

## 概述

`plugins/weir-test-harness/`（包名 `weir-test-harness`）是 Weir 唯一的集成测试层。它与单测的分工是：单测在进程内直接调用模块、用假 ctx 断言纯逻辑；集成装置**真的启动一个 DSH profile**，让预设组合、工具表面、续推/压缩/委派/编辑在真实运行时里跑一遍，然后按 trace、耐久会话日志与磁盘夹具断言结果。

它由以下部分组成：

- `run.mjs`：驱动。生成 profile（link 安装两个插件）、**按 scenario registry 通用循环**跑每个场景（自身零 per-scenario 分支）、经 `makeRunView` 预解析 trace 供断言回放，最后汇总 `N/M integration checks passed`。
- `src/scenarios/`：**scenario registry**——每场景一个模块，导出 `{ id, prompt, decide, observe?, assert, run?, record?, env? }`；`index.js` 导出有序 `SCENARIOS` 与 `byId` 查找。场景模块只允许 import Node 内建模块与包内相对模块（mock 插件进程与驱动共用同一份 registry）。
- `src/mock-llm.js`：脚本化 mock LLM 适配器（provider `mock`）。严格供应商 schema 闸门最先执行（逐字保留），每次请求只做**一次** `extract(options)` 观察提取（取代迁移前每请求约 39 次 transcript 重算），经 `byId` 查场景后产出 chunks；未知场景 id 在插件加载时**抛错**。
- `src/event-tap.js`：事件探针。把 `compaction/*`、`todo/write`、`turn/end`、`user/message` 与 cordis 的 `weir/*` 审计频道写进同一条 trace；审计类型词汇经**相对跨包 import** 自产品侧 `shared/audit.js` 单源消费（手抄清单已删除）。
- `src/mock-lsp-server.js`：脚本化 LSP 服务器，给 `lsp` 场景提供协议夹具，不依赖任何外部安装。
- 共享 helper：`src/mock-kit.js`（chunks/transcript/shellCall 等纯函数）、`src/message-text.js`（统一 `textOf`）、`src/jsonl.js`（逐行容错 JSONL 解析）、`src/run-view.js`（trace 预解析视图）。

**它必须留在开发机**：AGENTS.md §3.9 明令不得安装进任何正式 profile（`run.mjs` 生成的 profile 名为 `weir-it`，只存在于测试根目录下）。

## 用户可见行为

对贡献者（非终端用户）可见的行为：

- `pnpm --filter weir-test-harness run test:integration` 跑 `src/scenarios/index.js` 登记的全部场景，逐条打印 `PASS`/`FAIL`，末尾给出通过计数；有失败则退出码非 0。
- 也可以只跑指定场景：`node run.mjs lsp robash`。
- 场景清单的权威来源是 `src/scenarios/index.js` 的有序 `SCENARIOS`，不在文档复制会过时的固定数量或名单。新增场景 = 新增一个场景模块并在索引登记一处（registry conformance 测试钉住齐备性）；**未知场景 id 是响亮失败**：`node run.mjs no-such-scenario` 在 setup 前退出码 1 并点名该 id。
- `pnpm --filter weir-test-harness test` 跑装置自身的单元测试（shell 契约 / registry / brains / replay / audit-types / trace-extract / jsonl / message-text / launcher 发现各套件）。
- `pnpm --filter weir-test-harness run record` 重录断言回放夹具。普通场景保留通用拷贝路径；有特殊脱敏要求的场景通过自身 `record` 钩子验证后写入 `test/fixtures/traces/`，不要在驱动中按场景名分派。
- 每次运行会把测试根目录整体删除重建（持有咨询锁时锁文件本身除外，见「并发运行隔离」）；默认产物位于当前仓库或 lane 的 `.weir/it-root/`（已忽略、不入库）。lane 清理时该 scratch 随 `.weir/` 归档到主仓库的 `.weir/lanes/<lane-id>/`。

### 任务续推与官方 Timeline

先用[安装版对照](../../plugins/weir-test-harness/spikes/timeline/README.md)区分四种情况：主动不挂载官方包、默认替代 Todo、允许共存、同轮撤回 Todo。对照保留原版误推和漏推的证据，回归则以**修复后的行为**断言：未挂载时未完成清单仍推进，只有树时漏做的工作得到一次复核，已有明确完成的树不会再被旧清单唤醒。官方包确实缺席时，依赖项须带原因标为 `SKIP`，不能用缺席对照或回放冒充增强验收。

在仓库根运行 `node plugins/weir-test-harness/spikes/timeline/accept.mjs` 可单独执行针对目标安装版的严格验收。它在常规注册场景基础上逐组核对版本，要求实际加载官方包的正例通过；未指定录制目录时不会覆盖回放。

显式派工验收针对 DSH 和官方 Timeline `0.3.0-rc.4`，与 RC2 历史夹具回放分开。复现同目标追加要求、已有分组下新增任务、顶层追加和后台命令结束后的混合派发，既要看到合法任务在首次调用启动，也要看到暂停时受影响的批次零启动。单独核对主任务没有因此多发复核、错误重试或可执行交接。跨轮指引与单项、列表查询另见[系统段验收](../../plugins/weir-test-harness/spikes/cross-turn-doctrine/README.md)。

两个生产预设各自在独立根运行；镜像和非 Weir 是另外的对照。核对工具目录、最终回执、投影水位、投递来源、原消息 ID、模型请求和结算后的静默期，而非只看最后一句回答或退出码。退避使用缩短的真实时钟，区分供应商请求级重试和 Weir 另起回合；默认延迟序列另用产品单测验证。用户已有输入时不替宿主重发。子代理报告、后台全文拉取、监督信号和交接分别计数；可恢复的暂停不是整组终结，压缩前被用户抢先不应再有交接唤醒。

原始观测只留在隔离根；入库的是去除本机路径和运行身份的回放，使用和实跑相同的断言。实际桌面交互还要用隔离的用户数据和工作区验证双语、面板键盘操作、定向继续、设置保存和重启提示，不能以镜像或服务快照代替。

### 计划压缩回归

`planned-compaction` 通过开发专用父工具维持真实运行区间，避免 headless 在受测 Agent 首次 idle 时提前退出。受测 Agent 使用真实模型工具派发：未完成 todo → 充分历史 → `compact_context` → 工具结果 → `turn/end` → 原生 `compaction/start/summary`、replacement checkpoint、`compaction/end` → 下一次模型请求实际消费摘要和续推 → 完成 todo。窗口设为 1,000,000，低于原生 auto 阈值；不以单纯 inbox 插入代替恢复证据，不 mock 压缩服务。父工具有 15 秒失败 watchdog，并始终 dispose 受测 Agent。

成功闸门同时核对同一 subject 的原生 `event.seq` 顺序、start/summary/checkpoint/end 的同一 `compactionId`、checkpoint 的 `surfaceOp.op === 'replace'` 与 summary shadowed range 一致，且 `sourceEventSeqs` 包含 start 和 summary。消费证据必须是 trace 中位于原生 end 之后、由 DSH `GenerateOptions.sessionId` 标识为该 subject 的 main 请求，并包含该 replacement 的 message id 与 context-guard 生成的恢复消息；append-only checkpoint、提前请求或其他会话的消费均不能通过。父区间完成还要求退出码为 0，不能用绿色行为掩盖异常退出。

同族 `-busy` 使用真实竞争 maintenance，`-wake` 让已有运行时消息抢先，`-cancel` 在原生压缩开始时中断，`-hard` 验证硬阈值。`-noop` 在模型工具结果之后的 serial stopping 边界，用带完整 `sourceEventSeqs` 的原生 `user/message` replacement 制造只剩一个不可拆节点的表面；这是显式外部改写夹具，随后由真实 DSH selector 返回 null，不是 mock 压缩结果。busy/wake 还实际调用 idle Stop 并投递后台通知，断言没有 Weir todo 自动续推。

首轮工具定义成本用同一真实请求 header、仅替换旧/新 `compact_context` schema 交给 DSH tokenMeter：当前记录为 **13,762 → 13,746（−16）估算 token**。这是宿主启发式估算，不是供应商计费或 tokenizer 精确值。

### jobs-aware-todo 生命周期回归

`jobs-aware-todo` 使用开发专用外层 owner R 的前台工具创建受测父 P；P 仍按原流程写 pending todo、委派后台子 C、结束自己的回合。R 在 `P.whenIdle()` 返回后先读取 P 原生日志，确认 completed 回合、pending todo、无续推，再用 `jobs.get(id, P.session.id)` 确认 C 实际仍为 running；P 的日志、inbox 和模型请求三个通道都必须无 todo continuation。只有此后 R 才调用 `jobs.wait(id, 15000, P.session.id)`，并要求真实 completed；超时仍为 running 绝不算成功。结算必须是 producer、awaited，父回合 seq 不变，随后 R 清洁退出。

这修复了旧场景根 P 先 idle 导致 headless 提前 teardown、取消 C 时退出码 1 的装置问题，不修改 DSH 或产品续推代码。原有五项行为与 `run.code === 0` 均保留/加强，另加四项原生观测，共 10 项。移除产品 stopping 决策的 jobs-aware 守卫作反证时，clean exit 仍通过，但日志/inbox/model 的续推禁令和父先结束条件失败（4/10、退出码 1）；恢复后 10/10。录制夹具与 `jobs-aware-todo.test.js` 另验证缺证据、提前完成、等待超时、非 producer/非 awaited 结算和非零退出码都不能通过。后台结算后普通 todo 恢复仍由产品单测覆盖，本探针以 awaited settlement 避免另一条原生唤醒。

### 原会话绑定恢复回归

`node plugins/weir-test-harness/run.mjs editlock-binding-reclaim`（从仓库根运行；装有桌面应用的 macOS 无需设 `WEIR_IT_DSH_EXEC`，装置会自动发现其 CLI，见「运行时选择」）启用测试组合中的真实 Edit Lock 行与开发专用探针。探针在真实 AgentFactory 的 setup 阶段先建立远程通道，故意延迟 nonce 登记与旧通道清理；随后 dispose/resume 同 Session ID，使 publisher-local 挂载先失败、状态工具只读报告，再补充宿主旧身份并经真实 `/edit-lock retry` → `/edit-lock resume` → 受管 `write` 恢复。

10 项断言包含：两代真实 Agent、serving/unknown 拒绝、原对象工具不重装、绑定后仍 interrupted、失败诊断清除、锁/generation/manager incarnation/publisher reservation 不变、迟到 EOF 与第三会话可用。旧产品路径上为红（`agent has no authenticated edit execution`，2/10），新实现为绿（10/10）；回放证据收在 `test/fixtures/traces/editlock-binding-reclaim/`。组件级补充 `edit-lock-cross-mode-safety.test.js`、duplicate-binding/attestation 套件，覆盖延迟/失败 durable ACK、未决围栏与恢复/保留预算、poisoned manager、跨进程/无 token，以及最终 start await 后申请者失效：必须 revoke＋forget，不能残留 release 清理权限。此场景不是 GUI 人工验收，也不把超时或管理员 override 当作静止证明。

## 配置

装置的输入全部是环境变量，由 `run.mjs` 在派生 headless 进程时设置；单独调用时以下变量有平台默认值。

| 键 | 默认值 | 说明 |
|---|---|---|
| `WEIR_IT_ROOT` | `<仓库或 lane 根>/.weir/it-root` | 从装置自身安装位置推导，与 cwd 无关；显式环境变量原样覆盖。profile/home/ws/trace 全在其下 |
| `WEIR_IT_NODE` | 捆绑运行时绝对路径（按平台推导） | 启动 profile 的解释器 |
| `WEIR_IT_PNPM` | 捆绑 pnpm 绝对路径（按平台推导） | 生成 profile 后做 `link:` 安装 |
| `WEIR_IT_DSH_EXEC` | 未设置（自动发现，见下方运行时选择） | 自包含 CLI launcher（如桌面应用的 `runtime/cli/bin/dsh`），直接 spawn；**不检查是否存在**。优先于 `WEIR_IT_DSH` 与全部候选 |
| `WEIR_IT_DSH` | 自动发现（见下方运行时选择） | 被启动的 `dsh` CLI 入口（`.js`，即 `lib/bin.js`），配合 `WEIR_IT_NODE` 引导 |
| `WEIR_IT_SCENARIO` | `deepwork` | 场景 id（驱动注入，mock 读取） |
| `WEIR_IT_TRACE` | `<IT_ROOT>/trace.jsonl` | 该场景的 trace 输出 |
| `WEIR_IT_FIXTURE` | `<IT_ROOT>/ws/fixture.txt` | `hashline`/`robash` 的磁盘夹具 |
| `WEIR_IT_TSFIXTURE` | `<IT_ROOT>/ws/probe.ts` | `lsp` 场景的 TS 夹具 |
| `WEIR_IT_WINDOW` | `128000` | mock 模型上报的上下文窗口（`pressure` 用它把阈值压小） |

### 运行时选择

表格里的两条 `dsh` 变量是**覆盖**，不是前置条件：装置先自动发现，发现不到才要求显式指定。解析逻辑集中在 `src/launcher.js` 的 `resolveDshLauncher()`（纯函数，注入 `env`/`platform`/`exists`/`home` 即可单测）。

**1. 自动发现（默认路径，无需任何环境变量）**——按序尝试，命中即返回；候选必须 `exists` 通过才被采用：

| 顺序 | 平台 | 候选 | 启动方式 |
|---|---|---|---|
| a | POSIX | `/tmp/dsh-src/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js` | `node`（`NODE <bin.js> …args`） |
| b | POSIX | `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` | `exec`（直接 spawn） |
| c | POSIX | `~/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` | `exec` |
| a | win32 | `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` | `node` |
| b | win32 | `%ProgramFiles%\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js` | `node` |

`/tmp/dsh-src` 是 AGENTS §2 登记的**易失参考**，它只是历史优先的第一候选：它消失不再让整套测试失效——桌面应用内的 CLI（b/c，macOS；win32 的 app.asar 树）在装有应用的机器上本来就在。`~` 取自 `os.homedir()`；win32 的 `%APPDATA%` 缺省为 `<home>\AppData\Roaming`，`%ProgramFiles%` 缺省为 `C:\Program Files`。

**2. 显式覆盖（依次尝试，命中即用）**

- `WEIR_IT_DSH_EXEC`：自包含 launcher（例如桌面应用的 `runtime/cli/bin/dsh`），直接 spawn；**不检查是否存在**——显式覆盖视为调用方负责。命中来源记 `env:WEIR_IT_DSH_EXEC`。
- `WEIR_IT_DSH`：CLI 入口 `.js`（`lib/bin.js`），配合 `WEIR_IT_NODE` 引导。命中来源记 `env:WEIR_IT_DSH`。
- 显式覆盖优先于全部候选，且 `WEIR_IT_DSH_EXEC` 优先于 `WEIR_IT_DSH`；空串/纯空白视为未设置。

因此在**装有桌面应用的机器上 `WEIR_IT_DSH_EXEC` 不再是必需**：不设任何变量即可跑（自动发现到 b）。`run.mjs` 启动时打印命中来源与路径，便于确认到底用了哪一个：

```
[setup] dsh launcher: candidate:/Applications/DeepSeek Harness.app -> /Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh (exec)
```

**3. 全部落空时**：`run.mjs` 在 `main()` 开头解析 launcher，失败即把完整诊断打到 stderr 并 `exit 1`——在 `setup()` 清空测试根之前、在任何场景启动之前。不会再出现「每个场景一条 `MODULE_NOT_FOUND`、`requireStack` 为空」的假象。错误原文形如：

```
no dsh launcher found: cannot locate a dsh CLI to boot the headless integration profile.

Set one explicitly:
  WEIR_IT_DSH_EXEC  a self-contained CLI launcher (spawned as-is), e.g. the desktop app:
    WEIR_IT_DSH_EXEC="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
  WEIR_IT_DSH       the dsh CLI entry (lib/bin.js), booted with WEIR_IT_NODE

Candidate paths tried on platform "darwin" (none exists):
  candidate:/tmp/dsh-src: /tmp/dsh-src/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js
  candidate:/Applications/DeepSeek Harness.app: /Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh
  candidate:/Users/<user>/Applications/DeepSeek Harness.app: /Users/<user>/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh

Install the desktop app (its CLI is the launcher shown above), re-extract DSH to /tmp/dsh-src,
or point WEIR_IT_DSH_EXEC at an existing launcher.
```

**运行时必须与 bundle 的 peer 区间相容（Windows 必读）**：`%APPDATA%\npm` 里全局安装的 `dsh` CLI 未必与桌面应用同版本。先用 `--version` 核对[产品清单](../../plugins/weir-harness/package.json)的 `engines.dsh` 与 `peerDependencies`。不兼容时插件行会被版本闸门禁用（stderr 出现 `disabling profile plugin row … is incompatible with dsh …`），不应将这种环境错误当作产品回归。把工具链指向正在使用的桌面运行时：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'   # 让 Electron 以 node 身份跑 CLI
$env:WEIR_IT_NODE = '…\DeepSeek Harness.exe'
$env:WEIR_IT_DSH  = '…\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
node run.mjs [scenario …]
```

`resources/runtime/cli/bin/dsh.cmd` 是同一入口的批处理包装；`execFile` 不能直接执行 `.cmd`，所以上面把解释器（`WEIR_IT_NODE`）与入口（`WEIR_IT_DSH`）拆成两个变量。生产 profile（`desktop`）由 Electron 应用独占，headless 不得直接启动它（`dsh: error: profile "desktop" is managed exclusively by the Electron application`）——验证发布产物请另建一个临时 profile。

**自动发现与这条注意事项的交互**：win32 的候选 a 正是 `%APPDATA%\npm` 那份全局 CLI；版本不相容时它仍会被自动选中，于是又落回「插件根本没挂上」的大面积失败。因此在 Windows 上验证 Weir 请显式给出 `WEIR_IT_NODE` + `WEIR_IT_DSH`（或指向桌面应用自包含 launcher 的 `WEIR_IT_DSH_EXEC`），不要依赖自动发现。

## 设计细节

### 平台可移植性契约

装置必须在 macOS 与 Windows 上给出**同一套断言语义**。为此三条纪律：

1. **路径一律「环境变量覆盖 → 默认值」**。测试写根由 `src/it-root.js` 的 `defaultItRoot()` 从 `import.meta.url` 推导（包目录上两级 + `.weir/it-root`），`run.mjs`、`src/mock-kit.js`、`src/event-tap.js` 共用；主仓库与 lane 各自解析到自己的根，不依赖调用目录。依赖旧位置的本地脚本须显式设置 `WEIR_IT_ROOT`。工具链路径仍按平台提供默认值。`cordis.patch.yml` 的 `workspaceRoot` 与 LSP mock 路径由 `WEIR_IT_ROOT` 注入、解释器用 `!!js process.execPath`，不另复制默认值。
2. **shell 命令走具名操作，不写字面命令**。受管代理拿到的只读 shell 按平台选择：win32 → `pwsh`，其余 → `bash`（与产品侧 `readOnlyShellName` 同源约定）。因此 mock 不能硬发 `bash` 命令。`src/shell.js` 导出：
   - `shellToolName(platform)`：平台工具名。
   - `shellCommand(operation, platform, args)`：把具名操作渲染成该平台的命令。
   - `SHELL_OPERATIONS`：全部合法操作（`echo-only` / `echo-and-wait` / `wait` / `stay-busy` / `remove-file`）。
   它**刻意不是通用 shell 翻译器**：只覆盖场景真正用到的动词；每个参数都过严格语法校验（标记与文件名只允许 `[A-Za-z0-9_][A-Za-z0-9_.-]*`，秒数必须是非负整数），因此场景字符串无法夹带 shell 语法。动词与校验器分居 `POSIX_BUILDERS` / `WIN32_BUILDERS` / `ARG_VALIDATORS` 三张同名表，契约测试钉死三表键集一致——因此“新增动词却忘了写校验”在结构上不可能。新增动词 = 三张表各加一项 + 在 `test/shell.test.js` 加命令字面量用例。
3. **断言里的工具名按平台取**。例如 `rehydrate` 场景断言"受监督成员的工具面不含 `send_message`、但含只读 shell"，这个 shell 名必须平台化（`run.mjs` 的 `READONLY_SHELL`）。

### 沙箱语义镜像（S23）

profile 的 patch 层把部署级 `workspaceRoot` 钉到 `<IT_ROOT>/outside`，即**会话工作区之外**。原因是 `writableRoots(workspace-write)` 永远包含 `/tmp` 与 `tmpdir()`，只有当测试工作区落在所有无条件可写根之外时，"某个写入点漏传 per-call policy"这类回归才会真的复现成一次拒绝。`hashline` 场景靠这条观察沙箱拒绝标记与提权提示。

因此**不要**把 `WEIR_IT_ROOT` 指到系统临时目录——那会让该场景静默失去检出能力。

### 与预设 realm 结构的镜像

测试 patch 把压缩子组嵌入 `weir-it-editing`，与两个生产预设的 `delegation` 组同样隔离 `compaction`、`toolResultPruner`、`weirCompactionCoordinator`、`weirTaskExecution`、`weirSupervisionEvidence` 等服务。按 [AGENTS.md](../../AGENTS.md) §3.3 同步维护。镜像在 Host 层运行，不能证明生产组合有效。`preset-delegation-surface` 另行验证生产预设；[任务自动续推](todo-continuation.md)的宿主对照分别记录真实预设选择、Host 工具目录及模型请求。

### 真实 fork 通道镜像（S51）

`blackboard-fork` 必须走宿主**真实**的 fork RPC，否则这道门禁会在宿主改变 fork 形状后继续全绿（DSH 0.2.2 的独立 fork 就是这样静默失效的）。为此 patch 层按 `WEIR_IT_BLACKBOARD_FORK=1` 追加三条行，镜像 web-app 的 `session-controller` 组合：

- `weir-it-fork-workspace`（`@deepseek-ai/dsh-workspace`）——提供控制器 inject 的 `workspaceRegistry`；
- `weir-it-file-uploads-stub`（`src/file-uploads-stub.js`）——只实现 `registerAgentResolver`/`resolve`/`bindPrompt`/`retirePrompt` 的 dev-only `fileUploads` 桩。生产提供者 `dsh-client-file-upload` inject web-only 的 `connection`，headless 永远 pending，所以不能让那一行顶替；桩行必须排在控制器行之前；
- `weir-it-session-controller`（`@deepseek-ai/dsh-api-session-controller`）——控制器本体。

探针用 owner peer 调 `typertGateway.dispatchRpc('session/fork', { args: { request: { sessionId, atSeq } } }, peer.signal, peer)`，并断言宿主真实形状（子会话头部无 `parentSession`、`isSeeded` 为真、`agents.create` 的 `meta` 不含来源字段）。宿主下次改形状时这条断言会失败，而不是让 fork 黑板重新静默变空。

## 边界与失败语义

- **mock 的严格供应商校验**：`mock-llm.js` 在每次请求前检查每个工具的 `parameters.type === 'object'`（`deferLoading` 的除外），不合规即抛 `Invalid schema for function '...'`。这是 S12 事故的防线——新工具 schema 不合规会让 headless 测试直接失败，而不是留到真实供应商那里才炸。
- **trace 永不阻断测试**：mock 与 event-tap 的写盘都在 `try/catch` 里，失败即忽略。缺 trace 的后果是断言失败（信息更少），而不是测试崩溃。
- **`mcp-connectors-dual-mode`**：禁用 Connectors 前记下模拟 stdio 日志切点。禁用后只读库存，最多等 15 秒，要求 `legacy_srv` 为 `mounted` 且切点之后收到它的 `tools/list`；旧日志、其他服务就绪或仅登记均不算成功。探针不启动服务、不等整棵加载树，超时按切换失败处理。仍核对禁用前无 Classic 进程、注册表字节不变和同会话工具可见性。
- **`timeline-dispatch` 的 `collect`**：`delegate` 回执须有准确的 Job；异步准备偏好切片时，子代可以尚未创建。回执中已出现的 spawn 必须与子代、Job 和 `one-shot` 通道一致。探针在子代 `turn/start` 同步读取父会话的委派事实，首步前必须已有唯一匹配项。`idle` 和 `settled` 都在整段派发之后，不能补证启动时序。仍核对结算、唤醒、`job_output` 和任务完成。旧版 rc.4 录制没有启动快照，仍要求回执已有准确的子代 spawn ID，并核对后续完整关联。
- **`rehydrate` 是两阶段**：phase 1 让一个成员停在 `blocked` 后进程退出；phase 2 用**同一个 session id** 在新进程里接管（协调器注册表为空），断言注册表能从 audit JSONL 重建并恢复被阻塞的子成员。
- **`robash` 的拒绝证据是平台平行的**：POSIX 侧断言 `rm` 被拒，win32 侧断言 `Remove-Item` 被拒——两者都命中各自的默认 deny 列表，是平行证据而非同一条。**覆盖边界要说准**：win32 上被拒绝的是*写命令本身*（守卫在派生前就否决），而*放行*那一跳执行的是真实 pwsh（标记经真实工具结果回传）；因此未被覆盖的是 pwsh 侧的写入行为，不是 pwsh 本身。
- **不覆盖**：真实语言服务器行为（`lsp` 用脚本化 mock 服务器）、GUI/桌面链路、真实供应商调用。
- **平台等待原语的端到端覆盖（已修复）**：`wait` / `stay-busy` 在 win32 渲染为 `Start-Sleep`。该 cmdlet 一度只在 bash 侧有对应物（`sleep`）、pwsh 侧两张表都没有，因此“同一个等待操作 macOS 放行、Windows 拒绝”。现在两侧都放行（`Start-Sleep` 入 pwsh 白名单 + `sleep` 登记为内建只读别名），且 `robash` 子成员的命令体改为一发 `echo-and-wait`，使它成为该修复的端到端钉。**覆盖边界要说准**：`robash` 场景使用装置镜像，**不加载产品 bundle 与预设 patch**（bundle 仅作 `link:` 依赖供模块解析，profile 自己的 patch 写为 `[]`，其 settings 行也不含 robash 键），因此实际生效的是**模块默认值** `DEFAULT_ROBASH_PWSH`。该场景看不见预设 patch 行的缺失；镜像行由 `test/robash-whitelist-parity.test.js` 守护，别名行由 `robash-guard-pwsh.test.js` 的别名语料守护。
- **审计词汇单源与 `supervision/<kind>` 子事件**：审计类型词汇的唯一权威来源是产品侧 `weir-harness/src/shared/audit.js` 导出的 `AUDIT_TYPES` 冻结注册表；event-tap 经相对跨包 import 消费它（link 安装下可解析，每次 IT run 即实证），手抄清单已删除。关于动态子事件：`delegate` 的协调器在 `weir/supervision` 之外还发射 `weir/supervision/<kind>` 子事件。经查证，cordis 的事件分发按**精确事件名**解析监听器（`dispatch` 以 `this._hooks[name]` 对象键查找），**不支持前缀/通配订阅**，因此 tap 无法用一个订阅覆盖 `supervision/*`。结论：已知子类在 `audit.js` 登记为 `AUDIT_SUBTYPES` 导出（当前 7 种：spawn/seal/settle/group-settled/resume/terminate/group-released），event-tap 逐项展开订阅；`test/audit-types.test.js` 把协调器 `onFact` 的 kind 集合钉成与注册表一致，新增子类不登记即红。
- **等待一律走交错容忍原语**：场景驱动等待异步子代理/后台结算事件时，禁止用最后一条消息的 role 或内容（`lastRole`/`lastOfRole` 门控）决定「继续等还是结束回合」——DSH 注入的 runtime-context 快照以 user 消息入场，可能插队在 tool result 与下一请求之间使门控错位， mock 落 `unhandled` 兜底、父回合提前结束，headless 随 quiescence 退出时子代理仍在跑（S10.6；判例修复 `19adab0`/`3959f40`）。等待决策由 `mock-kit.js` 的 `waitForMarker(history, markers, budget)` 单点产出三态：标记齐 → `advance`；未齐且预算未耗尽 → `wait`（一发 1s `echo-and-wait`，盖 `WEIR_WAIT_<n>` 递增标记）；预算耗尽 → `exhausted`——只有此时才允许 `unhandled` 兜底。重试计数从历史中的等待标记重建（mock 的 `decide` 保持纯函数，无进程内状态）；标记文本由 kit 常量单点生成/解析，驱动不得手写。**门控标记必须是结果签名而非裸词，且必须真的会进入 transcript**：系统提示（doctrine 等）以 system 消息渲染进历史，其中的散文措辞（如 'continuable child'）会让裸词门控提前命中；而 `message-text.js` 只渲染 text 块——工具调用的**参数**（提示词、写入内容）从不出现在 transcript 里，只有 user 消息、助手文本与 tool result 文本可见（`continuable` 的发送守卫因此钉在 send_message 的结果文本 'message delivered to agent'，`editlock` 的权威文件探测钉在拒绝文本 'not editable'）。已转换的承重等待/回合存续门控：`rehydrate`（phase-1 blocked 通知 + phase-2 group-settled 两段）、`escalate`、`delegate-preflight`（组结算等待 + 末段观察）、`continuable`、`robash`、`delegate`、`child-prompt`（三者原门控错位会导致无守卫的重复委派）、`editlock`（回合结束通知应答 + write 派发）、`lifecycle-inheritance`（组结算等待）。逐文件审查后**保留**的用法（非承重：纯同步序列、或 `lastOfRole` 按 role 回扫本就免疫 user 插队、或急停分支）：`hashline`、`lsp`、`deepwork`、`skill-composition`、`capstore`、`apply-transaction`、`worktree`、`notify-worktree`、`worktree-watch`、`preset-defaults`、`capability-presets-surface`、`mcp-gateway`、`cold-session`、`resume-incarnation`，以及各探测场景的 `*_PROBE error` 急停。
- **并发运行隔离**：同一 checkout 内并发执行多个 `run.mjs` 不得共享可变运行期状态。默认 IT root 由咨询锁 `<root>/.run.lock`（O_EXCL 创建，内容为 pid + ISO 时间）声明占用：锁被**存活**进程持有时，本次运行改用私有后缀根 `<root>-p<pid>` 并向 stdout 响亮提示一行，启动清空只作用于本次实际使用的根；锁持有者已消亡（pid 不存活或内容不可读）时静默接管；进程退出（含异常路径）删除自己持有的锁。显式 `WEIR_IT_ROOT` 完全绕过锁逻辑（调用方自负隔离责任）。**后缀根不自动清理**（留痕可查），堆积目录由人工删除或 `git clean` 处理；该锁是同 checkout 进程级咨询锁，不防跨 checkout/跨机器并发。
- **回放夹具自包含契约**：每个入库的回放夹具必须自包含——其 replay 断言消费的全部文件（夹具根 `run.json`/`trace*.jsonl`、ws 顶层、`ws/.weir/` 递归）必须受 git 跟踪，回放结论不得依赖录制者磁盘上的未跟踪文件。`.gitignore` 对 `.weir/` 的全局忽略由一组覆盖**全部**夹具 ws 的通配规则放行（逐级：`!**/ws/.weir/` 放行目录本身 → `**/ws/.weir/*` 重忽略内容 → 放行枚举内种类 `audit.jsonl`、`worktrees/` → `worktrees/*` → `worktrees/lanes.json`），**禁止再写逐夹具手工例外**。可入库状态文件种类枚举单点声明在 `test/fixture-selfcontainment.test.js` 的 `TRACKABLE_WEIR_STATE_KINDS`，与通配规则一一对应；**新增种类 = 改枚举 + 加规则**，二者背离即红。判定通道：规则侧用 `git check-ignore --no-index` 探针断言每个夹具 ws 下枚举种类可入库、枚举外种类保持忽略；文件侧枚举每个夹具目录的全部文件，默认 `git check-ignore`（索引感知）抓「未跟踪且被忽略」的静默丢失类，`git ls-files` 抓「未跟踪」的漏提交类，均点名场景与相对路径；另断言 `ws/.weir/` 下不存在枚举外却未被忽略的文件（防 recordRun 把垃圾塞进暂存候选）。**record 义务**：重录夹具后必须连同产出的 `ws/.weir/` 状态一起 `git add` 提交——漏交时 conformance 测试当场红（历史事故：`worktree-watch`/`editlock-stale-sweep` 的 `ws/.weir/` 从未入库，全新 checkout 回放必红；另有少量历史夹具经 force-add 入库且保持枚举外忽略，回放不受影响）。

## 测试

### 双预设新会话退役回归

从仓库根运行 `node plugins/weir-test-harness/run.mjs preset-retirement`。`weir` 和 `weir-creative` 分别启动隔离的生产组合，在新会话 `setup` 中挂载预设，检查实际挂载与会话选择一致。用 `/capabilities` 选择普通 Skill 并 Apply，核对命令目录、Typert 注册表、预设服务和会话投影中没有旧自定义模式入口。正常能力接口及具有当前水位的 Todo 投影必须同时可用。

空系统段未必发送给模型，因此既检查装配中的段和变量，也按会话 ID 检查实际首请求及工具执行后的下一请求。两次都要有编排指令、读写和委派工具，无模式指令、切换通知或 `apply_patch`。模型调用 `todo_write` 后，下一请求须收到完成回执，投影也须显示任务已完成。缺少任一预设、观察或回执不能通过。该场景只测新装，不以此代替旧会话升级或客户端验收。

### 工具目录与委派纠错

- 产品侧的 `test/tool-contract-inventory.test.js` 按两个生产预设的插件行分别收集注册来源，逐名对照 38 个自有工具的独立声明与正反例。`test/tool-contract-gates.test.js` 在隔离会话中检查条件工具的可见性、查询和撤权后保留的执行入口。单次请求中的工具数不能代替这个并集。
- `pnpm --filter weir-test-harness run test:integration delegate-contracts` 运行真实隔离宿主，以确定性模型分别驱动两个生产预设。每个预设独立测试单项空占位、双目标拒绝后只删 `agent`、非法末项、普通批量部分成功。逐次核对调用 ID、下一请求可见结果、子代原任务和回执、Job 注册与监督及车道审计。
- 目录归属检查在原生会话创建的 `setup` 中先挂载预设，确保 `agent/created` 能安装托管 `write`；对照预设 `qa-foreign` 仅继承宿主写入器且无 `delegate`。创建后才选预设的 `preset-delegation-surface` 只能证明其自身检查的委派表面，不能证明托管写入器来源。
- `test/fixtures/traces/delegate-contracts/` 只保留回放所需的脱敏事实。离线测试还会改坏回执关联、写入器来源、任务正文、启动数量和顺序等证据，确认断言能发现回归。模拟模型按提示改参不代表线上模型一定会自行纠错。

### 托管编辑器的沙箱权限

运行 `node plugins/weir-test-harness/run.mjs managed-editor-sandbox hashline editlock-hashline-negatives`。只有新场景的隔离子进程设置完整访问。`weir` 和 `weir-creative` 分别在新目录、新会话的 `setup` 中挂载生产预设。探针按会话解析 `danger-full-access` 和审批策略 `never`，检查回合内策略未切换、会话中没有 `approval/asked` 或 `approval/decided`。`never` 表示拒绝审批请求，并非自动批准。

模型用 `write` 创建文件，再从另一文件的 `read` 结果复制锚点执行 `hash_edit`。两次写入都带 `workspace-write` 和非空理由。最后把读取的连续两行连同前缀交给 `write`，要求托管写入器拒绝回显且不创建第三个文件。每步只尝试一次，按调用 ID 核对参数、工具结果和下一请求中的回执，另从磁盘核对最终字节。原有场景仍检查窄沙箱和编辑保护。离线夹具仅保留脱敏证据；删除结果、替换生效模式或改坏回执都会让回放失败。

### 通用测试

- 单元测试（`plugins/weir-test-harness/test/`）：`shell.test.js` —— 钉死平台工具名、五个操作的 POSIX/win32 命令字面量、输入卫生（未知操作/未知平台/非法秒数/可夹带语法的标记与路径一律抛错），以及**三张表键集一致**（每个动词在两侧都有 builder、且都有校验器）；期望值是独立字面量而非重算。`scenario-registry.test.js` —— registry 条目齐备性（id/prompt/decide/assert、id === 文件名、id 集与顺序钉死）。`decide-brains.test.js` —— 进程内直调各场景 `decide`，断言 chunk 序列关键点（不启动 headless profile；mock 的 decide 逻辑首次有单测）。`assert-replay.test.js` —— 录制 trace（`test/fixtures/traces/`，入库）经 `makeRunView` 回放各场景 `assert`，结论与原始运行一致，且 fixture 的 trace key 集与当前 writer 一致性校验（形状漂移即红）。`audit-types.test.js` —— 三路 conformance：tap 订阅集 === `Object.values(AUDIT_TYPES)` + `AUDIT_SUBTYPES` 展开、产品 emit 文件不得携带注册表外字面量、协调器 `onFact` kind 集 === `AUDIT_SUBTYPES.supervision`。`trace-extract.test.js` —— 每请求恰好一次 extract、trace record key 集与迁移前一致。`jsonl.test.js` 与 `message-text.test.js` —— 共享 helper 的容错与双形态语义。
`fixture-selfcontainment.test.js` —— 回放夹具自包含 conformance（契约见「边界与失败语义」）：通配忽略规则对每个已注册场景的夹具 ws 恰好放行枚举内状态文件种类、夹具消费文件全部受 git 跟踪、`ws/.weir/` 下无枚举外未忽略文件。
`wait-primitive.test.js` —— 交错容忍等待原语直测：标记出现即 advance、未现即 wait（盖递增 `WEIR_WAIT_<n>` 标记）、预算耗尽才 exhausted、重试计数从历史重建、尾随快照不错位。`run-lock.test.js` —— 咨询锁行为：占用分流（含响亮提示行）、残锁/垃圾锁静默接管、退出只删自己的锁、显式 `WEIR_IT_ROOT` 绕过（源码钉住 run.mjs 接线）。`launcher.test.js` —— dsh launcher 发现契约：`WEIR_IT_DSH_EXEC` > `WEIR_IT_DSH` > 候选的优先级、显式覆盖不检查存在性、POSIX/win32 候选顺序与 `source` 命中标签、全部落空时错误消息包含两条变量与每个真实尝试路径；全部用例注入 `env`/`platform`/`exists`/`home`，不 spawn 任何进程。
- 默认根契约：`it-root.test.js` 断言根为包目录上两级下的 `.weir/it-root`，三处消费者引用同一 helper、默认值一致且显式覆盖不变。产品 capability-store 的单进程测试注入可编程 liveness 替身；独立 process 套件先探测 Node/ps 派生能力，不可用时逐用例显式 skip（附原因），可用时执行真实跨进程竞争、SIGKILL 恢复和 ps 探测。
- 集成测试：`pnpm --filter weir-test-harness run test:integration` —— 装置自身就是那一层；实际场景集合与顺序以 `src/scenarios/index.js` 为准。
