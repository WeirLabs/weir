# 自定义模式（Custom Modes）

> 一次切换，给当前会话一套持续生效的指令、工具边界与可选模型，而不改其他会话。

## 概述

Weir 有两种自定义模式。**文件模式**可把 Markdown 指令、访问级别、委派策略、模型和 Capability Preset 一起保存、复用；**Sticky Skill** 把已应用到当前会话的 Skill 固定为每步都可见的指导。两者都只作用于当前 Weir 或 Weir 创造模式主会话；同一时刻有一个活动模式。`Default` 表示没有自定义模式，不等于调整宿主权限，也不等于 DSH 原生 `/plan`。

## 用户可见行为

- **快速切换**：点输入框左侧「模式」／`Mode`，选择内置、个人或项目模式；也可在会话中按 `Cmd+.` 或 `Ctrl+.`，用方向键定位、`Enter` 选择、`Esc` 关闭。切换后胶囊只显示图标、名称和退出按钮 `×`；点 `×` 即退出。警告只在胶囊上亮一个点，原因放在菜单的一处提示里。
- **固定 Skill**：在 **Capabilities → Skills** 启用 Skill 并点击 **Apply**，然后点该行的「固定为模式」图标，或从模式菜单的「固定已启用的技能」选择它。再点同一行的取消固定图标、用胶囊 `×` 或 `/mode off` 都可退出；不是一次性的 `/skill` 附加。取消勾选但未 Apply 不算解除已接受的选择。
- **建模式**：打开 **设置 → 自定义模式**（`Settings → Weir Modes`），或点会话菜单的「管理模式…」。从「新建模式」填名称和 Markdown 指令、选访问级别和存储范围；也可在内置模式详情点 `Duplicate to Profile`，从副本开始改。保存仅写模式文件，列表与下次打开的模式菜单即时刷新，不需重启。删除已保存模式须确认。
- **编辑逐层展开**：页面从标题、按范围分组的列表进入编辑区；每个可编辑表单只有一个主要 **Save**。初始只见名称、图标和颜色、指令、`Full | Read-only | Custom`、模型及 Capability Preset；`Custom` 展开细分控制，`Advanced` 默认折叠，收纳 ID、路径、权限预设、退出恢复选项及诊断。

| 命令 | 行为 |
|---|---|
| `/mode`、`/mode list` | 列出可用的文件模式及加载诊断 |
| `/mode <id>` | 使用该 ID 当前优先级最高的定义，例如 `/mode review` |
| `/mode pin <skill>` | 固定一个已应用且可用的 Skill；名称按 Skill 原样填写 |
| `/mode off`、`/mode default` | 回到 Default；若已有待切换目标，可通过重选活动模式取消它 |
| `/mode status` | 查看活动模式、待切换状态及警告 |

### 内置模式

| ID | 用途 |
|---|---|
| `ask` | 问答与调查，不修改工作区 |
| `review` | 发现可修复的问题，按严重性报告并附位置，不编辑文件 |
| `architect` | 评估设计与取舍，不实施变更 |

三者均采用只读工具策略、只读 shell 和只读委派，关闭 Worktree 变更与 todo 自动续推；仍可用 `todo_write` 记计划。

## 配置

模式文件使用 UTF-8，格式为 `---` 包住的 YAML frontmatter，之后是 Markdown 指令正文。以下是一个可保存为 `.weir/modes/project-review.md` 的项目模式：

```markdown
---
id: project-review
name: Project Review
description: Review changes without editing files.
icon: shield
color: blue
tools:
  preset: readonly
  bash: readonly
orchestration:
  delegation: readonly-only
  todoDriver: false
  worktree: deny
---
Review the current changes. Cite files and lines for actionable findings.
Do not modify files. Note what could not be verified.
```

加载优先级为 **Project > Profile > Built-in**。项目文件位于当前工作区 `.weir/modes/<id>.md`，可随仓库版本管理；个人文件位于 `<DSH_HOME>/weir/profiles/<profile>/modes/<id>.md`，对该 Profile 下各工作区可见；内置定义随 bundle 分发，不能直接写入。高优先级的同名 ID 覆盖整个低优先级定义，不合并字段。无活动会话时仍可管理 Profile 模式，Project 需要工作区上下文。设置页 `Advanced` 可查实际路径。

