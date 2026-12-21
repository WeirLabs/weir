![Weir — Orchestrator preset for DeepSeek Harness](docs/assets/readme-hero.svg)

<p>
  <img src="https://img.shields.io/badge/版本-3.2.1-0a0a0b?labelColor=1c1d20&color=ccff00" alt="版本 3.2.1">
  <img src="https://img.shields.io/badge/许可-MIT-0a0a0b?labelColor=1c1d20&color=ccff00" alt="许可 MIT">
  <img src="https://img.shields.io/badge/宿主-DeepSeek%20Harness-0a0a0b?labelColor=1c1d20&color=ecece6" alt="宿主">
</p>

**Weir 是 DeepSeek Harness 的 agent 预设：把助手变成总指挥，拆任务、派子代理、盯进度，直到活干完。**

## 为什么用 Weir

| 常见痛点 | Weir 的做法 |
|---|---|
| 做到一半停下，等你催 | [任务自动续推](docs/features/todo-continuation.md)接着做本次交办的事；问进度不会让旧计划重新开工 |
| 中途追加一项检查 | 总指挥可以把新任务交给子代理，不必重建计划；[已暂停的工作](docs/features/todo-continuation.md)仍然暂停。 |
| 什么活都用同一个模型硬扛 | 按任务类别分配模型，主模型不可用时按备选链降级 |
| 上下文一满就丢三落四 | 提前提醒保存关键进展，在安全时机请求整理历史 |
| 改文件改歪、多处互相覆盖 | 锚点校验编辑、独立 worktree 车道、可选编辑锁 |
| 子代理重复踩同一个坑 | 会话黑板沉淀已验证的发现，不挖第二遍 |
| 同样的风格偏好每次都要重说一遍 | 从日常对话与纠偏中自然记住你的偏好，低风险提问自动代答并配宽限确认 |

## 工作方式

```mermaid
flowchart LR
    U([你的需求]) --> O{{Orchestrator<br/>总指挥}}
    O -->|紧耦合、需要连续上下文| D[主循环直接完成]
    O -->|独立且有并行/隔离收益| S[拆分并并行派发]
    S --> A1[快速问答]
    S --> A2[深度分析]
    S --> A3[架构咨询]
    S --> A4[只读研究]
    A1 & A2 & A3 & A4 --> V{验收}
    V -->|未达标| S
    V -->|通过| R([交付结果])
    D --> R
```

## 亮点

### 指挥调度
- **总指挥统筹**：共享判断与上下文的紧耦合工作留在主循环；只有并行、上下文/权限隔离或独立验证有实际收益时才委派，每个子任务都有交付标准和验收。日常追问不会向会话里重复追加整套[协作规则](docs/features/orchestrator-persona.md)。
- **主代理自定义指令**：在「设置 → Weir」写下「先给结论，再列出证据和未验证的部分」等长期要求。Weir 和 Weir 创造模式的主代理都会收到，关闭偏好学习也生效。→ [如何设置与清空](docs/features/settings-page.md)
- **真正的批量并行**：独立子任务并发执行，结果仍按提交顺序逐项返回；单项失败不会抹掉其他任务的结果。→ [分类委派](docs/features/category-delegation.md)
- **委派出错时知道怎么改**：单项任务不会因附带空列表而被误拒；有冲突时会指出该改哪个参数，已经成功的任务不用重派。→ [工具调用与纠错](docs/features/tool-argument-contracts.md)
- **模型各司其职**：九种任务类别加三个只读研究代理，各自绑定模型链，「Weir 模型路由」设置页可视化配置、可单独停用。
- **后台委派**：耗时任务后台运行，完成后发简短通知；分组任务可分派到不同车道，重启后只有能确认原权限的子任务才可续聊。
- **会话面板 › Weir**：查看当前在等谁、待办进度和监督异常。点 Worktree 或黑板行直达原右栏，点编辑锁就地展开。原顶栏与输入区的四个常驻入口已移到这里；窄屏先打开会话面板，跳转成功后浮层自动收起。→ [会话编排状态](docs/features/session-status.md)
- **会话黑板**：子代理共享已验证的发现；可用多个关键词查找，沿取代关系查看最新结论，再由你决定哪些条目写入跨会话文档。→ [会话黑板](docs/features/blackboard.md)

