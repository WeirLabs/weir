# Weir 特性细节文档

本目录是 Weir 各特性的权威细节文档：行为、配置、设计、失败语义、测试。
写作规范与更新时机见 [文档规范](../contributing/documentation.md)；新文档一律从
[_template.md](_template.md) 复制骨架并在此索引登记。

> README 只讲"用户得到什么"，本目录讲"具体怎么行为、怎么配置、为什么这么设计"。

## 索引

| 特性 | 文档 | 对应模块 |
|---|---|---|
| 预设打包 | [preset-packaging.md](preset-packaging.md) | `cordis.patch.yml`（bundle 清单） |
| Weir 设置页 | [settings-page.md](settings-page.md) | 四个 `settings.section`：`weir-settings` / `weir-model-routing` / `weir-taste` / `weir-modes` |
| 偏好与品味（Preferences & Taste） | [preferences-and-taste.md](preferences-and-taste.md) | `weir-harness/taste` + `taste-broker` + `taste-remote` + 浏览器 Taste chunks |
| 自定义模式（Custom Modes） | [custom-modes.md](custom-modes.md) | `weir-harness/modes` + `modes-remote` + composer / Capabilities / Mode Studio |
| Orchestrator 总指挥 | [orchestrator-persona.md](orchestrator-persona.md) | `weir-harness/core` |
| 意图门 | [intent-gate.md](intent-gate.md) | `weir-harness/intent-gate` |
| 分类委派 | [category-delegation.md](category-delegation.md) | `weir-harness/delegate` |
| 工具调用与纠错 | [tool-argument-contracts.md](tool-argument-contracts.md) | 工具参数、空值语义、错误恢复与迁移示例 |
| todo 空转续推 | [todo-continuation.md](todo-continuation.md) | `weir-harness/todo-driver` |
| 拉取式后台通知 | [background-notification.md](background-notification.md) | DSH 内建 job 道 + 预设配置 |
| 上下文压力守卫 | [context-pressure-guard.md](context-pressure-guard.md) | `weir-harness/context-guard` |
| 锚点编辑 | [hashline-edit.md](hashline-edit.md) | `weir-harness/hashline-edit` |
| hash_edit diff 面板 | [hash-edit-diff-view.md](hash-edit-diff-view.md) | `weir-harness/hashline-edit` + `lib/client.js` |
| 客户端 chunk 化 | [client-module-chunking.md](client-module-chunking.md) | `weir-harness` 浏览器半区 `lib/` |
| LSP 语义工具 | [lsp-integration.md](lsp-integration.md) | `weir-harness/lsp` |
| 共享 runtime 消息助手 | [runtime-message-helpers.md](runtime-message-helpers.md) | `weir-harness/shared`（被 intent-gate / todo-driver / context-guard 复用） |
| Windows 沙箱 shell 约束 | [windows-sandbox-shell-constraint.md](windows-sandbox-shell-constraint.md) | 平台约束（DSH 桌面宿主） |
| 集成测试装置 | [integration-test-harness.md](integration-test-harness.md) | `plugins/weir-test-harness`（开发专用） |
| Edit Lock 编辑锁 | [edit-lock.md](edit-lock.md) · [协议](edit-lock-protocol.md) | `weir-harness/file-lease` + 本机仲裁守护进程（回合级租约，恒开，无设置） |
| Worktree 车道 | [git-worktree.md](git-worktree.md) | `weir-harness/worktree` + `delegate` 的 `worktree` 参数（设置 `worktree*`） |
| 系统通知 | [notify.md](notify.md) | `weir-harness/notify`（profile 级，设置 `notify*`；Weir 编排感知完成通知 + Windows 品牌化投递） |
| 会话编排状态面板 | [session-status.md](session-status.md) | `weir-harness/notify` 复用端点（`src/status/`）+ `lib/client.status-*.js`（输入框下方状态气泡 + 侧栏同步） |
| 会话能力管理器 | [session-capability-manager.md](session-capability-manager.md) | `weir-harness/capabilities`（实施中，已落地持久化存储层） |
| MCP server 管理 | [mcp-server-management.md](mcp-server-management.md) | `weir-harness/capabilities` + `lib/client.mcp-manager.js`（两种 transport、秘密安全、AI 确认与完整管理 UX） |
| 工具使用观测 | [tool-usage-observability.md](tool-usage-observability.md) | `weir-harness/capabilities/tool-usage-observability` + `shared/audit`（本地请求工具面与调用结果事实） |
| 会话黑板 | [blackboard.md](blackboard.md) | `weir-harness/blackboard`（设计中，设置 `blackboard*`） |
| npm 公共分发 | [npm-distribution.md](npm-distribution.md) | `plugins/weir-harness/package.json`（manifest 契约）+ `scripts/release.mjs` |
- [Skill 分发（已撤回）](skill-distribution.md)：第三方 Skill 受管分发从未交付，代码与声明已于 2026-10-16 撤回；实际等价路径为 v2 预设包导入、npm bundle 更新与本地技能发现根。
- [会话能力管理器](session-capability-manager.md)：会话级能力选择、Apply 事务、MCP 会话级关闭、预设库与默认值、管理界面与通知。
- [MCP server 管理](mcp-server-management.md)：完整生命周期、registry incarnation、strict mount/disposal、批量预览、credential refs、AI Host 确认与 Select/Apply 边界。
- [工具使用观测](tool-usage-observability.md)：冷安全的本地 JSONL 请求工具面计数/字节与调用结果审计，不记录载荷、不进行外部上报。
- [Weir 客户端设计系统](ui-design-system.md)：令牌纪律、圆角/材质/遮罩/菜单/排版规则、共享原语与契约测试——改任何客户端界面前先读这篇。
- [会话黑板](blackboard.md)：会话内 Agent 协作的知识交换所——发现即写、仲裁写入、类型枚举、用量可计量，晋升评估由用户一键发起并逐项裁决。
