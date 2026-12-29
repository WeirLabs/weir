[![Weir — 调度百川，水到渠成](docs/assets/readme-hero.svg)](https://weirlabs.github.io/weir/)

# Weir · DeepSeek Harness 的编程智能体预设

[![版本 3.2.5](https://img.shields.io/badge/Weir-3.2.5-ccff00?labelColor=1c1d20)](https://www.npmjs.com/package/weir-harness/v/3.2.5) [![许可 MIT](https://img.shields.io/badge/License-MIT-ecece6?labelColor=1c1d20)](LICENSE)

你说清想改什么，Weir 负责排查问题、按需分工、跟进改动并核对结果。**你不用盯着每一步，重要的决定由你来做。**

**[安装](#安装与更新) · [看个例子](#你说的是手感不是技术方案) · [官网演示](https://weirlabs.github.io/weir/?lang=zh#conductor) · [升级提醒](#升级提醒) · [版本兼容性](docs/compatibility.md)**

## 安装与更新

**使用 DSH 0.4？** 这个分支是尚未发布的适配候选，最低要求 `0.4.0-rc.1`。下面的安装命令只适用于 0.3。切换前请先阅读[升级与回退说明](docs/compatibility.md#从-dsh-03-升级到-04)。

### 安装已发布版（DSH 0.3）

1. 打开 DeepSeek Harness（DSH）桌面应用，进入**插件管理 → 添加插件**。
2. 输入 `weir-harness@3.2.5`，点击**安装**。如果提示需要重启，完全退出并重新打开 DSH。
3. 在预设选择器中选 **Weir**，新建会话。默认配置即可使用，无需克隆仓库或另外配置委派模型。

**Weir 3.2.5 是最后一个支持 DSH 0.3 的版本。** 安装范围为 `>=0.3.0-rc.1 <0.4.0-0`，已在 macOS arm64 的 DSH `0.3.0-rc.5` CLI 上通过无界面集成测试。DSH 0.4 及其预发布版不能使用此包。

**仍用 DSH 0.2.2？** 最后兼容版是 `weir-harness@2.7.6`（实测至 RC 5）。要安装 Weir 3.2.5，请先升级到上述范围内的 DSH。

<details>
<summary>使用终端或更早的 DSH 版本</summary>

将 `<profile>` 替换为你在 DSH 中使用的配置名称：

```sh
dsh plugin --profile <profile> add weir-harness@3.2.5
```

DSH 0.2.1 和 0.2.0 的最后兼容版分别是 `weir-harness@2.1.3` 和 `weir-harness@1.2.1`。安装前请查[兼容矩阵](docs/compatibility.md)，将命令中的包名和版本一起替换。

</details>

### 升级提醒

> **从 3.2.0 之前的版本升级？** 请完全退出并重启 DSH，继续旧会话前先检查权限。[自定义模式](docs/features/custom-modes.md)已移除，Ask、Review、Architect 不再保证只读。需要只读时，在会话权限选择器中选择 **Read Only**。

在**插件管理 → weir-harness** 的版本列表选择新版，点**更新**并确认。提示重启表示新版已安装，重开同一配置后生效；「更新失败，已恢复到 …」表示仍在使用旧版。无需先卸载。[更新记录](CHANGELOG.md)

如果 DSH 已下载更新，但点击「安装并重启」后又提示重试，请先在 DSH 0.3 中把 Weir 更新至 3.2.5，完全退出并重新打开应用，让修复生效。不必关闭系统通知。升级到 DSH 0.4 前，请先确认有[匹配的 Weir 版本](docs/compatibility.md)，否则新宿主会跳过旧版插件。

## 你说的是手感，不是技术方案

假设你正在做一款平台跳跃游戏。试玩时遇到问题，可以直接这样说：

> **你**：这游戏跳起来有点吞键，尤其是跑到平台边上、还有快落地的时候。帮我调顺一点。

> **Weir · 示例回复**：现在跑出平台边缘**晚一点按跳**，角色还能起跳。快落地时**提前按**，脚一沾地就会跳起来。跳跃高度和重力没改，按住跳跃键也不会连续起跳。
>
> 两段时间都能在角色配置里单独调。你可以直接进关卡试手感，不用改代码。

你不用先查清这两种情况叫什么，也不用给 AI 派活、催它补测试。Weir 跟进这些细节，**你来判断跳起来对不对味。**

[去官网看怎么改的、怎么验的 →](https://weirlabs.github.io/weir/?lang=zh#conductor)

## 什么时候用 Weir

| 你想做的事 | Weir 怎么帮忙 |
| --- | --- |
| 同时核对代码、文档和测试 | [总指挥](docs/features/orchestrator-persona.md)按需[分工](docs/features/category-delegation.md)，同一会话的代理可从[黑板](docs/features/blackboard.md)复用已验证的发现。黑板在后台准备，读取时可以先聊天。刷新失败时面板标出上次结果；保存后断连，请先核对条目。 |
| 中途追加一项检查 | 总指挥可以把新任务交给子代理，不必重建计划；[已暂停的工作](docs/features/todo-continuation.md)仍然暂停。 |
| 恢复子代理或换用更强的模型重试 | [子代理](docs/features/category-delegation.md)只保留原先获准、且父会话现在仍允许的能力。给运行中的子代理发消息不会重新分配权限。 |
| 只继续其中一项 | 启用 DSH 时间线（Timeline）后，Weir [只跟进你指定的分支](docs/features/todo-continuation.md)；未启用时沿用原生待办。 |
| 重开有委派记录的会话 | 可以先聊天，Weir 在后台核对[委派记录](docs/features/category-delegation.md#根会话恢复与信号时序)。若记录不全，监督查询会标明哪些结果尚未确认；不能据此认定工作已结束。 |
| 弄清任务为什么停在这里 | 在[会话面板 → Weir](docs/features/session-status.md)查看等待和重试原因，在时间线查看任务树和报告。工作树、黑板或编辑锁暂时读不到时，点「刷新状态」重新核对，不会让旧任务重新开工。 |
| 让长任务接得上 | [整理上下文](docs/features/context-pressure-guard.md)成功后，助手可从摘要和交接记录找回当前任务；需要你回应时可发[系统通知](docs/features/notify.md)。 |
| 让几项改动独立推进 | [Worktree 车道](docs/features/git-worktree.md)隔离分支和目录，能区分普通目录与 Git 检查失败。默认 `auto-clean` 自动批准合并或放弃，只尝试移除该车道的工作树和分支，其他工作树即使离线也保留登记。要逐次确认，先输入 `/worktree approve manual`。 |
| 减少多个会话互相覆盖 | [编辑锁](docs/features/edit-lock.md)随预设启用，协调不同会话的受管写入，不覆盖 shell 和外部编辑器；[锚点编辑](docs/features/hashline-edit.md)发现定位已过期时会拒绝整批修改。 |
| 编辑较长文件 | 覆盖写、锚点编辑和跨文件重命名会在写入前准备差异。超出[比较预算](docs/features/hashline-edit.md#写前差异预算)时不会写入。预算按修改前后的全文合计，单个文件过大时，即使只改一行也可能超限。 |

## 按需调整

- **指定交付方式**：在 [设置 → Weir → 主代理自定义指令](docs/features/settings-page.md)写下「先给结论，再列证据和未验证项」。Weir 和 [Weir 创造模式](docs/features/preset-packaging.md)的主代理共用这份指令，子代理不会自动继承。开发或调试 DSH 本身时选创造模式。
- **让助手记住习惯**：在[偏好与品味](docs/features/preferences-and-taste.md)审阅、修改或撤回偏好。可以先聊天，偏好就绪后助手会在下一步收到补充。面板分区加载，「—」表示数量还未确定。若保存后显示「待核对」，刷新只会读取结果，不会重复提交。偏好学习和新会话自动代答默认开启，可分别关闭。低风险问题会先显示建议，你可以在倒计时结束前接手。审批、计划评审和破坏性操作不会自动代答。
- **挑选模型**：在[设置 → Weir 模型路由](docs/features/category-delegation.md#配置)为不同任务指定首选和备选模型，不设置也可以使用。
- **只读助手不能运行命令时**：先检查[只读命令设置](docs/features/settings-page.md)。载入规则时，对话仍可继续；这时新派出的只读助手不能运行 Shell 命令。确实需要执行命令，请等规则就绪后再委派。
- **按提示词触发工作方式**：[意图门](docs/features/intent-gate.md)会忽略代码和引文中的关键词。自定义规则超时或检查不完整时，原提示词照常发送，不会在下一轮补发指令。
- **选择本次可用的工具**：在右栏 [Capabilities](docs/features/session-capability-manager.md) 勾选技能和受管 [MCP 服务](docs/features/mcp-server-management.md)，点击 **Apply**。安装不等于本会话启用。经典模式下，各服务独立启动；已就绪且选中的服务可以先用，不必等齐。需要查定义、引用或跨文件重命名时，先在设置中开启 [LSP](docs/features/lsp-integration.md)，再在会话里启用。同一工作区的会话可共用语言服务，关闭本会话的开关不会中断其他会话的使用。
- **重开或分叉会话**：可以先聊天。Weir 在确认选择前暂不开放受管能力。分叉会保留当时的选择和对话，历史里出现过的技能不代表现在还能加载。如果无法恢复，请在 [Capabilities](docs/features/session-capability-manager.md) 核对来源，再按提示点 **Apply**。
- **核对已应用的选择**：如果提示能力已应用、但未能确认变更通知已保存，请在 [Capabilities](docs/features/session-capability-manager.md) 核对当前选择。通知是给模型的说明，不决定权限，无需为了补通知再点一次 **Apply**。
- **遇到读取失败**：在相应面板重试即可。模型目录或语言服务状态暂时不可用时，正在编辑的选择和草稿会保留。安装、重启服务或发送测试通知后若没有收到结果，请先核对当前状态，避免重复操作。

<details>
<summary>查看随包提供的技能</summary>

| 任务 | 技能 |
| --- | --- |
| 查资料、核对来源 | `research` |
| 跟进复杂任务、验收结果 | `deep-work`、`review-work` |
| 定位问题、编码、重构 | `debugging`、`programming`、`refactor` |
| 清理冗余代码 | `remove-ai-slops`、`remove-deadcode` |
| 管理提交、协作评审 | `git-master`、`work-with-pr` |
| 配置 MCP 服务 | `mcp-server-setup` |

可用技能以本会话已应用的选择为准。用 `load_skills` [委派任务](docs/features/category-delegation.md)时，如果有技能不可用或正文超限，整批都不会启动。[浏览技能目录](plugins/weir-harness/skills/)

</details>

Weir 不会接管其他预设的对话。[系统通知](docs/features/notify.md)对整个 DSH 配置（profile）生效，可在设置中关闭。Windows 通知图标尚未就绪时，先发送不带自定义图标的通知，不会在图标就绪后重发。

## 了解更多

[官网](https://weirlabs.github.io/weir/) · [特性与配置](docs/features/README.md) · [本地审计](docs/features/tool-usage-observability.md) · [开发与测试](AGENTS.md) · [品牌资产](docs/assets/brand/) · [MIT 许可](LICENSE)

开发者可在克隆仓库后用 `dsh plugin --profile <profile> add <repo>/plugins/weir-harness` 链接本地源码。参阅[开发指南](docs/contributing/development.md)和[旧委派工具迁移说明](docs/features/category-delegation.md#高级编排边界breaking)。