**兼容性变更**：Weir 与创造模式统一用 `delegate` 派任务，不再提供 `subagent`、`subagent_fork`、`list_subagent_models`、`workflow`。批量/分组委派不是 JavaScript workflow 脚本编排的等价替代；续聊追问和子代理控制仍保留。→ [分类委派](docs/features/category-delegation.md)

### 偏好与品味
- **日常对话自然记住，零手工配置**：从你的常规对话、打断纠偏与最终取舍中自动沉淀偏好；高置信度偏好自动试用并给出轻量提醒，可一键保留、编辑或撤回。
- **上游直接生效，子代理也懂你**：核心品味卡直接融入主会话，重大权衡时还能按需召回更多细则；派给子代理的任务也会按类别带上对应的品味切片。
- **轻量自动代答与 3–10 秒宽限卡**：遇到低风险、可逆的常规提问时自动给出建议答案，可「立即应用」或「停下，由我决定」（不限时填写），倒计时结束则自动应用。在「代答记录」中，每次代答独立成卡，可逐条查看依据、认可、转正或纠正。审批、计划评审与破坏性操作始终走原生确认。
- **独立双开关，会话随手可切**：偏好学习与自动代答在全局设置中各自独立且默认开启；输入框下方自带当前会话的自动代答开关，随时可关、不影响其他会话。
- **查找和调整偏好**：在侧栏「偏好与品味」切换视图、按工作区搜索，分段查看适用情境、对比选项、偏好做法和理由；可直接编辑、保留试运行偏好或在「待确认」逐条审阅建议，筛选不改变当前会话使用的偏好。→ [偏好与品味](docs/features/preferences-and-taste.md)
- **工作区偏好随你换设备**：写作、设计等普通文件夹都可以有各自的偏好。建卡时选择适用的工作区；换机后，在「数据与同步」把原有偏好关联到新设备上的工作区即可，无需逐张调整。

### 工程执行
- **锚点编辑**：从搜索结果直接编辑，改完可接着改；锚点失效就整批拒绝，默认保护自动生成的文件。编辑和写入沿用会话已有权限，只有需要更高权限时才请求审批。→ [锚点编辑](docs/features/hashline-edit.md)
- **语义级代码理解**：接入 LSP 后，跳转定义、查找引用、跨文件重命名都由语言服务器给出真实答案；可一键安装缺失的语言服务器（13 种语言）。
- **Worktree 车道**：改动在独立分支和目录中完成；评审发现问题可在原车道返工，不必先发起合并。看板会说明合并是否需要确认，以及之后会保留什么。→ [Worktree 车道](docs/features/git-worktree.md)
- **编辑锁（稳定、默认开启）**：更新并重启后，未显式设置过开关的项目会话按文件防止互踩，可请求转交；被拒的会话还能等这个文件的下一次释放——通知只表示「现在可以去抢」，不代表已经拿到锁，几个会话同时等就一起抢、先到先得。明确关闭并重启后，普通编辑不受锁保护，可能覆盖他人工作。shell 与外部编辑器不在保护范围。→ [编辑锁](docs/features/edit-lock.md)

### 持续在线
- **不催不停**：异常自动退避重试，连续失败如实报告。
- **整理后接着做**：历史压缩成功后，助手从摘要和交接卡找回待办、相关文件和黑板线索；排队不等于完成，若请求被打断，不会在后台反复重试。→ [上下文压力守卫](docs/features/context-pressure-guard.md)
- **听懂意图**：说「深度工作」「仔细研究一下」即进入对应模式；开启语义分类后无需关键词。
- **离开屏幕也不误事**：需要审批、提问或长任务完成时发系统通知（正在看窗口时不打扰；对整个 profile 生效，可在设置页关闭）。

