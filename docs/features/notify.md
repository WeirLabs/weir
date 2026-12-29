# 系统通知（notify）

> 会话需要你处理、出错或跑完一件长任务时，以 DeepSeek Harness 自己的名义弹出一条系统通知——不必一直盯着窗口。

## 概述

助手常在后台跑很久，中途又会停下来等你：审批一次危险操作、回答一个问题、评审一份计划。人不在屏幕前，这些停顿就是白白浪费的时间。本特性监听会话状态变化，在**需要你**或**有结果**的时刻发出一条系统通知。macOS / Linux 上通知由 DSH 页面以网页通知弹出，来源是 **DeepSeek Harness**（带它的图标，授权在「系统设置 → 通知 → DeepSeek Harness」）；**Windows 例外**——页面腿在那里既弹不出也无法报告失败（取证见「投递路由」），因此直接由宿主调用 PowerShell WinRT Toast 命令，并优先通过当前用户注册表 AUMID（`DeepSeek.Harness.Weir`）与安装目录解析出的官方图标以 **DeepSeek Harness** 品牌呈现（失败时自动降级回 Windows PowerShell 身份）。页面不可用时同样退回各平台自带命令（macOS 通知中心、Linux 桌面通知、Windows toast）。

它挂在 **profile 层**（与设置行 `weir-settings` 同级），因此覆盖该 profile 下的**所有**会话，不限于 Weir 预设。它只是观察者：不写会话日志、不续推、不影响任何回合。

## 用户可见行为

- **需要你处理**（立即通知）：
  - 工具需要审批（`approval/asked`）：「Approval needed — <会话> — wants to use <工具>」。
  - 助手提问（`ask_user_question`）：「Question for you — <会话> — <问题首句>」。
  - Worktree 车道的合并批准与放弃确认卡片（`worktree/question` 事件）：「Question for you — <会话> — <卡片问题>」。收尾三选一卡片**不通知**——它总是紧跟在你刚答复的合并批准、或你亲手输入的 `/worktree land` 之后。
  - 计划待评审（`exit_plan_mode`）：「Plan ready for review」。
  - 一轮任务失败、被 hook 中止、被阻塞或触达输出上限：「Task failed / Task stopped」。
- **有结果**：
  - **非 Weir 预设会话**：一轮任务正常结束且耗时不少于最短时长（默认 15 秒）：「Task finished — <会话> — finished in 2m 10s」。
  - **Weir 预设会话（`weir` / `weir-creative`）**：从用户交办到主代理完成验收，按整个编排周期的耗时通知一次。主代理空闲、活跃子代理全部结算、本次范围无待复核项、静默窗口内没有再次唤醒，才可报完成。常驻后台 shell、空闲驻留的子代理和无关历史计划不计为本次待验收工作。
  - 仅在无需进一步验收的普通周期，最后一个子代理结算而主代理未被唤醒时，才可用 `childSettleMs`（默认 2000ms）兜底。暂停、停滞、仍未完成、验证失败或收到报告却没验收都不报完成。
  - 主任务已预约的重试即使跨过静默窗口，也不逐次报错。重试成功不补报旧失败；被停止、暂停或新请求取代的旧预约不再报警。最终失败、需要介入的停滞或阻塞按「需要你处理」设置最多提醒一次。
- **不通知**：你自己按下停止；委派出去的子代理（它们的结果经后台任务通知回到父会话，只有顶层会话报告）；低于最短时长的快速回合。
- 子代理触发的审批归到其顶层会话名下通知。
- 通知标题用会话标题，无标题时退回工作区目录名。
- **来源署名**：macOS / Linux 上是 **DeepSeek Harness**（网页通知，带 DSH 图标）；Windows 上优先通过每用户 HKCU AUMID（`DeepSeek.Harness.Weir`）+ 安装目录官方图标（`.ico` + Toast `appLogoOverride` `.png` + 归属行）以 **DeepSeek Harness** 呈现，自定义身份异常时自动降级回「Windows PowerShell」并单次告警。
- 设置页新增「系统通知」组，改动即刻生效、无需重启。
- **窗口在前台时默认不通知**：你正看着 DSH 窗口时不打扰；设置项「窗口在前台时」可改成「始终通知」。窗口在后台、被遮挡或失去焦点时正常通知。
- **连续通知不再互相吞掉**：同一会话的同类通知合并为一条并重新提醒；不同会话、不同类型互不覆盖（见下文「投递路由」的 tag 策略表）。
- **macOS 通知权限面板**：设置页「系统通知」组末尾在宿主为 macOS 时多出「通知权限」条目（其他平台不显示），点「管理」弹出面板，检测并引导 **DeepSeek Harness 自己**的通知权限，详见下文「权限面板」。

