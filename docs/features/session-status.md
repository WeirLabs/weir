# Weir 会话编排状态面板（session-status）

> 随时看清 Weir 会话是正在编排、等待子代理回报、等待人工介入还是已就绪，并一键跳转到对应子代理或侧栏工具面板。

## 概述

Weir 是以 Orchestrator 为中心的编排式多 Agent 预设：主 Agent 派发后台任务、可续聊子代理或受监督工作组后，常主动结束当前回合等待子代理回报。在没有统一编排态势视图时，用户很难一眼区分“主 Agent 已结束但子 Agent 仍在后台协作”与“整轮任务真正完成”，也难以理解为什么完成通知尚未弹出。

本特性在宿主层建立统一的只读编排态势聚合引擎（`src/status/`），让**通知系统**与**会话状态显示界面**共享同一份真相源：在会话顶栏右侧提供紧凑状态胶囊与锚定浮层，在输入框下方状态栏提供可配置开关的紧凑状态气泡，并与左侧会话列表同步运行态提示。

## 用户可见行为

- **仅在 Weir 预设会话展示**：仅 `weir` / `weir-creative` 预设会话渲染顶栏状态胶囊、状态浮层与输入框下方状态气泡；非 Weir 预设会话不渲染任何状态表面。
- **六态互斥阶段视图**：将顶层会话归类为六个互斥阶段——`running`（运行中）、`waiting_children`（等待子代理）、`waiting_user`（等待你回复）、`needs_adjudication`（待裁决：存在受阻子代理、todo 供应商错误退避或计划压缩挂起/受阻）、`error_stopped`（已停止）、`idle`（就绪）。
- **顶栏状态胶囊与锚定浮层**：
  - 会话顶栏右侧工具区（`conversation.session.header.utilities`）渲染状态胶囊，显示语义色点与简短状态词；
  - 点击胶囊打开锚定在触发器旁的紧凑浮层（portal 到 `document.body`，随 `visualViewport` 边界自动夹取），按三块呈现：
    1. **编排总览**：当前阶段、编排周期总耗时、当前模式、完成通知闸门状态（如“完成通知等待子代理结算”）；
    2. **子代理协作清单**：按组/独立项去重列出四条委派车道上的子代理，展示角色、委派形态（一次性 / 可续聊 / 受监督 / Worktree 车道）、状态、重试次数与摘要；点击条目直接打开该子代理会话；
    3. **运行工况简条**：Todo 进度、自动续推驱动状态、上下文压力水位与比例、Worktree 活跃车道计数（点击跳转右侧 Worktree 面板）与黑板条目计数（点击跳转右侧黑板面板）。
  - 支持按 `Esc`、点击外部或再次点击触发器关闭，关闭后焦点自动归还触发器。
- **可配置的输入框下方状态气泡**：
  - 输入框下方状态栏（`conversation.composer.dock`）默认渲染一枚对齐 DSH 官方风格的紧凑无边框状态气泡，空闲时仅显示当前阶段，编排活跃时补充活跃子代理数与周期耗时；点击向上展开同一份锚定状态浮层；
  - 可在全局设置「Weir → 会话状态」中关闭「在输入框下方显示状态气泡」（`statusBarDock`），改动即时生效无需重启；关闭后顶栏状态胶囊与浮层保持可用。
- **左侧会话列表运行态同步**：
  - 未聚焦的 Weir 会话处于 `waiting_children` 时，共享批量读取器节流调用宿主 `sessions.refreshProjections(sessionId)` 保持原生 `subagentCatalog` 投影更新，从而让 DSH 侧边栏持续呈现原生 Loading 图标；
  - 在受监督退避重试或待裁决等短空窗期，在会话行尾部（`sidebar.session.row.trailing`）与悬停卡片（`sidebar.session.row.hover`）呈现轻量状态点与摘要提示，不伪造主会话 `api-session/status`。
- **按需节流刷新**：仅当会话处于非 `idle` 编排态或状态浮层打开时以 2 秒间隔轮询只读端点；空闲且浮层关闭、或标签页不可见（`document.hidden`）时自动停止轮询，恢复可见后立即补拉一次。

## 配置

设置页「Weir → 会话状态」组（`weir-settings` 的 `status` 段；volatile，即时生效）：

| 键 | 默认值 | 说明 |
|---|---|---|
| `statusBarDock` | `true` | 是否在 Weir 会话输入框下方显示状态气泡；关闭后仍可通过顶栏胶囊打开状态浮层 |

## 设计细节

