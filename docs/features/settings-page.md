# Weir 设置页

> 设置入口只在全局设置面板：三个页面分别编辑 Weir 预设配置的不同部分。预设配置中的高级参数按条件显隐或默认折叠；重启生效选项有行内标记和保存后提醒。

## 概述

前三个设置分区共享 `weir-settings` 命名空间，每页只保存本页的草稿：「Weir」主页面有 9 个分组；「Weir 模型路由」有 3 个分组；「偏好与品味」分为基本设置和默认折叠的高级设置。`src/settings/sections.js` 的 `FIELDS` 声明了全部 66 个键，其中 52 个属于设置页，14 个仅在配置文件中提供。服务端 schema 与 section 映射由 `FIELDS` 派生；客户端 `GROUPS` 定义页面、分组、显隐和层级，不改变设置的生效语义。

**配置文件面键**在 `FIELDS` 中标为 `page: false`，由服务端导出为 `CONFIG_FACE_ONLY_KEYS`；这些键不渲染在页面上。要修改它们，编辑 profile 的 `cordis.patch.yml` 中 `weir-settings` 行的 `config`。其类型校验、默认值和生效时机与页面可见性无关。

设置键另分两类生效语义：**即时生效**（每次消费时重读，或经 `settings.onChange` 推送）与**重启生效**（消费插件在 `apply` 期一次性快照，volatile 提交不会重读）。后者由两层反馈覆盖：行内常驻「需重启」标记 + 保存后的重启提醒弹窗。

## 用户可见行为

- **局部重试**：模型目录同轮共享，10 秒未返回时结束本轮等待；读取失败后最多自动重试四次（2、4、8、16 秒），也可点击选择器重读。LSP 状态等待最多 30 秒，读取期间和失败后都能编辑自定义服务器；重试只读状态，不执行安装。安装回执不明时请先核实当前状态。通知权限探测未完成时在行内提示，失败可重新检查；明确不支持的平台不显示管理入口。检查权限不会重新发送测试通知，也不能证明先前的通知已显示。
- **目录读取上限**：同一模型选择器实例组最多保留两次尚未返回的宿主调用。超时或关闭页面只停止等待，不会取消宿主调用；两次都卡住时，重复点击或重开页面不会继续发请求。任一调用结束后可再试，旧响应不改写已选模型。

- **主代理自定义指令**：位于「设置 → Weir」最末（系统通知之后）。无论是否已配置，每次进入页面都只显示名称、「可选」和「编辑」。点击「编辑」原地展开，输入自然语言或 Markdown，例如「比较方案时先列证据，再给建议」，用本页保存栏提交。点击「收起」只隐藏编辑区，不会保存、清空或停用指令；本页内再次展开仍可继续编辑草稿。同一 profile 下的「Weir」和「Weir 创造模式」主代理跨工作区共享这段补充要求；子代理不自动继承。它独立于品味学习和项目指令，不改变工具权限。**正文会发送给模型，请勿填写密钥等秘密信息。**
- **修改与撤回**：支持此功能的主会话在保存成功后的下一次提示词装配时采用新值，无需重启。清空或恢复默认后保存即可撤回；不回改已装配的请求，也不抹除历史记录。

