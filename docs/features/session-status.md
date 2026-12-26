# Weir 会话编排状态面板（session-status）

> 随时看清 Weir 会话是正在编排、等待子代理回报、等待人工介入还是已就绪，并一键跳转到对应子代理或侧栏工具面板。

## 概述

Weir 是以 Orchestrator 为中心的编排式多 Agent 预设：主 Agent 派发后台任务、可续聊子代理或受监督工作组后，常主动结束当前回合等待子代理回报。在没有统一编排态势视图时，用户很难一眼区分“主 Agent 已结束但子 Agent 仍在后台协作”与“整轮任务真正完成”，也难以理解为什么完成通知尚未弹出。

宿主的只读聚合器（`src/status/`）为通知和会话面板提供同一份编排状态。主回合结束后，如果还有子代理在工作，面板会说明在等什么。

## 用户可见行为

- 在 `weir` / `weir-creative` 聊天中打开 DSH 会话面板，找到 **Weir** 分区。标题、排序、折叠、滚动和停靠由宿主管理。身份未确认或不是 Weir 时不显示。
- **六个互斥阶段**：`running`（运行中）、`waiting_children`（等待子代理）、`waiting_user`（等待你回复）、`needs_adjudication`（待裁决：包括监督阻塞、主任务退避、停滞、待核验或计划压缩挂起）、`error_stopped`（最终失败或中止）、`idle`（空闲）。有效退避不算最终失败。
- **运行与协作**：展开阶段行查看当前来源、[任务续推](todo-continuation.md)状态、等待或停止原因、可用的重试次数与期限、通知和上下文压力。「通知静默期」表示还在等待结果稳定，不表示任务已完成。只有 Todo 当前清单可信且非空时才显示如 `3/5` 的进度；使用 Timeline 时请在官方时间线查看树和报告。暂停或切换会话时不沿用旧倒计时。空闲时不列「就绪」或空清单，有可查记录时点「运行详情」。
- **监督**：受阻优先，其次是自动重试。展开查看组别、车道、状态、摘要与可用耗时；长列表可点「显示更多」。仅在能确认直接父子地址时提供子会话跳转。普通子代理和后台任务仍由 DSH 列出和计数。
- **工具与刷新**：点 [Worktree](git-worktree.md) 或[黑板](blackboard.md)行直达对应右栏页签；右栏未挂载到本会话时只读。窄屏跳转成功后收起宿主浮层。点[编辑锁](edit-lock.md)只在原处展开或收起。点「刷新状态」重新读取，不跳转、不发送消息，也不重试任何写入。外跳箭头表示直达，折叠箭头表示展开。
- **临时提示**：输入框下方只在本会话车道基线变化或监督成员明确受阻时显示一条合并提示，不依赖面板展开。唯一目标可直达，多目标时到 Weir 分区分别处理。自动恢复不告警，提问、审批和计划评审仍在原卡片中处理。仅当宿主交互卡接管输入区时，同一条异常提示临时移至会话顶栏。窄屏时在顶栏控件下方单列一行，例如「基线变动 · 2 项受阻 · 过期 · Weir 分区」，位置说明不可点击。卡片退出后，仍未解除的提示回到输入框下方。两处不会同时显示，单独的交互卡不触发提示。
- **左侧会话列表运行态同步**：
  - 未聚焦的 Weir 会话处于 `waiting_children` 时，共享批量读取器节流调用宿主 `sessions.refreshProjections(sessionId)` 保持原生 `subagentCatalog` 投影更新，从而让 DSH 侧边栏持续呈现原生 Loading 图标；
  - 在受监督退避重试或待裁决等短空窗期，在会话行尾部（`sidebar.session.row.trailing`）与悬停卡片（`sidebar.session.row.hover`）呈现轻量状态点与摘要提示，不伪造主会话 `api-session/status`。