## 内置技能

意图命中时自动加载，也可手动调用。

| 技能 | 作用 |
|---|---|
| `deep-work` | 证据驱动的端到端完成，不以「看起来对了」为完成 |
| `research` | 并行检索代码、文档与网络，产出带引用的综述 |
| `mcp-server-setup` | 经典模式与官方连接器模式一体化安装：内置第一方连接器优先引导官方卡片，自定义 MCP 经凭据零明文预览、Host 确认与探测直装，再按会话启用 |
| `review-work` | 完工把关：实际验证，再审目标覆盖、代码质量与安全 |
| `debugging` | 先复现、排序假设、用最低成本实验定位根因 |
| `git-master` | 原子提交、rebase、squash、bisect、历史考古 |
| `refactor` | 重构、清理与重组 |
| `programming` | Python / Rust / TypeScript / Go 的现代写法规范 |
| `remove-ai-slops` | 在回归测试保护下清除 AI 代码异味 |
| `work-with-pr` | PR 全流程：独立 worktree、证据化验证、可读的 PR 描述 |
| `remove-deadcode` | 验证后原子提交式删除死代码 |

Weir 会话只使用**已启用**的技能与 MCP server。右侧栏 **Capabilities 面板**可添加技能扫描目录，按来源查找技能并勾选应用；不可用的技能也能按目录名或文件名搜索，查看原因。能力集合可存为预设、日后改名或重新保存，也可导入导出。→ [会话能力管理器](docs/features/session-capability-manager.md)

**MCP server 管理（双模适配 DSH 0.3 连接器）**：未启用官方「连接器（Connectors）」插件时，完整保留 Weir 自管能力（在 Capabilities 面板添加、编辑、测试、重启或删除 `stdio` / `streamable-http` server，支持粘贴 JSON、凭据引用、批量预览、**Defer tool definitions** 与主 Orchestrator `mcp_install`），并提示可启用官方连接器迁移；启用官方连接器插件后自动切至官方单源模式，Weir 专注按会话勾选与应用（新会话默认不勾选，含按需加载工具与系统提示词/资源隔离），支持通过 `/mcp-server-setup` + `mcp_install` 直接将自定义 MCP 凭据安全安装为官方连接器行（探测失败自动回滚），并提供**保留本地原配置不删的一键迁移工具**（关闭连接器即可随时无损回退）。→ [MCP server 管理](docs/features/mcp-server-management.md)

## 安装与更新

> **从 3.2.0 之前的版本升级，请先核对旧会话的权限。** Weir 已移除[自定义模式](docs/features/custom-modes.md)，旧会话不再受 Ask、Review 或 Architect 的只读限制。请完全退出并重启 DSH，继续旧会话前查看会话权限选择器；如需只读，请选择 **Read Only**。

**前置要求**：Weir **3.2.1** 的安装范围保持为 `>=0.3.0-rc.1 <0.4.0-0`。想用时间线（Timeline）按分支继续任务，建议使用 DSH **0.3.0 RC 4**；未启用时间线时仍使用原生待办。仍在使用 DSH **0.2.2 RC 5** 的用户请安装最后一个兼容版本 `weir-harness@2.7.6`。DSH 0.2.1 线请安装 **2.1.3**；DSH 0.2.0 线请安装 **1.2.1**。逐版本支持范围见 [版本兼容性矩阵](docs/compatibility.md)。

**已安装 Weir？** 打开桌面的**插件管理**，在 `weir-harness` 的版本列表里选新版，点**更新**并确认，不用卸载或打开终端。如果提示需要重启，新版已经安装；正常退出并重新打开 DeepSeek Harness 即可。如果提示「更新失败，已恢复到 …」，表示这次没有更新成功，当前仍是旧版。

**首次安装**：在同一面板点击**添加插件**，输入 `weir-harness@3.2.1` 并点击**安装**。也可用终端执行 `dsh plugin --profile <profile> add weir-harness@3.2.1`。

安装成功后：

