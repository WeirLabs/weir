# Timeline 宿主探针与联合验收

## 历史对照：RC2 任务续推宿主基线

冻结对象：`245d4eb0`（Weir 3.0.3）。这是独立红例，不是 registry 验收；脚本按目标行为断言，旧版本失败不作为以后应通过的行为。每个组合一个新进程、独立 `.run-*` 目录及 profile；只链接两个本地包，不安装依赖，不继承凭据。安装版 CLI 要求绝对 `TMPDIR`，本装置用本次运行根，另用工作目录内的短相对 socket。严禁将装置加入正式 profile。

车道根下用 `load_workspace_dependencies` 的 Node/pnpm 路径，命令举例：

```sh
DEPS="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies"
export PATH="$DEPS/node/bin:$PATH"
export WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
P=plugins/weir-test-harness/spikes/timeline/run.mjs
node "$P" mount
node "$P" absent replace coexist switch
node "$P" controls
TIMELINE_ONLY=weir node "$P" report
node "$P" timer timer-cancel fault native queued retry tree429 pause429 cancel
node --test plugins/weir-test-harness/test/timeline-host.test.js
mkdir -p "$PWD/plugins/weir-test-harness/spikes/timeline/.run-tmp"
TMPDIR="$PWD/plugins/weir-test-harness/spikes/timeline/.run-tmp" node "$DEPS/pnpm/bin/pnpm.mjs" --filter weir-test-harness exec env TMPDIR=spikes/timeline/.run-tmp node --test 'test/**/*.test.js'
```

套件短路径须先在包内建 `plugins/weir-test-harness/spikes/timeline/.run-tmp`；避免长路径 Unix socket 失败。`TIMELINE_ONLY` 可单选 `weir`、`weir-creative`、`mirror`。默认所有组合，报告场景每组约 63 秒。JSONL 每行一个组合，未压缩观测仅在本地 `.run-*/trace.json`。下列记录是实跑摘要，不包含原始工作区、用户消息或真实会话 ID；`mN` 依入队顺序映射原始消息 ID，断言在替换前运行。

- `mounts.jsonl`：外层 headless 仅持有控制工具；独立会话在 `agents.create.setup` 挂载生产预设，交叉验证两个 preset 读面、`profileContext.startedBundles` 和 Host/请求工具差集。镜像不选生产预设。官方包来源用 `installAnchor` 解析，不以开发 profile 为准。
- `sources.jsonl`：每次请求以索引引用 `catalogs`（仅任务工具，逐次与 Agent 作用域比对）。缺席时清单触发一次 `nextStep`。默认替代下故意强发旧调用被拒，纯树 `work` 原版未推；共存和第二次请求途中将官方 `allowTodo` 从 true 更新到 false 时，树已 `done` 仍连推 8 次，故三种增强组合各三项失败。`calls` 由 `tools/result` 取值，不是 mock 发出的调用意图。
- `controls.jsonl`：官方编辑服务仅作为测试输入，控制保存、投递回执和独立用户消息分开，未伪造 Session 记录。仅备注也有 active 卡；完全相同写入成功但 `receipt:null`；复用旧 ID 即使新参数不同也会取回旧卡，投影不变。需要当前批次、调用前后真实变化与最终回执共同核验。`unknown`/`answered` 不是落实，`accepted` 本身不改变叶子；定向落实后旧整树暂停和新继续可同时 `applied`。通知是 user 来源，但没有可把任意 user 消息绑定到保存控制的事务 ID。删除换选、只导入和同进程释放后同 ID `agents.resume` 仅有记录，不证明授权。跨进程重启、fork、GUI 尚属联合验收范围。
- `report.jsonl`：将最短报告间隔设为一分钟，保持真实回合活动，向两次 `timeline-report` 请求返回不合规摘要；`timeline.error` 有值而 v9 reducer 正常，仍能 pull `work`。非主模型错误，不计入主重试。
- `retries.jsonl`：仅隔离 profile 将 Weir 退避缩短为 450ms，按实际时钟等过期并额外观察约 220ms。`native` 在注册 adapter 时开启一次上游重试，其余为零；同一持久错误前检查 `llm/retry`、`llm/retry-started`、`assistant/attempt` 和主模型请求。`fault` 是显式 listener 哨兵，`timer`/`timer-cancel` 是单独的宿主计时器正反对照，来源 `fixture-timer`，不是产品投递。原版 Todo 429 的 `session/event` 错误被宿主容纳，logger exporter 捕获缺少 timer 注入；纯树 429 无预约无投递。`cancel`/`pause429` 因**原版没有预约**仍判失败，不把无投递当取消成功。`queued` 在错误前入两条 nextTurn、一条 nextStep，过期仍保持队列；后续真实输入才按 step+首 turn、第二 turn、新输入交付，不由测试代删重发。`budget` 为现有状态桥报告值，两个生产预设原版可能不同，不是独立计费证明。

## 当前联合验收：Desktop RC4 六组