- **三个分区**：「Weir」「Weir 模型路由」「偏好与品味」共用 `weir-settings` 配置命名空间，各自只保存本页字段。插件面板没有 Weir 设置项。
- **模型路由**：任务类别和精选代理的模型列表收起时显示已配置行数。点「编辑」展开后，空行分别表示跟随会话模型、继承调用方路由。先选择首选模型，再按需添加备选；按显示顺序取首个可解析的模型。移除首选后下一项成为首选，清空该行恢复继承。供应商或模型未填完整时，先补全或移除该项。
- **分两步保存模型链**：「取消」只放弃本次列表编辑，不影响页面其他草稿。「应用到草稿」把这组改动放进页面草稿，最后点底部保存栏的「保存」才写入设置。配置键 `delegateCategoryChains` 和 `delegateAgentChains` 及其内容格式不变，无需迁移。
- **偏好与品味页只留清晰策略**：页面的「基本设置」（`tasteBasics`）只有两个相互独立、默认均开启的布尔开关——`tasteLearningEnabled`（偏好学习、核心品味卡注入与召回）与 `tasteAutoAnswerDefault`（新根会话默认开启自动代答）；「高级设置」（`tasteAdvanced`，默认折叠）收纳可视化 sidecar 模型链编辑器（`TasteChainEditorField` 绑定 `tasteSidecarChain`）、热卡预算（`tasteHotMaxEntries` / `tasteHotMaxTokens`）、宽限期上下限（`tasteGraceMinMs` / `tasteGraceMaxMs`，宿主校验 `min <= max`）与 sidecar 超时（`tasteTimeoutMs`）。折叠只是视觉层：折叠状态下行不挂载，但暂存草稿、待保存项数与保存计划都照常工作，保存条仍会显示并保存折叠区内暂存的项。
- **条件显隐，即时求值**：细调参数只在其前提成立时出现——翻动总开关（尚未保存）立即显示/隐藏其细调子项；`intentGateProvider/Model/ReasoningEffort`（合并为一行模型选择器）仅在分类器为 `llm` 时出现，`intentGateTimeoutMs` 仅在分类器为 `llm` 或 `jev` 时出现（默认 `regex` 下这一行不存在），`jev*` 仅在 `jev` 时出现；`robashPwsh*`（pwsh 黑白名单）仅在 Windows 宿主出现。隐藏是纯视觉行为：被隐藏条目的已保存值与已暂存草稿都原样保留，后续保存仍按既有契约写入。
- **配置文件面键不上页面**：五个 `guardMask*` 调参键只通过配置文件调整，详见[压力守卫配置表](context-pressure-guard.md#配置)。其余九个是 `todoErrorBackoffBaseMs`、`todoErrorBackoffCapMs`、`tasteStorePath`、`robashDefaultsPath`、`robashDefaultsReload`、`lspIdleMs`、`lspRequestTimeoutMs`、`lspDiagnosticsWaitMs`、`blackboardWriteTokenTtlMinutes`。例如 `tasteStorePath` 仍需重启才生效。
- **层级缩进**：子设置项紧随父条目渲染，以左侧引导线 + 按深度递增的缩进呈现（如 `notifyMinTurnSeconds` 是 `notifyOnComplete` 的子项、两级嵌套）；父条目隐藏时整个子树随之隐藏。组边界不能被 `parent` 跨过。
- **环境门控无闪烁**：依赖宿主环境事实（平台）的条目在事实到达前不渲染任何内容；端点请求失败时这些条目保持隐藏，页面其余部分正常可用（控制台警告一次）。
- **重启标记常驻**：重启生效条目的标签旁常驻「Restart required／需重启」标记，无需先保存。
- **保存与重启提醒**：有未保存更改时，滚动区底部浮出一条吸底保存栏（仅此时渲染，干净页面无多余视觉；外观与分区卡片同款：layer-1 背景、l1 描边、12px 圆角），左侧显示待保存项数（保存被拒时同栏追加既有失败文案），右侧为「放弃更改」（丢弃本页全部暂存草稿）与「保存」；存在非法草稿或保存进行中时保存按钮禁用。离开页面仍丢弃暂存草稿（既有契约不变）；宿主原页脚保存区已移除，每页仅此一个保存入口。保存被宿主全部接受即落地、草稿清空；被拒绝则草稿保留并按既有文案提示。落地且触达重启生效选项时弹出居中警告弹窗，按设置声明顺序点名本次触达的选项；弹窗可经主按钮、遮罩、Esc 或右上角关闭消除，消除不改动任何值。只改即时生效选项不出现弹窗，也不清掉已显示的弹窗；保存失败不出现弹窗；改回原值（无净改动）不算触达。提醒以页面为界：模型路由页没有重启生效键，其落地保存永不弹提醒。
- **覆盖/重置**：被用户层覆盖的字段显示「已覆盖」标记与「恢复默认」入口，行为不变；该开关行同样有覆盖标记与重置入口。
- **默认值显示**：未设置的字段直接显示生效的产品默认值——数字/文本输入框显示格式化后的默认值（如 `intentGateTimeoutMs` 显示 1500、`worktreeRoot` 显示 `.weir/worktrees`、`tasteGraceMinMs` 显示 3000），枚举控件选中默认项（分段控件如 `intentGateClassifier` 选中 `regex`；选项较长的 `worktreeAutoApprove` 用紧凑下拉菜单渲染、同样选中默认项 `auto-clean`——描述符加 `display: "select"` 即切换呈现），与布尔开关显示默认开/关的既有行为一致。显示默认值不等于写入：字段保持「未覆盖」状态、不产生保存计划，只有用户真正编辑才会落值；暂存草稿与已保存值始终优先于默认显示，清空输入则回到默认显示。unset 有语义的键（路由覆盖、委托 chains、`tasteSidecarChain`、五张 whitelist 表、`lspServers`）没有默认值，保持空显示；品味库目录（`tasteStorePath`）以空串为默认（空即「使用 profile 私有存储」）；`robashDefaultsPath/Reload` 同样没有默认值，但已不在页面上（配置文件面键）。
- **[编辑锁](edit-lock.md)**随预设挂载，没有开关或维护面板。旧 profile 的 `editLock*` 设置不再读取，无需清理。要查看占用情况，请展开「[会话面板 › Weir](session-status.md) › 编辑锁」。

### 只读命令白名单

设置页的五张表只追加条目，清空追加项不会清空默认表。启动时后台加载随包默认表；在配置文件中设置 `robashDefaultsPath` 可切换到自定义文件。每张有效表替换对应默认表，未列出的命令不会自动补回。文件缺失或不可读时使用内置表；单张表缺失或损坏时只回退该表并告警。修改文件后请更改 `robashDefaultsReload`（首次设置也生效），不会自动监视文件。

准备期间，工作树模式的主会话拒绝 Shell 调用，新派发的只读子代不获得 Shell，其他设置仍可使用。旧快照和已卸载服务不能继续授权。已有只读子代须同时符合原授权上限与当前规则；冷恢复时若私有回执没有命令上限、当前策略尚未就绪或开关已关闭，则不提供 Shell。详见[委派与守卫](category-delegation.md#只读命令表何时生效)。

## 配置

`orchestratorInstructions` 是可选的即时生效字符串，映射到 `core.instructions`，无默认正文。未配置时输入框为空。编辑时逐字暂存；提交时空串或全空白表示清除，其他文本保留首尾空格、缩进、换行与空行，`{{model}}` 等模板样式文本不展开。

偏好与品味（Preferences & Taste）现有 9 个配置键，默认全部沿产品声明；「偏好与品味」页把它们分成三块：基本设置（`tasteBasics`）里的两个独立默认开启开关 `tasteLearningEnabled`、`tasteAutoAnswerDefault`，高级设置（`tasteAdvanced`，默认折叠）里的 `tasteSidecarChain`（可视化 `TasteChainEditorField`）、`tasteHotMaxEntries`、`tasteHotMaxTokens`、`tasteGraceMinMs`、`tasteGraceMaxMs`（须满足 `tasteGraceMinMs <= tasteGraceMaxMs`）、`tasteTimeoutMs`，以及只在配置文件面出现的 `tasteStorePath`（需重启，详见 [偏好与品味](preferences-and-taste.md)）。重启生效键共 15 个（`FIELDS` 中以 `restart: true` 标记）：

| 分组 | 键 |
|---|---|
| 意图分类 | `intentGateClassifier`、`intentGateProvider`、`intentGateModel`、`intentGateReasoningEffort`、`intentGateTimeoutMs`、`jevEndpoint`、`jevModel`、`jevApiKeyEnv` |
| [任务自动续推](todo-continuation.md) | `todoEnabled`、`todoMaxConsecutive`、`todoErrorRetryMax` |
| 文件编辑 | `hashlineHideStockEdit` |
| 偏好与品味 | `tasteStorePath` |

另两个重启生效键 `todoErrorBackoffBaseMs`/`todoErrorBackoffCapMs` 同样带 `restart: true`（改配置文件后仍需重启才生效），但已列为配置文件面键，不在任何设置页渲染；`tasteStorePath` 同为配置文件面键，因此页面可见的重启生效行共 12 行。

任务自动续推随当前会话可用的 Todo / Timeline 生效，无需选择来源。原先关闭的设置保持关闭，不影响官方任务维护和子代理监督。总上限（默认 8）同时计算补推和已投递的错误重试；错误重试还受连续上限（默认 5）限制。关闭开关时隐藏两项上限，已保存的值不因隐藏而重置。

`guardEnabled`、`guardSoftThreshold`、`guardHardThreshold` 是即时生效项：保存后影响下一次 Weir 压力决策，取消旧配置下的待执行请求；不显示需重启标记，混合保存的弹窗只列其他真正需重启键。阈值有限且满足 `0 < soft < hard < 1`，非法组合在宿主 Standard Schema 校验中拒绝，保留原配置和草稿。原生 DSH auto 的静态策略不随这三项重配。

**「上下文压力 → 遮蔽旧工具输出」**（`guardObservationMaskingEnabled`）默认关闭。打开压力守卫后可见，保存后无需重启。开启后，助手可按指针读取当时的原文，聊天卡片仍显示原始输出；关闭只停止新遮蔽，不撤销已有的有效指针。

条件与层级的落地方案（`GROUPS` 声明；每组可用 `page` 标记归属，缺省为 `main`，另可加 `advanced: true` 声明分组级折叠）：主页面各功能细调参数收为其总开关的子项并以其开启为显示条件（`todo*` → `todoEnabled`、`guard*` → `guardEnabled`、`worktree*` → `worktreeEnabled`、`robash*` → `robashEnabled`、`lsp*`（含 LSP 管理器）→ `lspEnabled`、`notify*` → `notifyEnabled`，`notifyMinTurnSeconds` 再收为 `notifyOnComplete` 的子项）；`robashPwshAllow/Deny` 追加 `{ env: 'platform', in: ['win32'] }`；`intentGateProvider`（模型选择器行，含 folded 的 `intentGateModel`/`intentGateReasoningEffort`）条件 `classifier == 'llm'`，`intentGateTimeoutMs` 条件 `classifier ∈ {llm, jev}`，`jev*` 条件 `== 'jev'`。偏好与品味页的「基本设置」两项彼此独立、无父子依赖；「高级设置」默认折叠（`advanced: true`）。模型路由页的三组（任务类别/精选代理/监督与重试）字段自身都没有 `parent`/`when`：它们不挂在任何开关之下，是独立页面上的无条件组。

## 设计细节

- **条件 DSL（纯数据 AST，客户端求值）**：`when` 节点为 `{ key, equals|in }` / `{ env, equals|in }` / `{ all: [...] }` / `{ any: [...] }` / `{ not: ... }`（冻结纯数据）。`evaluateCondition(node, resolve)` 是纯函数：严格相等/严格成员判定，未解析的值只匹配显式 `equals: undefined`。`intentGateTimeoutMs` 用 `{ any: [classifier == 'llm', classifier == 'jev'] }` 表达——只有默认的 `regex` 分类器下不存在这一行。
- **生效值解析（草稿优先）**：`resolveEffectiveValue` 按「可解析草稿 → 已保存值 → 产品默认」求值——草稿为空（clear 语义）取产品默认（布尔走 `BOOLEAN_DEFAULTS` 派生子集，其余各 kind 走 `FIELD_DEFAULTS`，无条目时 `undefined` 即默认不满足条件）；草稿不可解析回退已保存值，避免无效输入期间显隐抖动。布尔开关的 `checked` 显示与条件求值共用这一个 helper，显示与条件不可能不一致。
- **产品默认值的唯一声明与三层镜像**：`src/settings/sections.js` 导出冻结的 `FIELD_DEFAULTS`，只为有具体默认值的键设条目；生产 `cordis.patch.yml` 和客户端 chunk 镜像同一组默认值。配置文件面键（包括四个遮蔽参数）即使不在页面显示，也使用相同默认值。`BOOLEAN_DEFAULTS` 从客户端镜像派生。`displayText` 在没有用户值时显示默认值，不产生覆盖或待保存项。测试逐项比对声明、模块常量、客户端镜像与生产配置。
- **层级组织与声明校验**：`parent` 必须引用同组字段；`buildLayout(GROUPS)` 产出每组有序树（根保持声明顺序，子节点 DFS 归位到父节点正下方并携带 `depth`）并给每组附上 `page`（缺省 `main`）与 `advanced` 标记，渲染与声明顺序无关。`validateLayout(GROUPS)` 在 chunk 加载时执行：未知父键、跨组父键、父子环、`when` 引用未知设置键、未知环境事实名、非法 `page` 值（只接受 `main`/`routing`/`taste`，报错点名该组）均以 `SettingsLayoutError`（指明问题键/组）fail-loud。父隐则子隐由树裁剪天然获得。
- **分组级折叠（`advanced`）**：带 `advanced: true` 的组渲染为「折叠标题 + 折叠体」——主代理自定义指令用独立的「编辑 / 收起」按钮，其他组的标题是一个透明按钮（`data-advanced-toggle`、`aria-expanded`、`aria-controls`，组标题沿用 `group<Id>` 词典键、副标题用 `<id>Hint`），折叠体（`data-advanced-body`，id 为 `weir-settings-group-<id>`）只在展开时挂载；每次进入页面都从折叠态开始（卡片本地 hook，静态组 id 保证 hook 顺序稳定）。渲染前先裁剪可见行：一行都不可见时整组（含折叠标题）不渲染。折叠只是视觉层：同一套表单模型的暂存、保存、重启标记不变，折叠状态下暂存的项仍出现在待保存计数里并能保存。
- **特殊编辑器归一**：链式编辑器 ×2、停用类别编辑器、Taste sidecar 链编辑器（`tasteChainEditor`）、robash 列表 ×5、模型选择器行、LSP 管理器、notify 权限入口统一为 `kind: 'custom'` 节点（携带渲染槽标识），按需带 `parent`/`when`。归属页面跟随所在组：任务类别链编辑器（`chainEditor`）、停用类别编辑器（`disabledCategoriesEditor`）与精选代理链编辑器（`agentChainEditor`）在模型路由页；`tasteChainEditor`（`TasteChainEditorField`）在偏好与品味页的 `tasteAdvanced`；robash 列表、模型选择器行、LSP 管理器与 notify 权限入口在主页面。LSP 管理器行已并入原 `lspServers` 原始 JSON 行：单一 custom 节点携带 `lspServers` 字段（robash 列表同款形态，表单层 text-backed），覆盖标记/恢复默认与坏 JSON 报错提示（`lspManagerInvalidJson`，danger token 文案）都收在管理器行的折叠控制区；坏 JSON 时面板仍以空自定义列表打开，增删服务器后保存即覆盖坏值——任何存储态都不会把字段卡死（robash 同款语义）。模型选择器行保持合并语义：节点挂在 `intentGateProvider` 上，两个 folded 字段不独立渲染、`when` 与承载行一致声明；错误边界降级为三个纯文本字段的契约不变；picker 已并入本包成为独立到达的 chunk（[client-module-chunking.md](client-module-chunking.md)），chunk 未到达或加载失败时设置页直接渲染同一组三个纯文本字段。
- **环境事实端点**：宿主新增 `POST /api/weir-settings/env`（`src/settings/env-admin.js`，注入 platform 便于测试），返回 `{ ok: true, value: { platform } }`；只读、无秘密、不轮询。接线在 `src/settings/index.js` 经 `ctx.inject(['connection'])`（与 `wireLspAdmin` 同款，S19 不新增 package subpath）；模块本体按 `src/lsp/admin.d.ts` 同款 `.d.ts` 影子声明留在 checkJs 检查图之外。客户端在页面到达时取一次，三态 pending/ready/failed：依赖 env 的条目 pending/failed 均不渲染（`conditionUsesEnv` 判定，`not` 也不例外），failed 控制台警告一次。
- **分区视觉（扁平，不再套卡片）**：每个分组是扁平分区——组标题（`--dsw-font-base-16-*`，600）+ 组内条目间的 `0.5px` 发丝线；行是两列栅格（弹性说明列 + 固定控件列，间距 24px），多选分段控件独占一行放在标签下方，单行文本/数字字段是 320px 紧凑块；主代理指令分组以标题作为输入标签，说明与全宽多行输入框纵向排列，可垂直调整高度。子项 `padding-left` 按 `depth` 递增 + 发丝线引导线，标签字号随层级略降。之所以不用卡片：设置本身已在宿主任弹窗表面上，再套卡片会在每组外多重一道轮廓（截图证据见 `.weir/uiux-visual-before/07-weir-settings.png`）。字号/行高走 `--dsw-font-*` 角色，颜色只用主题 token，深浅主题由宿主双值保证。三页共用这一套渲染：`WeirCard` 按 `props.page` 只取 `LAYOUT` 中该页的组，行、缩进、折叠与重启标记代码同一份。
- **重启标记同源**：行内常驻 `primitives.Tag`（字典键 `restartRequired`，en 英文/zh 中文）与保存后弹窗共用客户端 `RESTART_FIELDS` 常量；该常量由测试与宿主 `RESTART_KEYS` 逐项对拍，任一侧漂移即红。配置文件面键没有行，因此也没有标记。
- **保存流程**（`WeirCardController.inject()` + 本地表单壳 `WeirSettingsForm`）：表单壳替换宿主 `primitives.SettingsForm`（其页脚保存区位于长页底部、无法从外部重设样式），宿主契约原样保留——卸载即丢弃暂存草稿（ref 跟随最新 `onDiscard`，hooks 先于提前返回注册）、命名空间不可用时渲染提示行替代表单、只读部署在控件上方显示只读提示；保存入口收进表单末尾的吸底保存栏（`position: sticky` 于正常流末尾，仅 `dirty` 时渲染，分区卡片同款外观 + 柔和投影，`invalid || saving` 禁用保存）。控制器以 `page` 为构造参数（`main` / `routing` / `taste`），只持有本页字段——先读 `form.plan()` 记下触达字段；`await form.save()` 结算后 `settingsBus.notify()` 恰好一次；落地且触达 ∩ `RESTART_FIELDS` 非空时按注册表顺序写入 `restartReminder`；最后 `form.publish()` 重投影。投影为每个字段附带 `saved`（`form.sectionValue`），供不可解析草稿回退；另带 `pendingCount`（`form.plan().length`，纯读取）供保存栏显示待保存项数。三页共用这段流程：路由页与偏好与品味页的可见字段全为即时生效键，因此 `restartReminder` 恒不写入（测试钉住）。
- **三个分区（组合根）**：`lib/client.js` 注册 `weir-settings`（order `40`）、`weir-model-routing`（`41`）和 `weir-taste`（`42`）。三个分区共享 `WeirSection`／`WeirCard` 和 `configForms`，分别消费 `settings.weir.item`、`settings.weir-routing.item` 和 `settings.weir-taste.item`。

## 边界与失败语义

- **模型目录与选择器**：选择器按需通过 `ctx.remote.models.catalog()` 读取目录。读取失败时保留已选模型，可重试，不会把已有路由清空。若选择器组件未能加载或渲染，模型路由页允许在相应档位直接填写供应商、模型和可选的推理强度，其他行仍可操作。
- 环境事实未到达（pending）或端点失败（failed）：依赖 env 的条目保持不渲染，其余条目不受影响；失败控制台警告一次（chunk 生命周期内）。
- **宿主值字段 prop 契约（onEdit）**：文本/数字输入行（通用输入行 + 模型选择器手动回退三行）的编辑回调必须按宿主 `@deepseek-ai/dsh-client-ui-primitives` 的 `SettingsValueField` 当前契约传 `onEdit`——宿主输入框的 change 处理器以 `props.onEdit(event.target.value)` 上抛，从不读取 `onChange`（`Switch`/`SegmentedControl`/原生 `select` 各自的 `onChange` 是它们自己的契约，不受影响）。回调名漂移没有编译期信号：运行时每次按键抛 `TypeError: ...onEdit is not a function` 且输入被静默丢弃（本页曾因此全部输入框失效）。组件级契约测试钉住该 prop 面，漂移即红。
- 草稿不可解析：条件按已保存值求值（无抖动）；表单自身契约不变（保存按钮禁用、程序化保存被拒绝）。
- 已保存的 `lspServers` 是坏 JSON：管理器行显示错误提示，面板以空自定义列表打开；增删后保存覆盖坏值，字段永不被卡死。
- 非法的 `tasteGraceMinMs > tasteGraceMaxMs` 或坏 `tasteSidecarChain` JSON：宿主 Standard Schema 校验拒绝保存，保留原配置与草稿。
- 隐藏条目：保存值与暂存草稿均保留；隐藏本身不产生任何写入。折叠区同理：折叠不产生写入，也不清掉暂存草稿。
- 非法声明（指错父、跨组父、环、未知条件键/环境名、非法 `page` 值）：chunk 加载即抛 `SettingsLayoutError`，页面宁可不渲染也不渲染错误布局。
- 保存被宿主拒绝 / 保存进行中 / 空保存计划 / 仅即时键保存：均不出现弹窗、不清既有弹窗；`settingsBus.notify()` 仍在结算后触发一次。触达重启键的落地保存替换弹窗名单。
- 三页共用一份配置但表单互不影响：一页的草稿、保存失败与覆盖状态不写入另两页；三页各自的提醒状态独立（路由页与决策页恒无提醒）。
- 弹窗只是提醒：不提供重启入口，不阻止继续使用。

## 测试

- `client-model-picker.test.js`、`client-chain-editor.test.js` 和 `client.test.js`：验证目录接入、读取失败恢复、任务类别与精选代理编辑、单档降级、草稿及路由顺序。
- 单元测试 `plugins/weir-harness/test/client-settings-page.test.js`：覆盖主代理指令的双语标签与提示、焦点和宽度样式、原文暂存与保存重试、清除与恢复默认、条件 DSL、布局校验、三页字段划分（主页面 9 组、路由页 3 组、偏好与品味页 2 组）、分组级折叠（默认折叠、展开挂载、折叠状态下的暂存项仍可保存、折叠标题的无障碍属性）、开关显隐、层级缩进、特殊编辑器（含 `tasteChainEditor`）、重启标记、产品默认值与草稿优先级、`SettingsValueField.onEdit`、本地表单壳与吸底保存栏、失败/只读/卸载语义、保存流程与 locale 完整性。`FIELD_DEFAULTS` 与服务端逐值一致；`RESTART_FIELDS` ↔ `RESTART_KEYS`，组标题恰 14 条且 zh/en 键集恒等，无配置面孤儿文案。
- 单元测试 `plugins/weir-harness/test/client.test.js`：组合断言覆盖三个设置分区的顺序；各页使用独立表单控制器和嵌套 item 槽，不再注册 `plugins.item`。
- 单元测试 `plugins/weir-harness/test/settings-env-admin.test.js`：env 端点契约（注入 platform 的应答形状、无 connection 时警告且不注册、`wireEnvAdmin` 接线与幂等 dispose）。
- `settings-fields.test.js` 核对 `RESTART_KEYS`、`CONFIG_FACE_ONLY_KEYS`、页面字段及 `FIELD_DEFAULTS`，并逐值比对各模块、客户端与预设配置。`settings.test.js` 验证阈值与 `tasteGraceMinMs <= tasteGraceMaxMs` / `tasteSidecarChain` 交叉约束；`context-guard.test.js` 验证同进程修改和旧测量失效；客户端保存用例覆盖仅改即时键无提醒、混合保存仅列重启键。
