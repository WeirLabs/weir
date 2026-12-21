# Orchestrator 总指挥（orchestrator-persona）

> 助手以"总指挥"身份统筹工作：判断主循环执行还是委派、选择拓扑、按证据验收、汇报结果。

## 概述

Weir 会话的主 agent 不是泛泛的聊天助手，而是用户的单一协作入口——Orchestrator。它的身份与协作纪律写进系统提示词：什么活自己直接干、什么活派出去、派给谁、怎么等、怎么验收。这一特性是所有其他特性的"人格底座"。

## 用户可见行为

- 主代理先规划，再执行。按实际权限选用一种任务来源：优先 Timeline，未启用时用原生 Todo；无可写计划工具时也要跟踪证据，不要求使用隐藏工具。共享判断、数据或上下文的紧耦合工作默认留在主循环（DIRECT），与任务规模、文件数或工具数无关。
- 追问或在同一轮插话时，若任务来源和权限不变，总指挥不会先撤回再补发任务指引。新输入入队即取消旧预约，不能拿旧调用继续执行。新要求生效后，主代理可以为同一目标下仍有效的任务发起新的委派，不必改写备注；这不会重启自动续推。
- 只有存在具体收益时才委派：真正独立且上下文可丢弃的并行工作、用全新上下文容纳展开、工具/权限/指令隔离，或独立黑盒验证。FAN-OUT 必须具备真实的独立并行收益；写范围不相交只是并发写入的安全前提，不是委派或 fan-out 的充分理由。
- 等待子任务时会让出回合（不空转），子任务完成通知到来再继续。
- 子代理报告完成后，主代理要核验证据再更新计划。一项阻塞时继续做范围内其他可独立完成的工作；只有整体无法推进时才用 `stop_continuation`，它不是官方的暂停按钮。
- 用户要求「只继续后端」时，主代理只登记和分派这部分工作，范围不清先确认。关联任务不能因被拒就改作无绑定委派。读取详情、筛选列表、查看报告和讨论使用不同的[时间线查询参数](tool-argument-contracts.md#读取-timeline-时只选一种查询)。
- 系统提示词自带一份**委托目标指引**：`delegate` 的正确用法（每条目必须且只能给 `category` 或 `agent` 之一；类别道**没有默认值**，必须点名类别）与**当前启用**的类别清单（名称、描述、路由指引）和精选 agent 清单——模型在首次调用前就掌握规则，不必先失败一次再从报错里学。

## 配置

在[设置 → Weir](settings-page.md)主页面填写「主代理自定义指令」，例如「比较方案时，先列出已验证的证据，再说明最大的未知项」。同一 profile 的 `weir` 与 `weir-creative` 主会话跨工作区共享此设置。子代理、侧会话和非 Weir 预设不自动继承。它不替代项目指令或技能，不占品味卡预算，关闭偏好学习后仍生效。

`orchestratorInstructions` 是可选的多行字符串，无默认正文。Markdown 缩进、空行和 `{{model}}` 等字面文本都会保留。**正文会发送给模型，可能留在会话历史中，请勿填写密钥或其他秘密。**

已加载支持此功能的预设后，保存成功即从下一次提示词装配生效，无需重启。恢复、主会话分叉和压缩重建也以新装配读取的值为准。清空、只留空白或恢复默认并保存，会撤回当前指令，不会清除历史、唤醒会话或改变已装配的请求及其重试。

## 设计细节

- 模块：`weir-harness/core` + 预设 persona 行。
- 两种 Weir 预设都有 persona 前缀（Orchestrator 身份，英文模板）、`orchestrator:doctrine`（order 600）和委托目标指引 `orchestrator:delegate-targets`（order 610）。
- `orchestrator:custom-instructions`（order 650）单独读取 `weirSettings.get('core')` 的 `instructions`，用英文标明补充内容的起止。无主会话身份、服务缺席或未配置有效正文时，同一来源返回空串。宿主比较已提交内容，按需更新或撤回；未提交的装配不消耗变更。此段不读取旧模式文件，与旧模式的撤回相互独立。
- `orchestrator:doctrine` 只放固定协作规则。`orchestrator:task-guidance`（order 601）按[当前来源](todo-continuation.md)单独给出 Timeline 或 Todo 指引。每次装配只读核对本步工具声明、有效定义和任务投影，已接手的来源优先。新输入按当前可用能力重新选择默认来源，确需切换时直接替换短段；必要工具或投影失效时用同名空段撤回，不跳到残留清单。`deep-work`、`refactor` 和 `remove-ai-slops` 加载时同样不双写。原生 Plan 生效或待审时不提供执行指引，只通过 `exit_plan_mode` 送审，未批准的计划不转成实施任务。
- 宿主按已提交的系统段比较变化。旧版会话首次采用新布局、压缩后重建时可能重新收到规则，不抹除历史。计划进度和失效的交付信息仍可独立更新或清除；减少重复系统消息不保证供应商缓存命中率。
- doctrine 的路由判据：`Start with DIRECT`；DIRECT 覆盖任意规模的紧耦合工作，SINGLE 只承接已有具体委派收益的单一有界任务，FAN-OUT 只承接并行执行本身有收益且子代上下文可丢弃的独立部分，PIPELINE 仍要求读取并验证每个前置结果后再派发后继。`disjoint write scopes` 在委派收益成立之后作为并发写入安全检查，不能反向证明应该委派。
- 协作纪律包括：普通前台批量并发、按输入顺序报告结果、单项失败不取消兄弟项；等待结算时结束回合；核验证据后更新任务；提示词契约（TASK/DELIVERABLE/SCOPE/VERIFY/STOP WHEN）；按需拉取后台报告；区分可续聊和一次性委派；管理上下文压力；遵守核心品味卡，重大权衡前按需 `taste_recall`，低风险可逆选择沿用偏好并一句话说明，显式记住走 `taste_remember`；优先使用 `hash_edit`；理解监督报告、组结算及 `resume_agent` / `terminate_agent` 裁决。
- 委托目标指引由 **delegate 插件**注册（类别注册表与设置覆盖层都在它手里，core 无需新增跨插件服务）：section 文本是静态英文模板，内嵌变量 `{{weir_delegate_targets}}`，由 DSH 在**每次提示词装配**时调用 provider 求值——因此设置提交在同一进程内即刻改变模型看到的目标集合，无需重启或重建会话。清单渲染下沉到纯模块 `src/delegate/targets.js`（启用过滤、注册表顺序、空集合兜底）。主 agent 渲染原文；delegated child 的 provider 返回空串，目标指引与 doctrine 都不进入子代系统提示词。
- 语言纪律：persona 与 doctrine 一律英文模板；会话实例内容跟随用户语言。

## 边界与失败语义

- 补充文字只影响模型判断，不会执行其中的命令，也不配置原生 Plan、权限、工具、模型路由、委派、Worktree 或任务续推。执行限制仍由各自的模块强制实施。
- doctrine 是英文提示词行为指导，不是运行时“是否允许委派”的硬门；硬保证由对应模块提供（如只读代理的写拒绝由 delegate 模块强制）。mock 集成场景只证明提示词内容、真实装配与子代抑制，不构成真实模型质量或成本改善的 benchmark。
- 非 Weir 预设和委派子代理不接收主代理的协作规则和任务指引。
- 指引小节只列**启用**目标；某个集合全停用时输出兜底文案（provider 恒返回字符串——DSH 对未注册变量与未定义引用在装配期是响亮失败）。

## 测试

- 单元测试：`test/core.test.js` 经公共 `DOCTRINE` seam 钉住主循环优先、四类具体收益、FAN-OUT 的独立并行收益、PIPELINE 前置验证和 disjoint-scope 安全定位，同时证明旧的 trivial-only DIRECT 与默认 fan-out 文案消失；section 注册、排序和 delegated-child 空渲染断言保持不变。
- 同一组测试还通过 `systemPrompt` 注册和任务执行接口，按入队、首次装配、提交输入、再次装配的顺序核对两种来源，覆盖同轮插话、重复入队、来源切换、真实撤权、迟到回执与重试、会话隔离和释放。
- `test/settings-fields.test.js`、`test/settings.test.js` 和 `test/core.test.js` 覆盖字段与校验、即时更新、原文保留、主会话隔离、撤回与卸载。
- 单元测试补充：`test/targets.test.js` 覆盖启用过滤、注册表顺序、空集合与全停用兜底、模板只引用已注册变量，并经真实 `DEFAULT_CATEGORIES.quick` 验证目标清单不再推销“每个可拆片都 fan out”。
- 集成测试：`child-prompt` 断言父请求仍可见 doctrine 与目标指引，子代首请求仍无 `Orchestration Doctrine`/`Delegation targets`/`Worktree lanes`；`delegate` 断言 quick 只在委派收益成立之后适用。
- 生产预设与并发联合回归：`preset-delegation-surface` 在 `weir`/`weir-creative` 的真实请求中检查新判据及既有并发/部分失败提示；`delegate-parallel` 用两个真实子会话的因果握手证明已选择的普通前台 fan-out 确实并发。
