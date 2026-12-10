# 上下文压力守卫（context-pressure-guard）

> 在合适的收尾时机请求整理历史；以原生摘要结果为准，不把排队当成功。

## 概述

压力 = 已用 token ÷ 当前路由上下文窗口。默认 0.72 提醒模型保存关键状态后请求压缩，0.88 在可等待的停止边界申请一次维护机会。摘要由 DSH 原生服务生成；Weir 补上交接卡，不再调用一次模型。另可选择在摘要前先批量遮蔽旧工具输出，这一项默认关闭。

## 用户可见行为

- `compact_context` 只接受或合并请求，返回 `queued` 和 request id，并结束工具回合；这不是摘要完成的证明。
- 工具结果与回合提交后，首次 idle 机会调用原生 `compactNow`。只有确认 summarySeq 后，才发送至多一条完整续推消息。
- busy 或其他唤醒先进入下一回合：立即结算 blocked/未完成。**没有后台重试、定时压缩或自动唤醒**。todo 普通续推与延迟重试继续让路，后台通知不能解禁。
- 下一条真实用户消息唤醒后，在该步上下文说明未完成原因；模型可提出新请求，旧请求不会自行复活。
- `null` 是 no-op，没有虚构摘要；失败独立记录。两者可显式阻塞等待用户决定，不承诺一定自动继续。

### 压缩后怎样接着做

主动整理时，`compact_context` 可不带参数，也可填写本次 `goal`、`next_step`、`decisions`（分别最多 300、300、600 字符）。只有这次请求确认成功，卡片才附上这些说明；取消、被抢先、失败或没有产生摘要时，不带入下次。原生自动压缩则把宿主收集的交接卡直接交给当步模型，不另行唤醒。

整张卡最多 6,000 字符。它优先列出进行中和待办事项、最近修改或读取的文件路径，以及本会话的活动车道和有状态依据的直接子代理；黑板最多保留 8 条未被取代的键、类型和短摘要，正文按需用 `blackboard_read` 取回。验证栏只引用能与当前分支和提交树对应的车道检查，未提交修改不在检查范围内。没有可引用的记录就不显示这一栏：不会重跑测试，也不会把普通 shell 成功当作车道通过。

### 遮蔽旧工具输出（可选）

在**设置 → Weir → 上下文压力 → 遮蔽旧工具输出**开启并保存即可，无需重启。压力达到或超过门槛，且整批预计回收量达标时，Weir 才把符合条件的旧文本换成模型上下文中的短指针。聊天卡片仍显示当时的原文。`reread_observation({ seq })` 只读取本会话仍有效的指针：即使文件后来变了，取回的也是原记录，不会重跑命令或推进后台任务的输出游标。关闭开关只停止新遮蔽，已有有效指针仍可回查；从未开启且没有指针的会话不新增回查工具。

每批遮蔽在发生的位置留下独立于回合折叠的聊天行：折叠时显示遮蔽条数和估算回收量，展开后可查看工具、目标路径、原始 `#seq`、原文字数、单项回收量及「已被编辑取代／已回读」标记。可点击读取项的文件路径；原工具卡仍显示原文。

时间线上相邻的多批遮蔽会自动折成一行，显示遮蔽批次、输出总数和估算回收总量。展开这行后，可逐批展开查看明细；只有一批时仍直接展开明细。展开回合过程后，露出的工具步骤会隔开原本相邻的遮蔽批次，使它们回到各自发生的位置；再次折叠回合过程，相邻批次会重新合成一行。

`reread_observation` 有独立工具卡，显示原始 `#seq`、已知来源及恢复字数，展开可查看恢复原文或错误。会话状态浮层的上下文区显示累计遮蔽和估算回收量。

候选包括文件读取/搜索、shell 输出、网页抓取、只读 LSP 查询、任务输出和黑板读取。近期步骤、最新失败、仍需用于编辑的锚点、不能确定锚点归属的结果及过短输出均保留；已被后续编辑取代的读取优先遮蔽。写入回执、委派报告、用户回答不参与。原记录仍在会话历史中，这不是隐私擦除。批量处理避免频繁改动模型前缀，但不能保证供应商缓存命中或账单下降。

## 配置