## 配置

设置页「系统通知」组（`weir-settings` 的 `notify` 段；volatile，在线编辑）：

| 键 | 默认值 | 说明 |
|---|---|---|
| `notifyEnabled` | `true` | 总开关；关闭后任何事件都不发通知 |
| `notifyOnComplete` | `true` | 一轮任务正常结束时通知（受最短时长约束） |
| `notifyOnAttention` | `true` | 需要你处理的各类通知：审批、提问、计划评审、失败/中止 |
| `notifyMinTurnSeconds` | `15` | 只有运行至少这么久的回合才通知完成；`0` 表示每轮都通知 |
| `notifySound` | `true` | 在支持的平台播放提示音（macOS `Glass`、Linux `message-new-instant` 提示、Windows 系统默认音） |
| `notifyForeground` | `skip` | DSH 窗口在前台（可见且有焦点）时是否通知：`skip` 不通知（默认）、`always` 始终通知。即时生效 |

代码级调参（模块行 `config`，不进设置页）：`settleMs`（默认 `1500`，主回合结束后的静默确认窗）、`childSettleMs`（默认 `2000`，Weir 会话最后一个子代理结算后主代理未被唤醒时的兜底确认窗）、`coalesceMs`（默认 `3000`）。非法设置值回退到默认值，不抛错。

## 设计细节

- **挂载**：`cordis.patch.yml` 的 profile 级行 `weir-notify`（`weir-harness/notify`），紧随 `weir-settings`。只用 host-plane 服务（`weirSettings`、`sessionProjections`、`sessions`），无 realm 隔离要求。`package.json` 新增 `./notify` 导出——**新增导出需要重启应用才能解析（S19）**。
- **事件来源**（均为 cordis 事件，不依赖启发式）：
  - `session/event`：`turn/start`（记录起点）、`turn/end`（按 `reason` 分类：`completed` / `error` / `blocked` / `max-tokens` / 非用户的 hook 中止；`aborted{user|parent|disposed}`、`interrupted`、`forked`、未知 kind 一律静默）、`approval/asked`、`tool/call`（工具名为 `ask_user_question` 或 `exit_plan_mode`）。
  - `agent/status`：转为 `running` 时撤销已暂存的完成通知。
  - `session/disposed`：清理该会话的定时器与计时。
  - `worktree/question`：Worktree 车道的决策卡片不经过工具层（车道服务直接调用 `userQuestions` 服务，见 [git-worktree.md](git-worktree.md)），不会产生白名单内的 `tool/call` 事件；worktree 模块在弹出**合并批准**与**放弃确认**卡片前 side-emit 此 cordis 事件（载荷为会话与卡片问题文本），本模块按 question 类型投递。卡片 id 白名单在 worktree 侧（新 id 默认不通知）；本监听器与 `session/event` 监听器同一纪律：整体 try/catch，异常只记 `warn`。
- **结算窗口与 Weir 编排周期（Episode）**：
  - 非 Weir 会话沿用单回合 `settleMs`（1500ms）暂存逻辑：窗口内重新运行即撤销。
  - Weir 预设会话与[会话面板](session-status.md)共用活跃子代理判断及[任务自动续推](todo-continuation.md)只读摘要。主代理等候运行中的后台子代理、可续聊子代理、监督成员（含退避期间）结算时，记录 `awaitingChildren`。通知在结算时复核当前结果，不能仅凭收到 `turn/end` 或重试开关已开就推定完成或一定重试。用户中断清空当前周期并静默。
  - 审批、提问、计划评审与 Worktree 决策卡仍即时提醒。主回合最终失败或中止不等无关子代理。