| 字段 | 值与含义 |
|---|---|
| `id`, `name` | 必填；`id` 匹配文件名（不含 `.md`），仅接受 `[a-z0-9-]+`；`default`、`off`、`list`、`status`、`pin` 是保留命令词 |
| `description`, `icon`, `color` | 可选展示字段；配色可选 `blue`、`green`、`amber`、`red`，图标可从编辑器选择 |
| `skills` | 可选字符串列表；不是启用 Skill 的授权入口。改变会话实际选择用 Capability Preset 或 Capabilities → Apply |
| `tools` | `preset: all \| readonly \| edit-only \| custom`；`bash: all \| readonly \| deny`；`allow` 和 `deny` 接受工具名列表。显式允许不绕过只读、委派或权限边界 |
| `orchestration` | `delegation: allow \| readonly-only \| deny`、`todoDriver: true \| false`、`worktree: allow \| deny`。`readonly` 默认只读委派、停止自动续推并禁用 Worktree 变更 |
| `model` | 单条 `{ provider, model, reasoningEffort? }` 或 `chain` 列表，按序取首条可用路由；`restoreOnExit` 默认 `true` |
| `capabilityPreset`, `restoreCapabilitiesOnExit` | 按名称应用已有 Capability Preset；同名时优先工作区版本。退出恢复默认开启 |
| `permissionPreset` | DSH 权限预设名称；Project 模式只能维持或收紧会话当前权限，不能放宽 |

## 设计细节

- 模式切换走 `/mode`；原生 `command/run`、`command/done` 和回合及步边界折叠为 `weirMode` 投影。空闲时立即切换；回合内排队，当前工具批次结束后在 `step/end` 或 `turn/end` 提升，下一步看到新策略与切换通知。冷恢复和 fork 回放原生日志，不写自定义会话事件。
- 主会话指令由 `weir:custom-mode`（order `640`）在黑板之后组装；委派子代理不继承该段。Sticky Skill 每步重新解析 Skill 内容，不从上一步复用正文。自定义模式不改变原生 `/plan` 的状态。
- 模型走原生 `agent.model.select()`，不改全局默认。Capability Preset 复用 [Capabilities Apply](session-capability-manager.md)。退出只在仍持有模式应用的值／选择版本时恢复；用户手动选择的模型或手动 Apply 的能力优先。权限预设不参与退出恢复。
- Host 的 Typert `weirModes/catalog`、`status`、`save`、`delete`、`duplicate` 均不向会话追加事件；查看胶囊菜单或管理文件不会产生 `/mode` 命令日志。Profile／Project 保存先验证 schema 和路径，再进行原子替换。

## 边界与失败语义

- Sticky Skill 未应用、不可用或不接受用户调用时拒绝固定；已固定后被取消选择或不可用，下一个模型步骤停止注入正文，并显示警告。可以重新启用 Skill 或退出模式。
- 无法解析模型路由、找不到 Capability Preset 或拒绝 Project 权限放宽时，不伪装成功：保持原值、说明原因，模式其余策略仍可生效。`Full` 只表示此模式不额外限制工具，不会解除沙箱、审批、编辑锁或其它守卫。
- 不合法或越界的文件不加载；一份坏定义不阻断其它模式。活动模式使用已加载的策略，编辑同一文件后可退出再重选；冷恢复找不到活动定义时走保守策略并提示 `/mode off`。
- 只读通过模型工具目录遮蔽和独立执行守卫实施，shell 命令走 [只读白名单](category-delegation.md)，可写委派目标在派发前被拒绝；不应把模式当作宿主沙箱的替代。
- 在 DSH `0.2.2-rc.5` 的生产 Weir 预设中，Review 仍可能向模型列出同会话注册的托管 `write`；执行层拒绝该调用。实际工具目录不能用作权限是否生效的唯一判断。

## 测试

- 单测见 `plugins/weir-harness/test/modes/` 与 `test/client-mode-{switcher,pin,studio}.test.js`，覆盖解析、作用域、投影、协调、RPC 与界面状态。
- 使用安装版 DSH CLI 运行 `pnpm --filter weir-test-harness run test:integration custom-modes`（用 [`WEIR_IT_DSH_EXEC`](../contributing/testing.md#3-命令速查) 指向待验运行时）。场景使用生产 Weir 预设和脚本化模型，两次独立进程分别落地与冷恢复；在实际请求、工具派发和 Typert 网关验证结果，而非只检查运行时内部状态。
- DSH `0.2.2-rc.5` / Chrome `158` 的隔离 Web profile 实测：中文、英文 × 浅色、深色 × `360/768/1440` CSS px × `100%/200%`（CDP 页面缩放），覆盖模式胶囊、键盘、Skill 固定和编辑器。另验内置复制、保存／删除后的实时目录刷新，以及 Skill 被停用时的一处警告。Headless 场景在上述运行时仍报告托管 `write` 的目录差异；不把执行阻断误记为目录遮蔽通过。
