# 工具调用与纠错

> 调用时只填需要的字段。失败后先看哪些工作已发生，再决定改参数、核对状态，还是只补做失败的那一项。

## 概述

Weir 和创造模式共用以下规则。工具声明说明字段类型，执行入口还会检查组合、继承和权限。示例中的委派目标仅作演示，实际可用项以当前会话为准。

## 用户可见行为

### 最小委派

单项选一种目标。类别使用自己的模型路由；只有专员可以指定 `model`。

```json
{"category":"general-low","prompt":"TASK: Compute 37 × 24 + 11. DELIVERABLE: Result. SCOPE: Arithmetic. VERIFY: Recalculate. STOP WHEN: Checked."}
```

```json
{"agent":"finder","prompt":"TASK: Locate the parser. DELIVERABLE: Path. SCOPE: src. VERIFY: Check the export. STOP WHEN: Found."}
```

批量只给 `tasks`（1–16 项）。混合类别与专员时，逐项给目标，不设顶层目标：

```json
{
  "tasks": [
    {"agent":"finder","prompt":"TASK: Locate the parser. DELIVERABLE: Path. SCOPE: src. VERIFY: Check exports. STOP WHEN: Found."},
    {"category":"general-low","prompt":"TASK: Count examples. DELIVERABLE: Count. SCOPE: docs. VERIFY: Recount. STOP WHEN: Checked."}
  ]
}
```

非空 `prompt` 加 `tasks: []` 仍是单项；非空列表加空白顶层 `prompt` 是批量。两者都有任务或都没有任务时，工具不会替你选。只有一项的列表仍按批量报告成败。

关联当前目标中的工作时，可附 `"timeline": {"tree": "tree-…", "tasks": ["parse", "verify"]}`，用实际 ID 替换示例。批次子项省略时继承，显式传入时整体替换，不能只覆盖 `tasks`。同一目标后续登记的新任务可以直接关联，不必把整份计划重新写一遍。预检拒绝时按字段位置和原因修正，不要删掉引用来绕过暂停。独立、无关联的工作才省略整个字段。详见[分类委派](category-delegation.md)。

### 读取 Timeline 时只选一种查询

官方 `timeline_read` 按字段是否传入来选查询方式。**不用的字段直接省略**，不要填 `""` 或 `null`。下表用示例 ID，每行是一次独立调用：

| 想查什么 | 参数 |
|---|---|
| 当前计划概览 | `{}` |
| 指定树中任务 `yuan` 的详情和状态 | `{"tree":"tree-…","task":"yuan"}` |
| 该树已完成的叶子，最多一项 | `{"tree":"tree-…","status":"done","limit":1}` |
| 一份报告或一条讨论 | `{"report":"report-…"}` 或 `{"annotation":"note-…"}`，不带 `tree` |

遇到 `Read one report or annotation without other filters`，先去掉空的 `report`、`annotation` 占位；如果确实要查报告或讨论，只保留对应 ID。遇到 `Use either task or a status query`，查单项就同时去掉 `status` 和 `limit`，查列表就去掉 `task`。即使只填 `limit` 也会进入列表查询，默认筛选未完成项。要确认某一项是否完成，直接看详情返回的 `task.status`。

更新树时，`timeline_tasks` 会从子项汇总父组的进度和状态。给分组增加子任务时，保留分组的 ID 和标题，只在叶子上设置 `status` 和 `done`；更新已有叶子的状态还需要说明 `note`。

### 旧调用怎么改

| 旧写法或意图 | 正确写法 |
|---|---|
| 同时传了 `category: "general-low"` 和 `agent: "advisor"` | 需要类别时只删 `agent`；若冲突来自顶层默认值，删掉相应默认值，按项指定。不要把空占位改成另一个真实目标。 |
| 想让一项不绑定顶层车道，传 `worktree: ""` | 删掉顶层 `worktree`，仅给需绑定的项填车道。空白值继承，不会解除绑定；强制车道模式的写入要求不变。 |
| `run_in_background: "false"` | 改用 `false` 或省略。子项的布尔值须与顶层一致；前台、后台混合需求分两次调用。`verification_only` 和 `includeDeclaration` 也用布尔值。 |
| `minutes: "15"`、`true` 或 `null` | 改用 `15`。允许 `0.5`；省略为 60，超过 60 按 60 处理。 |
| `mode: ""` 或监督组显式带 `mode` | 省略 `mode`。普通委派默认 `one-shot`；监督组只用顶层 `group`，不得带后台标志 `true`。 |

## 配置

本特性无配置项。不会重放旧请求，也不会改变模式、权限、工具开关或审批流程。

## 设计细节

[委派](category-delegation.md)先判空再逐字段继承。仅 `category`、`agent`、`model`、`name`、`task_summary`、`worktree` 和调用级 `group` 的空白字符串视作省略。有效任务正文保留原文；`load_skills` 省略时继承，子项显式 `[]` 则不加载。不要统一过滤空值或假值：

- [锚点编辑](hashline-edit.md)的 `text: ""` 在替换时删除，在插入时不增加内容。托管 `write` 的 `content: ""` 表示空文件，不等于缺字段。
- [车道](git-worktree.md)的 `scope: []` 表示车道内不限路径，不是只读。[黑板](blackboard.md)的 `supersedes: []` 和[偏好](preferences-and-taste.md)的 `categories: []` 清空旧值，`exceptions: []` 不清空已有例外。
- 空查询仍受筛选和权限限制。[上下文工具](context-pressure-guard.md)允许 `compact_context({})`；`reread_observation` 的 `seq: 0` 也必须对应本会话的有效指针。[引用查询](lsp-integration.md)的 `includeDeclaration: false` 明确排除声明。

## 边界与失败语义

- **执行前拒绝**：`DELEGATE_INVALID_ARGUMENTS` 说明本次没有创建子代、后台任务、监督组或车道预约。`tasks[1].agent` 是第二项的专员字段。先修正列出的问题；若提示省略，还有其他错误。共享参数报告最多列 4 项、1,024 字符，不包含任务正文。锚点上下文等领域证据单独限长。
- **已有结果**：普通前台批量中目标不可用，不会撤销其他项。保留成功报告，检查失败项及已返回的子代标识，不要整批重发。LSP 改名只写入部分文件时，先核对已写与未写清单。
- **结果不明**：[编辑锁](edit-lock.md)释放未确认时先查 `edit_lock_status`，不要假定已释放。答复送达不明时，只有原请求仍待答且仍有权限才能按原决定重试。[MCP](mcp-server-management.md)配置解析失败可改正后重新预览；提交状态不明时先查现状，不直接重复安装。

## 测试

[委派参数测试](../../plugins/weir-harness/test/delegate-arguments.test.js)检查实际启动、模型可见结果及拒绝时的零执行。各领域测试核对计数、写入和授权状态；[集成测试装置](integration-test-harness.md)使用隔离宿主与确定性模型，分别验证请求声明、委派结果和子代事实，不预测线上模型能否自行纠错。