1. 打开 Web GUI 预设选择器，应能看到 **Weir**；用它新建会话即完成启用。
2. 开发或调试 DeepSeek Harness 本身时选 **Weir 创造模式**，额外带上运行时检查工具与开发技能。→ [预设打包](docs/features/preset-packaging.md)
3. 其他预设不受影响。Weir 只在自己的会话内生效，唯一例外是系统通知（作用于 profile 层）。

### 开发者：link 安装

克隆本仓库后，对 `plugins/weir-harness` 做 link 安装（`dsh plugin --profile <profile> add <repo>/plugins/weir-harness`），改动随源码更新；重应用走「禁用 → 启用」，宿主层行可能要求重启 App。开发、测试与提交纪律见 [development.md](docs/contributing/development.md)。

## 快速配置

装好后默认值即可直接使用，无需任何配置。想按自己的工作习惯细调时，建议按以下顺序过一遍（全部在 **全局设置** 完成：通用项在「Weir」页面，委派模型在「Weir 模型路由」页面，偏好学习与自动代答在「偏好与品味」页面）：

1. **模型路由**：在「Weir 模型路由」中，为任务类别或精选代理选择首选模型和推理强度，按需添加备选。点「应用到草稿」后，在页面底部点「保存」。不指定模型时，任务类别跟随会话，精选代理继承调用方的路由。
2. **偏好与品味**：偏好学习与新会话自动代答默认均开启，在「偏好与品味」页面可独立开关，高级区可按需调整专用模型、热卡预算与宽限时长。
3. **意图分类**：默认关键词档位开箱即用；希望「说人话」也被识别（不依赖固定关键词）时，切换为语义分类并选一个轻量模型。
4. **[任务自动续推](docs/features/todo-continuation.md)与上下文压力**：默认开启。沿用原生待办；启用 DSH 时间线（Timeline）后，Weir 只跟进你这次交办的范围，不用维护两份清单。可调整续推、重试上限及整理阈值。「遮蔽旧工具输出」仍默认关闭；原文可随时在聊天卡片查看，关闭后助手仍可回查有效指针而不重跑工具。→ [遮蔽规则与停用办法](docs/features/context-pressure-guard.md#遮蔽旧工具输出可选)
5. **系统通知**：长任务完成、需要审批时发系统通知；不想被打扰可整体关闭（对整个 profile 生效）。
6. **编辑与只读 shell**：锚点编辑、编辑锁默认开启；只读 shell 的命令白名单可按需增删。
多数改动即时生效；标有「需重启」的选项保存后重启生效，保存时弹窗会点名本次涉及的选项。→ [设置页](docs/features/settings-page.md)

## 技术概览

- **形态**：bundle 包 `plugins/weir-harness/`（发布到公共 npm registry，运行时零 npm 依赖），声明预设 `weir`。
- **运行时**：DeepSeek Harness（Electron 宿主），插件仅通过 `ctx` 使用宿主服务，不静态引用宿主包。
- **审计**：关键事件以及脱敏的工具面计数/字节、调用结果写入本地 `.weir/audit.jsonl`，不污染会话日志，不上报外部遥测。→ [工具使用观测](docs/features/tool-usage-observability.md)
- **测试**：单元测试（node:test）、静态检查（tsc checkJs）、基于 mock LLM 的集成测试（`plugins/weir-test-harness/`，仅限开发）。

```
plugins/
├── weir-harness/        # 正式 bundle：预设、特性模块、技能
└── weir-test-harness/   # 开发专用集成测试装置
docs/
├── features/            # 特性细节文档
└── assets/              # 品牌与图像资产
```

## 了解更多

- 特性细节（行为、配置、设计、失败语义）：[docs/features/](docs/features/README.md)
- 版本更新记录：[CHANGELOG.md](CHANGELOG.md)
- 参与开发（纪律、环境、测试流程）：[AGENTS.md](AGENTS.md)
- 品牌资产：[docs/assets/brand/](docs/assets/brand/)

## 许可

[MIT](LICENSE)