- **按需刷新**：分区与提示共用单会话读取。状态或投影变化、重开面板和恢复可见会触发刷新；活跃时约每 2 秒读取一次，面板里的耗时本地按秒推进。空闲停靠不轮询。页面隐藏或最后一个观察者退出时暂停。
- **暂时读不到时**：宿主已识别 Weir 预设后，分区可显示加载提示。首读失败点「刷新状态」；同会话刷新失败时，旧事实标为过期。工作树、黑板或编辑锁不可用时会分别提示，不用零代替未知。工作树详情仍在加载时，可先显示已确认的本会话计数；空闲时省略零值。会话或预设不匹配时撤下分区和提示。
- **历史会话**：只读观察确认身份后显示「会话未运行」，不从历史推算活跃子代理或当前锁。仅查看这个分区不会激活会话或查询实时命令清单。

## 配置

无独立配置项；遵循 DSH 会话面板偏好。宿主缺少面板时不另建浮层，保留原右栏向导、左栏和独立提示。

## 设计细节

- **跨 Realm 只读桥（`src/status/bridge.js`）**：profile 层的 `weir-notify` 无法直接 `ctx.get(...)` 隔离 `delegation` realm 内的预设服务（`AGENTS.md` §3.3）。`delegate`、`todo-driver`、`context-guard`、`worktree`、`blackboard` 在各自 `apply()` 时注册轻量只读探针回调并在 `dispose()` 反注册；同时提供 `onSupervisionSettled` / `onWorktreeQuestionSettled` 观察钩子。
- **单一真相源聚合器（`src/status/aggregator.js`）**：
  - 汇总 `agents` 运行态、`jobs`（仅 `kind === 'subagent'` 的 `running`/`stopping` 任务）与受监督协调器快照；
  - 通过 `delegate/index.js` 内 `AsyncLocalStorage` 关联的 `jobId ↔ childId` 精确去重，不依赖 label 猜配；
  - 显式排除常驻 `kind === 'bash'` 后台任务与进入 `idle` 驻留态的 `continuable` 子代理；受监督成员处于供应商错误退避间隙（底层 Agent 瞬时 `idle` 但监督态仍为 `running`）时仍归类为 `retrying` 活跃态；
  - 读取黑板条目计数时绕过会抢占写锁或创建规范侧车的事务路径，采用纯只读观测；
  - 状态行只显示会话快照里的计数，未知不等于空板。右栏[黑板](blackboard.md)独立读取列表和正文，在可见期间合并慢刷新与同键申请；右栏的失败提示、重试和持权倒计时不改变会话阶段，状态刷新也不会重放申请或写入；
  - 未加载的会话只经 `sessionQuery.observeSession` 读取必要的静态信息，在 `finally` 中释放。历史记录不能推导当前执行许可或重试；不回扫 `todo/write` 填补空清单、不可用或过期投影。
  - 遮蔽指标来自[上下文跟踪投影](context-pressure-guard.md)：活会话用 `contextGuard` 探针读取当前开关与累计指标；冷会话只读当前格式的投影摘要，有历史时显示累计指标，不推断压力或开关状态。
- **只读 HTTP 视图端点（`src/status/endpoint.js`）**：挂在既有 `weir-notify` profile 行下（复用 `./notify` subpath，避免触发 S19 重启要求），注册 `POST /api/weir-status/view`（单会话完整快照）与 `POST /api/weir-status/sidebar`（最多 100 个会话的轻量批量快照，跳过详情探针与冷读）。
  - **后端时序**：从进入插件算起，每路最多 16 个在途请求，正文最多 64 KiB、256 块，收包限 1 秒，请求合计限 5 秒；不限制宿主预缓冲。单会话聚合另有 1 秒详情预算：活会话并行查工作树与黑板，冷会话只观察、不激活。同挂载同目标的重叠读取合并，迟到观察仍释放；取消、探针卸载或会话换实例后不沿用旧结果。某项不可用时返回 `null`，主阶段和其他可用详情随同一份快照返回，不是客户端分块推送。
  - **工作树计数**：两个预设同时挂载时，只接受持有当前 Session 仓库证据的探针。只读不超过 1 MiB 的账本，不调用 Git、不对账、不备份损坏文件。确认根下尚无账本或没有本会话的活跃车道时活跃数才为零；没有来源证据、归属缺失、损坏或超量时计数未知。工作树面板另走[查看与差异路由](git-worktree.md)，[编辑锁](edit-lock.md)独立查询，总预算为 2 秒。