`accept.mjs` 复用上面的安装版入口和捆绑 Node，严格核对 DSH 与官方 Timeline 均来自 Desktop `0.3.0-rc.4`。省略组名则实跑全部六组；普通集成入口也支持 npm 安装，不等同于 Desktop 验收。前五组保留历史 RC2 回放，**本入口只录制 `timeline-dispatch`**。

```sh
A=plugins/weir-test-harness/spikes/timeline/accept.mjs
node "$A" timeline-plain
TIMELINE_ONLY=weir node "$A" timeline-retries
node "$A" timeline-sources timeline-controls timeline-retries timeline-coordination
node "$A" timeline-dispatch
# 同一候选实跑通过后，录制 dispatch 的全部预设（不可带 TIMELINE_ONLY）
WEIR_IT_RECORD="$PWD/plugins/weir-test-harness/test/fixtures/traces" node "$A" timeline-dispatch
```

- `timeline-plain` 是独立的普通预设，加载 Host 通知，但没有 Weir 树执行插件。它在 `work` 后正常收尾，不应受到任务驱动影响。六组均已登记，回放由 `assert-replay` 和 `fixture-selfcontainment` 遍历。
- 其他五组各跑两个生产预设与镜像。`sources` 核对工具目录、调用/回执和相同水位、唯一来源与补推；`controls` 比较同一进程重新载入、另起 CLI 进程恢复同一 ID 和原生 `sessionController.fork` 后的只读及实际接手。镜像分叉时装置加载名为 `weir` 的空占位，仍靠 bundle 和 Host 工具差集区分，不能算生产根。
- `retries` 用真实 450ms 退避、一档错误预算；核对原始队列、持久结论、上游重试与主任务分别发送、临到期暂停、换实例与最终失败。`coordination` 实跑前台、后台拉取、可续聊、显式组和隐式车道组、压缩交接与新输入竞争。监督延迟 900ms，暂停后留出超过退避的观察期。生产根按安装版 Web 组合关闭 base 的 `tool-jobs`，否则 Host 会另发一条含全文的消息。通知只替换最终系统命令，收集时间与标题，不记录会话标签；通知场景使用 120ms 结算窗口，最后观察至少 1.4s。
- `dispatch` 核对派发边界、子代所见指派、交付与原生 Job 唤醒。`receipt` 先排除失败和重放的写入，再在同一回执完成 A、增加 C 并派发 C；`collect` 在后台交付后核对拉取不等于验收。两例都应在 `done: [1, 2]` 随 `status: done` 写成 `[2, 2]` 后收尾，不多发提醒。ID 和标题去首尾空白，描述、详情和备注保留空白。
- 每次生成 `.run-*`，`trace.jsonl` 含当次观测；`trace.json` 和 `restore.json` 是根内原始记录，均不入库。录制时复用同一断言，先核原始数据，再核别名化结果，不复制工作区、用户目录、日志或凭据。缺少官方包只有安装锚点明确报告 `MODULE_NOT_FOUND` 才记依赖项 SKIP，仍跑未挂载对照，并使联合验收失败。单预设诊断和失败不能覆盖回放。

## 历史录制证据：RC2 候选 6c10023f（五组）

安装版 `0.3.0-rc.2`、捆绑 Node `24.22.3`。全部五组均已登记。上面的 `accept.mjs` 严格验收合计 641/641，另用常规入口重跑 559/559，均零失败、零跳过。差额是严格模式额外逐根核对 82 次目标版本；普通入口支持注册表发现的 Node 树与自包含 CLI，不把另一环境的版本当成目标安装版实证。普通套件仅对确实缺包的依赖项报告 SKIP；严格入口和录制不能跳过。Windows 使用独立命名管道和目录 junction，保留生产通知观察与命令构造、截获 `execFile` 最末跳；只做了该路径单测，未声称 Windows 安装版实跑。

```sh
node "$DEPS/pnpm/bin/pnpm.mjs" --filter weir-test-harness run test:integration timeline-plain timeline-sources timeline-controls timeline-retries timeline-coordination
```

[回放目录](../../test/fixtures/traces/)下各 `timeline-*` 目录仅需 `run.json` 和 `trace.jsonl`。合计 550 个主请求，额外模型通道单独记录。`timeline-root` 保留该根的真实调用、结算、入队、预算及观察窗；主请求以 `seq` 紧邻配对 `timeline-request` 中的用户消息 ID、工具切面与执行摘要。负例见 [timeline-replay.test.js](../../test/timeline-replay.test.js)。

- 暂停时监督已预约 1 次，阻塞后回到 0；只有原生失败结算，不发组终局，隐式车道仍 `working` 并保留绑定。`partial` 对同一叶子派出两个真实子代，一项成功一项 429，主任务只复核一次、停滞而非完成。
- `land` 使用装置根内独立 Git 仓库。子代在真实车道提交；测试扮演用户在真实审批请求上选择合并、保留工作树，分别读取合入前后 HEAD、双亲和子代树。检查待审批与已合入均不自动完成任务，直到主代理复核并实际写入。
- `race` 是维护前收到新用户输入，`requested → cancelled`；`pauseCompact` 是已开始摘要后收到官方暂停，`requested → applied → cancelled`。后者须有真实摘要，两者均不能有交接唤醒。