- **合并（coalesce）**：同一顶层会话、同一类型在 `coalesceMs` 内只发一条（并行工具调用同时请求审批时不刷屏）。
- **重放保护**：事件时间早于 60 秒的视为历史重放（会话恢复），不通知。
- **投递**：判定在宿主、弹出在页面（Windows 例外，见下文「投递路由」）。宿主是 Node 模式子进程，没有 Electron `Notification`，所以**兜底路径**调用各平台自带命令（`src/notify/commands.js`，纯函数构造，`notifier.js` 注入 `execFile` 执行）：
  - macOS：`osascript`，标题/正文以 argv 传入脚本的 `item N of argv`，**从不拼进脚本源码**。
  - Linux：`notify-send`（libnotify），`--` 终止选项解析。
  - Windows：PowerShell 5.1 WinRT `ToastGeneric`，脚本经 `-EncodedCommand` 传入，文本与品牌元信息均走环境变量；`src/notify/windows-branding.js` 在运行时探测已安装 DSH 资源目录中的官方图标，无外部依赖封装 22 字节 PNG-in-ICO 并缓存至 `%LOCALAPPDATA%\DeepSeekHarness\weir-notify\`（自动剥离 `\\?\` 前缀）；脚本幂等写入 `HKCU:\Software\Classes\AppUserModelId\DeepSeek.Harness.Weir`（`DisplayName = DeepSeek Harness`、`IconUri`、`IconBackgroundColor = 0`，不需管理员权限、不写开始菜单快捷方式），XML 附加 `<image placement="appLogoOverride">` 与 `<text placement="attribution">`。弹出前检查 `ToastNotifier.Setting`（容忍首次未就绪的 `0x80070490`），明确禁用时写 stderr 并 `exit 3`；自定义 AUMID 异常时同脚本内自动降级回 PowerShell AUMID（仍保留 `appLogoOverride`），宿主按原因单次告警。
  - 其他平台：启动时告警一次，之后静默。
- **文本纪律**：模板文字为英文；会话标题、问题、失败信息等实例内容原样透传（跟随会话语言），清洗控制字符与换行并截断（正文至多 160 字符）。
- **模块划分**：`policy.js`（分类/去重，纯）、`messages.js`（文案，纯）、`commands.js`（平台命令，纯）、`notifier.js`（投递）、`index.js`（事件接线与平台路由：`PAGE_DELIVERY_PLATFORMS` / `usesPageDelivery` 决定是否建页面通道；`wire()` 可注入 notifier/时钟/定时器，`apply()` 带平台测试缝）。`policy.js`、`messages.js` 在 `jsconfig.json` 的纯模块清单内受 tsc 检查；`commands.js` 用到 `Buffer`，与 `notifier.js` 一样不入清单。

## 投递路由

宿主**判定**该发什么（分类、结算窗口、合并、重放保护都在 `src/notify/index.js` / `policy.js`）。**走哪条腿由平台决定**：页面腿既能弹出、又能报告失败时才优先交给页面（`src/notify/index.js` 的 `PAGE_DELIVERY_PLATFORMS`，即 `darwin` 与 `linux`）；否则直接走系统命令。

```
会话事件 → 宿主判定 ┬─ darwin / linux → web-channel（队列）
                    │                    ├─ 有页面在拉取 → 页面取走 → 弹出网页通知 → ack
                    │                    │                     ├─ shown / suppressed → 结束（不兜底）
                    │                    │                     ├─ pending → 结束（不兜底，告警一次）
                    │                    │                     └─ blocked / error / threw / unsupported / 4 秒无 ack → 系统命令兜底
                    │                    └─ 没有页面在拉取 → 系统命令兜底
                    └─ win32 / 其他平台 → 直接系统命令（macOS 通知中心 / Linux 桌面通知 / Windows toast）