- **客户端分块与设计系统契约**：
  - `lib/client.status-model.js`：纯状态映射、耗时格式化与秒级推进投影、子代理去重分组、轮询策略与中英双语字典（命名空间 `settings.weir.status`），零 DOM 依赖；
  - `lib/client.status-view.js`：`SessionSurface`、会话读取器与独立左栏批读；`lib/client.weir-ui.js` 提供原生标记行。
  - 会话、车道与编辑锁的读取器各自最多等待 5 秒，同一会话同一来源通常共享一次读取。取消后底层调用未结束的仍占名额，每类每目标至多 2 个、每类总计至多 16 个。侧栏按批次读取，最多 2 个未结束批次。上限耗尽时不继续堆积，旧结果不能刷新新面板。
  - `lib/client.js` 独立注册 `conversation.session.panel.section`、`conversation.composer.dock`、`conversation.session.header.utilities` 与原左栏两个插槽。

## 边界与失败语义

- **纯只读、零会话日志写入**：状态面板不提供终止/重试/发送消息等写操作，后端聚合与端点严禁调用 `session.append`（严守冷读红线 §3.6）。
- **不污染宿主会话状态**：侧边栏同步仅调用公开的 `sessions.refreshProjections(sessionId)`（由宿主控制流裁决，对已就绪投影直接短路）并配合非交互式 `row.trailing` / `row.hover` 装饰，绝不伪造 `api-session/status`。
- **异常隔离**：任一模块探针抛错、端点返回错误或网络中止均不影响其他维度与会话运行；视图保留上次成功快照，页面隐藏时取消在途请求与定时器。
- **参数校验**：`POST /api/weir-status/view` 与 `POST /api/weir-status/sidebar` 对缺失或非法入参直接返回 HTTP `400`（`weir-status/invalid`），不触发任何历史读盘。

## 测试

- 单元测试（`plugins/weir-harness/test/`）：
  - `status-bridge.test.js`：探针注册/反注册、目标过滤、对等异常隔离、监督结算观察者隔离；
  - `status-aggregator.test.js`：六态优先级、四车道 `childId`/`jobId` 去重、排除 `bash` job 与空闲 `continuable`、受监督退避活跃判定、冷会话只读释放、非 Weir 降级、侧边栏批量跳过详情与冷读；
  - `status-endpoint.test.js`：热/冷/非 Weir 会话视图响应、侧边栏批量边界、非法参数 400 拒绝、teardown 卸载路由；
  - `client-status-model.test.js`：六态映射、耗时与通知闸门摘要、轮询开关、去重分组、en/zh 字典键对拍；
  - `client-status-view.test.js`、`client-session-panel.test.js`、`client-worktree-view.test.js`、`client-file-lease-badge.test.js`：真实分块、模拟浏览器载体，验证中英刷新入口、身份切换、冷态与未知、请求共享、迟到及重挂、过期操作禁用与导航；不代替实际窗口检查；
  - `client.test.js`、`client-ui-design-system.test.js`：预设与目标核验、独立注册、分块摘要、宿主滚动与焦点。
- 集成测试：`plugins/weir-test-harness` 的 `notify-orchestration` 场景在真实 headless 会话中验证聚合器在主回合结束、后台子代理运行期准确返回 `phase: 'waiting_children'` 与 `activeChildrenCount: 1`。