- **跨 Realm 只读桥（`src/status/bridge.js`）**：profile 层的 `weir-notify` 无法直接 `ctx.get(...)` 隔离 `delegation` realm 内的预设服务（`AGENTS.md` §3.3）。`delegate`、`todo-driver`、`context-guard`、`modes`、`worktree`、`blackboard` 在各自 `apply()` 时注册轻量只读探针回调并在 `dispose()` 反注册；同时提供 `onSupervisionSettled` / `onWorktreeQuestionSettled` 观察钩子。
- **单一真相源聚合器（`src/status/aggregator.js`）**：
  - 汇总 `agents` 运行态、`jobs`（仅 `kind === 'subagent'` 的 `running`/`stopping` 任务）与受监督协调器快照；
  - 通过 `delegate/index.js` 内 `AsyncLocalStorage` 关联的 `jobId ↔ childId` 精确去重，不依赖 label 猜配；
  - 显式排除常驻 `kind === 'bash'` 后台任务与进入 `idle` 驻留态的 `continuable` 子代理；受监督成员处于供应商错误退避间隙（底层 Agent 瞬时 `idle` 但监督态仍为 `running`）时仍归类为 `retrying` 活跃态；
  - 读取黑板条目计数时绕过会抢占写锁或创建规范侧车的事务路径，采用纯只读观测；
  - 对未加载的冷会话经 `sessionQuery.observeSession` 读取静态投影并在 `finally` 中释放，绝不激活冷会话。
- **只读 HTTP 视图端点（`src/status/endpoint.js`）**：挂在既有 `weir-notify` profile 行下（复用 `./notify` subpath，避免触发 S19 重启要求），注册 `POST /api/weir-status/view`（单会话完整快照 + `statusBarDock`）与 `POST /api/weir-status/sidebar`（最多 100 个会话的轻量批量快照，跳过详情探针与冷读）。
- **客户端分块与设计系统契约**：
  - `lib/client.status-model.js`：纯状态映射、耗时格式化、子代理去重分组、轮询策略与中英双语字典（命名空间 `settings.weir.status`），零 DOM 依赖；
  - `lib/client.status-view.js`：共享会话读取器（`createStatusReader`）与侧边栏批量读取器（`createSidebarReader`），实现 `WeirStatusPill`、`WeirStatusPopover`、`WeirStatusDockBar`、`WeirSidebarRowTrailing`、`WeirSidebarRowHover`；
  - `lib/client.js` 懒加载注册四个 Slot 包装器并接入 `settingsBus`；样式严格遵守 `docs/features/ui-design-system.md`（仅使用已验证 `--dsw-*` 令牌、0.5px 细线边框、S50 flex 列滚动）。

## 边界与失败语义

- **纯只读、零会话日志写入**：状态面板不提供终止/重试/发送消息等写操作，后端聚合与端点严禁调用 `session.append`（严守冷读红线 §3.6）。
- **不污染宿主会话状态**：侧边栏同步仅调用公开的 `sessions.refreshProjections(sessionId)`（由宿主控制流裁决，对已就绪投影直接短路）并配合非交互式 `row.trailing` / `row.hover` 装饰，绝不伪造 `api-session/status`。
- **异常隔离**：任一模块探针抛错、端点返回错误或网络中止均不影响其他维度与会话运行；视图保留上次成功快照，页面隐藏时取消在途请求与定时器。
- **参数校验**：`POST /api/weir-status/view` 与 `POST /api/weir-status/sidebar` 对缺失或非法入参直接返回 HTTP `400`（`weir-status/invalid`），不触发任何历史读盘。
- **实机验证状态**：后端聚合、端点、客户端模型/视图与设计系统令牌契约均已通过单元测试；真实 DSH Web GUI 视觉呈现与交互（浮层定位、侧边栏图标衔接）建议在安装/重启用更新后的 bundle 后在桌面端复核。

## 测试

- 单元测试（`plugins/weir-harness/test/`）：
  - `status-bridge.test.js`：探针注册/反注册、目标过滤、对等异常隔离、监督结算观察者隔离；
  - `status-aggregator.test.js`：六态优先级、四车道 `childId`/`jobId` 去重、排除 `bash` job 与空闲 `continuable`、受监督退避活跃判定、冷会话只读释放、非 Weir 降级、侧边栏批量跳过详情与冷读；
  - `status-endpoint.test.js`：热/冷/非 Weir 会话视图响应、侧边栏批量边界、非法参数 400 拒绝、teardown 卸载路由；
  - `client-status-model.test.js`：六态映射、耗时与通知闸门摘要、轮询开关、去重分组、en/zh 字典键对拍；
  - `client-status-view.test.js`：非 Weir 隐藏、顶栏胶囊/浮层开闭与焦点归还、子代理跳转 `openSession`、Worktree/黑板侧栏跳转、`statusBarDock` 经 `settingsBus` 即时切换、隐藏页停轮询与恢复补拉、侧边栏批量刷新节流；
  - `client.test.js`、`client-ui-design-system.test.js`、`settings-fields.test.js`、`client-settings-page.test.js`：四个 Slot 注册、chunk 清单同步、设计系统令牌与 S50 契约、设置键三方对拍。
- 集成测试：`plugins/weir-test-harness` 的 `notify-orchestration` 场景在真实 headless 会话中验证聚合器在主回合结束、后台子代理运行期准确返回 `phase: 'waiting_children'` 与 `activeChildrenCount: 1`。