| 设置键 | 默认 | 作用 |
|---|---|---|
| `guardEnabled` | `true` | Weir 压力守卫开关 |
| `guardSoftThreshold` | `0.72` | 每次越线提醒一次 |
| `guardHardThreshold` | `0.88` | 停止边界申请维护 |
| `guardObservationMaskingEnabled` | `false` | 页面开关，保存后影响下一次判定 |
| `guardMaskTriggerThreshold` | `0.55` | 仅配置文件；实际门槛取本值与 `guardSoftThreshold - 0.12` 中较小者 |
| `guardMaskMinReclaimTokens` | `12000` | 仅配置文件；整批预计可回收的最低 token 数 |
| `guardMaskKeepRecentSteps` | `6` | 仅配置文件；保留最近的步骤数 |
| `guardMaskMinResultChars` | `1500` | 仅配置文件；候选输出的最短字符数 |

后续决策读取最新设置；阈值须满足有限数值及 `0 < soft < hard < 1`。配置或路由变化使旧测量和待执行请求失效。Weir 设置不重新配置 DSH 原生自动策略。

## 设计细节

协调器按 Agent 对象身份隔离，记录 request id、来源、接受位置、配置版本与摘要结果；同一 incarnation 的模型/硬阈值请求合并。`turn/end` 只记事实，绝不在同步 append 发布中压缩或 followup。维护权由 `runMaintenance` 决定，公开 idle 状态并不是锁。

生产两种预设保留 `delegation`/`compaction` 行 id，将 compaction 嵌入 delegation，共享 `compaction`、`toolResultPruner`、`weirCompactionCoordinator` 与编辑锁隔离域；测试镜像同一结构。todo 在决定及消费预算前检查协调器，在 provider retry 定时器执行时重新检查。

`classifyCompactionOutcome` 保持结构化 code 优先：`busy` 才判 busy，其他 string code 一律 failed；仅缺少 string code 才使用遗留消息匹配。busy 的分类不意味着重试。审计走 cordis + `.weir/audit.jsonl`，不写自定义 Session 事件。

`weirContextTrackerV3` 从原生事件推导可见记录。这个键标识第 3 版状态格式，不随包版本变化；旧会话可保留原来的 `weirContextTracker`，新读者遇到只有旧键的检查点时会从日志重建，不改写历史。相邻的单项 `compaction/prune` 与指针 `tool/result` replacement 聚为一批，成功的 `reread_observation` 追加结果更新回读标记。回收量用原生影子 token 数减去指针字符数除以四的向上取整值，因而是估算值。wire 仅公开批次、回读序号和摘要，不公开原文、工具参数或跟踪器内部表。明细保留最近 128 批和 256 个回读序号；累计计数不随批次淘汰。没有对应投影明细时，聊天行从指针恢复单项明细、粗估回收量，并按相邻的替换事件归并同批条目。

## 边界与失败语义

- DSH 原生 auto 与真实供应商溢出恢复独立开启，可能早于 Weir 软阈值。不能把它们说成模型主动请求的压缩。
- 外部唤醒可能先到；不保证下一模型请求之前压缩，不保证每次溢出都可修复，也不保证摘要无损。重要状态应先持久化。
- 活动 turn/maintenance 的 abort、禁用、disposal 与编辑锁禁令压过成功续推。真正 idle 的 Stop 没有 DSH 取消事件；安全性来自 blocked 后没有后台唤醒义务，**不是观察到了该 Stop**。
- `commit`/`persistence` 失败可能已改变历史，需检查；不能断言回滚或完全未变。
- 成功也不直接重置高压滞回；实测降至软阈值以下后才开始新 episode。
- 续推投递不确定时显式阻塞，不重新压缩。跨进程不承诺 exactly-once；缺少可确认原生结算的旧请求必须人工核对，不能凭审计或 queued 结果宣布成功。

## 测试

聚焦 `context-guard.test.js`：工具排队、发布期间禁止压缩、真实 idle admission 替身、模型/硬压力合并、busy→blocked、真实用户输入披露、no-op、结构化失败、活动取消、live 设置及高压滞回。`todo-driver.test.js` 验证停止边界与 delayed retry 让路；`preset-realms.test.js` 与 creative parity 固定生产组合。

集成成功证据必须包含原生摘要/检查点及后续模型请求实际消费摘要；仅 inbox 插入不算通过。GUI 验证须使用包含该实现的新预设修订，主树旧会话不能替代 lane 验收。

[两条交接路径与负对照](../../plugins/weir-test-harness/test/fixtures/traces/planned-compaction-handoff/EVIDENCE.md)验证模型从卡片找到黑板原文。[遮蔽验收与复验命令](../../plugins/weir-test-harness/spikes/observation-masking/README.md)覆盖默认关闭、关闭后回查、原子替换、锚点、冷读及安装版 Chat 渲染器；浏览器回放不等同于已登录的完整 Desktop 会话。