```

- **宿主→页面用长轮询**：页面启动后串行 `POST /api/weir-notify/web/pull`。有待发通知就立即返回，页面弹出后 `POST /api/weir-notify/web/ack` 回报结果。没有通知时默认且最多等待 4 秒，返回成功空值；页面不发 ack、不计失败，直接续拉。选长轮询是因为 `connection.fetch.register` 的响应是缓冲的、流式未经验证，长轮询只用已验证的请求/响应形态。页面端点由 `weir-notify` 行注册，**不新增包子路径**，且只对 `darwin` / `linux` 注册（Windows 没有页面腿，不注册 `pull` / `ack`）。
- **一条通知只交给一个拉取者**（多标签/多窗口不会重复弹），取走即出队；页面请求被中止时，挂起的拉取被释放。
- **页面确认与兜底**：`shown` / `pending` / `suppressed` 是终态，不再兜底；`pending` 表示页面发出后 2.5 秒内未确认，宿主只告警一次。最近 30 秒无轮询、页面明确失败或取走后 4 秒无 ack 时，尝试一次系统命令。若页面已经显示但回执丢失，宿主无法判断真实显示结果，不保证跨通道恰好一次。
- **前台抑制由页面判定**：页面弹出前检查 `document.visibilityState === 'visible' && document.hasFocus()`。前台且 `notifyForeground=skip` 时回报 `suppressed`（视为已处理，**不兜底**，否则抑制会被系统通知绕过）；设置值随每条待发通知下发，改设置即时生效。宿主兜底路径（页面不可用）因窗口显然不在前台，不受该开关影响。
- **先关后开**：同 `tag` 的新通知到来时，页面先 `close()` 旧的再新建，保证每次都是一次全新弹出（部分系统对同 tag 替换即使带 `renotify` 也可能不再提醒）。

### 为什么 Windows 不走页面腿

页面腿在 Windows 上**既弹不出、也不会报错**，两头都不成立：

- **弹不出**：Electron 文档「Platform considerations → Windows」要求应用在开始菜单里有带 **AppUserModelID** 的快捷方式、并注册对应的 **ToastActivatorCLSID**，Windows 才会显示 toast；宿主发布物（`app.asar`）里没有任何 `UserModelId` 声明（实测 `grep -a -c UserModelId` = 0），Chromium 于是只写一条 DLOG 就丢弃该通知。
- **不报错**：渲染进程的 `Notification` 只在「非安全上下文」或「权限未授予」时派发 `error`。DSH 以 `dsh-app:`（`standard: true, secure: true`）加载页面，且除麦克风外的权限一律授予，所以在 DSH 窗口里 `error` 结构上不可达——页面能回报的只有 `shown` / `pending`，两者都是终态。页面腿一旦先拿到通知，就把兜底永久堵死了，而且不留下任何日志。

因此 Windows 直接由平台命令投递：PowerShell WinRT toast 的 AUMID 指向操作系统为「Windows PowerShell」注册的快捷方式，这条腿能真正弹出；代价是来源显示为「Windows PowerShell」（见「用户可见行为」）。macOS / Linux 的网页通知没有这个问题，仍以页面优先。

**页面端点只对 `darwin` / `linux` 注册**（`/api/weir-notify/web/pull` 与 `/api/weir-notify/web/ack`）：Windows 上 `apply` 不创建页面通道，`wireNotifyPermissions` 只注册两个权限端点（`/permissions/status` 报 `supported: false`，`/permissions/action` 仅在 macOS 可执行），页面无从拉取。

### tag 策略表

实测发现：网页通知里**相同 `tag` 的新通知会替换仍在显示的旧通知，且默认不重新提醒**，连续发送时后面的会「没生效」。因此 `tag` 由宿主按固定策略生成（`src/notify/tags.js`，纯函数）：

| 场景 | `tag` | `renotify` | 理由 |
|---|---|---|---|
| 同一顶层会话、同一类型反复出现（并行审批、连续提问） | `weir:<顶层会话id>:<类型>` | `true` | 合并为一条，但每次新事件仍重新提醒，不会被吞 |
| 不同顶层会话 | 因会话 id 不同而不同 | — | 互不覆盖，不会漏看别的会话的审批 |
| 同会话不同类型（审批 / 完成 / 失败） | 因类型不同而不同 | — | 互不覆盖 |
| 需要完全不合并 | 不设 `tag` | — | 每条独立堆叠（本版不使用，保留给后续） |

委派子代理的通知按其**顶层会话**取 `tag`，与父会话合并。宿主既有的 `coalesceMs`（3 秒）合并窗口**保留作为节流**：窗口内丢弃重复，窗口外靠 `tag` 替换并重新提醒，两层语义一致。

## 权限面板（仅 macOS）

通知以 **DeepSeek Harness** 自己的名义弹出（`com.deepseek.dsh`），所以需要在 macOS 里允许 DeepSeek Harness 发送通知；面板用来检测并引导。

> 历史：最初的实现经 `osascript` 发出，macOS 把它算到「脚本编辑器」，而它在系统通知偏好里只有一条没有授权值的记录、**不会出现在「系统设置 → 通知」的应用列表里**，无从授权，通知很可能被静默丢弃。改为页面网页通知后，来源与授权都落在 DSH 自己身上；`osascript` 只作兜底，不再需要用户管理它。

- **显示条件**：以宿主平台为准，不看浏览器所在平台。读取时在设置行提示「检测中…」，失败可点「重新检测」；确认不支持的平台不显示入口。重查只读权限，不发送通知、不修改系统设置。
- **检测**：宿主经 `osascript -l JavaScript` 的 `CFPreferencesCopyAppValue` 只读读取 `com.apple.ncprefs`，取 `com.deepseek.dsh` 的 `auth`/`flags`（约 0.1 秒，无需额外权限）。三态判定：`auth` 含弹出提醒位（4）→ **已允许**；`auth` 明确为 0 或不含该位 → **未允许**；没有该发送方记录、`auth` 缺失（沿用系统默认）、读取失败 → **无法判定**，并给出具体原因。不依据 `flags` 样式位提升为已允许——实测它与 `auth` 不同步。该偏好格式未公开，面板明示「仅供参考」。同时显示页面自己的 `Notification.permission`（已允许 / 已禁止 / 尚未询问）；已禁止时说明页面无法再次询问，引导去系统设置手动开启。
- **引导流程**：一次只突出一个主动作。未允许/无法判定时：「发送测试通知」（在这次点击里先请求页面权限——浏览器只在用户手势里弹授权提示——再经**真实投递路径**发出，所见即所得；首次可触发授权）→「打开系统通知设置」（打开 `x-apple.systempreferences:com.apple.Notifications-Settings.extension`，提示在列表中找到「DeepSeek Harness」、打开「允许通知」并选「横幅」或「提醒」）→ 等待。打开设置后每 2 秒自动重新检测，最长 3 分钟；检测到已允许即停止轮询并请你再发一条测试通知，最后由你确认「看到了/没看到」。选「没看到」会提示检查专注模式/勿扰、提醒样式、以及窗口在前台时的设置，并可重来。系统设置里的开关始终由你亲手打开，**不会尝试代点**。测试通知用 `foreground: 'always'`，因为你此刻正看着设置页。
- **取消与结果不明**：检测等候最多 10 秒。若已关闭面板，迟到的授权回复不会再触发尚未发出的测试。已交付的测试不等于已显示；动作失联时面板提示重新检测，不自动重投。
- **端点**：`POST /api/weir-notify/permissions/status`（任意平台可调，返回 `supported`）与 `POST /api/weir-notify/permissions/action`（仅 macOS；白名单 `test` / `open-settings`，无参数，未知动作与非 macOS 一律拒绝且不执行命令）。`test` 走 `sendTest`（即真实通道），不自带命令；`open-settings` 用绝对路径 `/usr/bin/open`，读取用 `/usr/bin/osascript`（GUI 进程 PATH 最小化，S21）。端点由 `weir-notify` 行经 `ctx.inject(['connection'])` 接线（S19/S20），不新增包子路径，所以**无需重启**，重新应用 bundle 即可。
- **模块**：宿主 `src/notify/permissions.js`（判定、读取、动作）与 `permissions-admin.js`（端点接线）；浏览器 `lib/client.notify-permissions.js`（面板，带错误边界）与 `lib/client.notify-web.js`（投递引擎）。面板用官方 `Modal` 与 `Button`，Escape、遮罩点击与焦点还原由其内建。投递引擎由入口 `apply` 启动、**不依赖设置页是否打开**。
- **探针的结论已并入主流程**：早先面板里有个独立的「以 DeepSeek Harness 名义发送（测试）」实验区块，用来验证网页通知能否以 DSH 名义弹出；实测通过后已删除，其发送能力成为真实投递路径，面板的「发送测试通知」直接走它。

## 边界与失败语义

### 请求、平台命令和图标的预算

- 通知、会话状态、LSP 管理的 POST 请求在**进入插件之后**最多读 64 KiB、256 块、1 秒。坏 JSON 或无效 UTF-8 返回 400，超量 413，超时 408，取消或注销 409；同一路径最多 16 个在途请求，满时返回 503。DSH 的 `buffered` 可能在此之前已经收完整包，不受这条限制。收到取消或注销时停止等待并尝试关闭读取器；不合作的任务在结算前仍占名额。
- 总时限从插件入口起算：权限接口 9 秒，页面长轮询 6 秒（含收包），ack 和会话状态 5 秒，LSP 列表 120 秒，安装默认 601 秒（执行上限仍为 600 秒）。安装与版本探测各最多 8 个子进程，每次合并输出最多 256 KiB、4096 块；超限中止，不采信残缺版本。安装展示超过 8000 字符时标明截断。取消已发出的安装不保证回滚，重试前先核实现状。
- DSH 0.3 RC5 在安装更新前最多等待 10 秒让在途请求结束。即使通知通道无响应，拉取接口也会在上述 6 秒预算耗尽时返回 408。超时或更新期间宿主暂拒新请求（503）都不是空成功，页面按失败退避，恢复准入后继续拉取。
- 每个页面通道最多挂起 16 次拉取，待取和待确认通知合计最多 64 条；超量通知直接尝试系统命令。拉取成功、超时、取消或关闭都会释放监听器。每次投递使用独立回执 ID，旧挂载的回执不能触发新通知回退。卸载时丢弃未交付的通知，不补发。
- 同一模块实例下，投递命令最多 8 个、权限命令最多 4 个、图标进程最多 1 个，分别限时 10、8、5 秒，标准输出和错误输出各限 16 KiB。满载时不排队，通知可能漏发。
- **派发和卸载**：调用平台命令不代表命令已执行完毕，更不代表系统已显示通知。卸载时立即停止接收请求、取消权限和图标任务；已派发的投递命令共享最多 1 秒收尾时间，全部关闭即结束，不重置原截止。到期清理管道，只向尚未退出的命令请求一次终止。已收到 `exit` 或已有退出码、终止信号时不再终止；管道可能仍在传输，收到结果回调或进程退出都不释放名额，有进程句柄时等 `close` 才释放。已交给系统的动作不能撤回，不因卸载或结果不明重投。
- Windows 挂载时由独立 Node 辅助进程 `windows-icon-entry.js` 探测资源与更新缓存，安装目录最多向上检查 8 层，每个候选仅接受不超过 2 MiB 的普通文件。没有可用的 `LOCALAPPDATA`、资源不可读、进程不可用或准备未完成时，仍按原通道发送一次，不附加图标。按时完成的图标只用于后续通知，迟到结果不触发重发；强制终止时可能遗留未发布的临时缓存文件。
- **永不影响回合**：监听器内的任何异常（包括投递失败）都被捕获并只记 `warn`；通知命令 10 秒超时即放弃；暂存的定时器 `unref`，不会拖住进程退出。
- 投递失败按原因**每种只告警一次**（命令缺失 `ENOENT`、命令报错、无法启动）。Linux 无 `notify-send` 时即为「未安装，系统通知不可用」。
- **Windows 的「弹不出来」现在有信号**：WinRT 的 `ToastNotifier.Show()` 没有同步失败返回，异步的 `ToastNotification.Failed` 事件又无法被「发完即退出」的进程等待，所以脚本在弹出前读 `ToastNotifier.Setting` 作为同步代理——只要不是 `Enabled`（被用户、组策略、应用清单或单应用开关关掉），就向 stderr 写 `Windows toast notifications are unavailable: <Setting>` 并以退出码 3 结束；宿主据此走既有的「每种只告警一次」路径，告警里带具体原因，而不是静默。该退出只说明「系统开关不允许弹」，不改变投递语义（不重试、不阻断）。
- **提权运行的宿主会静默吞掉两条腿的 toast**：Microsoft 明示「应用以管理员权限运行时通知不受支持，`Show` 会静默失败」，页面腿与命令腿同时失效；这不是 `ToastNotifier.Setting` 能反映的状态，也无法检测。要可靠收到通知，以普通权限启动 DSH。
- **不点击跳转**：网页通知的点击回调理论上可行，但本版未做——点击通知不会把窗口带到前台或定位到该会话。
- **窗口关闭后收不到网页通知**：网页通知只在 DSH 窗口运行时有效。没有页面在拉取时自动走系统命令兜底；但兜底在 macOS 上仍归属「脚本编辑器」，**可能因无授权被系统丢弃**，且不受「窗口在前台时」开关影响。这是已知取舍。
- **专注模式/勿扰会照常拦截**，且无法检测。窗口在前台时系统通常不弹横幅，所以默认前台不通知并不会损失什么；需要前台也提醒就切到「始终通知」。
- 提问通知在 `ask_user_question` 的 `tool/call` 落盘时发出——即使该提问是限时的、之后被超时放行，通知也已发出（它在提问时刻本就该打扰你）。
- Worktree 卡片通知在卡片弹出前现场发出——即使卡片之后被取消、超时被关闭或用户不作答，通知也已发出（它在提问时刻本就该打扰你）。该事件是纯 cordis 信号、不经 `session/event` 源，因此不受 60 秒重放保护约束，也永远不会在会话恢复时被重放。
- DSH 的 goal 特性已从 Weir 预设排除（见 [preset-packaging.md](preset-packaging.md)），不存在 goal 轮转唤醒源；所有完成/受阻通知只走上述 `turn/end` 路径。
- **实机验证状态**：macOS 路径已在本机实际调用 `osascript` 与真实 headless 集成场景（`notify-orchestration`、`notify-worktree`）验证通过。**Linux 未经实机验证**（只有命令构造与注入 `execFile` 的单元测试）。**Windows 品牌化 Toast 与降级脚本已完成命令/二进制封装单元测试，但尚未在真实 Windows 宿主上实机验收**——验收方法是把 `.weir/weir-notify-windows-diagnose.ps1` 拷到 Windows 上运行：第 2 节检查 HKCU AUMID 与缓存图标，第 4 节分别探测自定义 AUMID 与 PowerShell 兜底方的 `ToastNotifier.Setting`（容错 `0x80070490`），第 5 节发送与生产 `WINDOWS_SCRIPT` 一致的完整载荷。
- 权限面板的边界：专注模式/勿扰数据在受保护目录（`~/Library/DoNotDisturb/DB/` 读取被系统拒绝），无法检测，面板只做提示；端点或命令失败时面板显示错误并给出手动路径（系统设置 → 通知 → DeepSeek Harness），不影响设置页其余内容与通知本身；面板渲染异常被错误边界限制在面板内。
- 页面通道失败的边界：长轮询请求失败时页面按 1/2/5/10/20 秒退避重试、不会热循环；ack 失败不会卡住轮询（宿主 4 秒后兜底）；通道的任何故障只记警告、不影响会话回合、日志或续推，宿主不向会话日志追加事件。
- **实机状态**：「以 DSH 名义弹出」已由探针在真实 DSH 里实测通过（弹出且来源为 DeepSeek Harness；系统偏好里 `com.deepseek.dsh` 的 `auth=7`）。**投递通道（长轮询、前台抑制、tag 先关后开）与权限面板的新版视觉呈现尚未在真实页面上验证**——本会话没有浏览器控制，仅有单测。

## 测试

- [管理请求](../../plugins/weir-harness/test/http-json-budget.test.js)、[安装取消](../../plugins/weir-harness/test/lsp-admin.test.js)、[命令预算](../../plugins/weir-harness/test/notify-budget.test.js)：真实 `Request`、模拟平台命令和权限、挂起图标进程、注销后迟到与关闭清理。此批测试不调用系统通知或修改权限，不代表 Windows 实机、GUI 或打包宿主验收。
- [退出后的管道](../../plugins/weir-harness/test/notify-command-exit.test.js)用短命 Node 子进程把输出管道传给后代，验证迟到超量不会再次终止。安装版 [notify-worktree](../../plugins/weir-test-harness/src/scenarios/notify-worktree.js) 在 macOS / Linux 先用零参数检查 PATH 替身可执行且没有投递记录，再由真实合并提问触发生产派发，核对唯一的标题、正文及顺序。此场景不验证桌面显示或首次启动新脚本的耗时。
- 单元测试：`plugins/weir-harness/test/notify.test.js`
  - `classifyTurnEnd` 全 reason 表、`isChildSession`、`attentionOfToolCall`、合并窗口。
  - 文案：清洗/截断（含 code point 边界）、时长格式、各类型模板、无标签与超长正文。
  - 平台命令：文本只走 argv/环境、不入脚本源码、`--` 终止选项、静音与紧急度、Windows 脚本含 `$notifier.Setting` / `exit 3` 且不再依赖链式调用。
  - 投递：超时与 env 合并、缺命令只告警一次、同步抛错不外溢、不支持平台。
  - 接线：结算窗口与撤销（`agent/status`、新回合）、最短时长、子会话/用户中止静默、审批合并与归属顶层、提问/计划即时、`worktree/question` 即时投递与裁剪、无效载荷降级、`onAttention` 关闭即静默、重放保护、设置覆盖层实时生效与非法值回退、dispose（四个监听器全部注销）、监听器内异常不外溢。
- Worktree 侧：`test/worktree-ask-notify.test.js`（ask 漏斗的 side-emit：`merge`/`abandon` 白名单 emit 携带会话与问题、`cleanup` 与未知 id 及空问题列表静默、缺 `userQuestions` 服务拒 `NO_PROVIDER` 且不 emit、emit 抛错只告警不打断 ask）。
- 设置：`test/client-settings-page.test.js` 与 `test/settings-fields.test.js` 钉住 `FIELDS` ↔ patch 行 ↔ 设置页字段集对拍。
- 权限面板：`test/notify-permissions.test.js` 覆盖权限判定、探测输出、固定白名单、端点拒绝与注销；`test/client-notify-permissions.test.js` 覆盖不支持的平台、局部重查、三态引导、关闭时取消、动作失联、轮询截止、手动路径和双语提示。`test/client.test.js`、`test/client-settings-page.test.js` 核对分块和设置行。这些测试不操作真实系统权限。
- 投递路由：`test/notify-web-channel.test.js`（同文件含 `tagFor` 用例：同会话同类型相同、不同会话/类型不同、特殊字符安全；通道用例：无页面直接兜底、多拉取者互斥、终态与兜底结果矩阵、确认超时、迟到 ack、`pending` 只告警一次且不兜底、`shown` 不告警、取走后断开、dispose）、`test/notify.test.js` 的路由用例（`usesPageDelivery` 平台表、`apply` 按平台注册端点（win32 只有两个权限端点、darwin 四个）、经通道发出带 tag/renotify/foreground、子会话归属顶层、前台设置即时生效与非法值回退）、`test/client-notify-web.test.js`（前台抑制与始终通知、tag 先关后开、权限请求、六种结果码、退避与上限、ack 失败不卡轮询、stop 关闭并中止）、`test/client.test.js`（入口 apply 启动与 dispose 停止、chunk 加载失败无害）。
- Windows 品牌化：`plugins/weir-harness/test/notify-windows-branding.test.js`（22 字节 PNG-in-ICO 二进制头、超过 256px 拒绝、`\\?\` 剥离与 `file:///` 编码、安装目录图标探测与缺失降级）及 `test/notify.test.js`（HKCU AUMID 注册脚本、XML `appLogoOverride`/归属行、转义安全、首次 `0x80070490` 容错、自定义 AUMID 失败自动降级与单次告警、Weir 编排周期通知与无唤醒兜底全矩阵）。
- 集成测试：`plugins/weir-test-harness` 的 `notify-orchestration`（真实后台委派跨越 `settleMs` 期间零提前通知 + 真实聚合器观测 `waiting_children` + 子代理结算唤醒主代理汇总后恰好送达 1 条含编排总耗时与 `1 subagent` 的完成通知）与 `notify-worktree`（真实 `worktree_land` 合并批准卡片触发 `worktree/question` 投递；收尾卡片保持静默；win32 跳过 PATH-stub 断言）。桌面冒烟（重启后触发一次审批/提问/长任务）与 Windows 品牌化 Toast 实机弹窗登记为人工验收项。
