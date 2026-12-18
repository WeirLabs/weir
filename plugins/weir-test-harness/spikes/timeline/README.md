# RC2 任务续推宿主基线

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
