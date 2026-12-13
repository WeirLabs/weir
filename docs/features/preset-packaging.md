# 预设打包（preset-packaging）

> Weir 作为一个可选预设出现在 DeepSeek Harness 中：安装即见、与其他预设完全隔离、随源码更新。

## 概述

Weir 的全部能力以一个 bundle 包（`plugins/weir-harness/`，包名 `weir-harness`）交付。bundle 声明两个 agent 预设：`weir`（显示名 "Weir"）及其创造模式变体 `weir-creative`（显示名 "Weir 创造模式"），排在内置预设之后。用户安装后在 GUI 预设选择器中即可选用；不选用的会话不受任何影响。

## 用户可见行为

- 安装 bundle 后，Web GUI 预设选择器出现 "Weir"，可用它创建新会话。
- 选择器同时出现 "Weir 创造模式"（`weir-creative`）：完整 Weir 工作方式 + DSH 创造模式的调试/实验能力（见下节）。
- 使用其他预设（如 standard）的会话完全感知不到 Weir：没有它的工具，也没有它的提示词段落。
- Weir 会话自带技能目录（11 项），经 `skill` 工具加载。
- 从 npm 安装的用户在桌面插件面板点**更新**；新版生效后可新建会话。若宿主提示重启，用原 profile 正常退出再打开即可，已有会话记录和设置保留。开发用 link 副本重应用时，进行中的 agent 仍保留原组合。
- Weir 不会抢占默认预设，除非用户显式把它设为默认。
- 插件管理器中的 `weir-harness` bundle 卡片/详情/行显示 Weir 品牌图标：`package.json` 顶层 `icon` 字段指向包内 `icon.svg`（品牌资产 `docs/assets/brand/weir-icon.svg` 的副本，已加入 `files` 发布清单）。
- **BREAKING：单一任务派遣入口**：两个预设都只通过 `delegate` 派任务，不再提供 `subagent`、`subagent_fork`、`list_subagent_models`、`workflow`。保留 `send_message`、`interrupt_agent`、`list_agents` 与 `resume_agent`、`terminate_agent`、`supervised_status`。批量/分组委派不等价于 JavaScript workflow 的可编程流水线或结构化脚本能力，旧 workflow 脚本不自动迁移（见 [分类委派](category-delegation.md)）。

### Weir 创造模式（weir-creative）

以 `weir` 组合为基底，融合 DSH 内置创造模式（`cordis` 预设）的全部三个增量并追加使用指引，用于开发、调试和实验 DSH 本身：

1. **运行时检查工具**：`tool-cordis` 行提供只读的单一 `cordis_inspect` 工具——无 `query` 调用列出 Host/Client 的全部 Inspect Provider，带 `query: { platform, provider, method, input? }` 执行只读查询（服务方法、事件模式、Config schema、工具 schema、Slot 树等），写插件前先看真相。
2. **持久化插件管理**：`tool-plugin-manager` 行以与创造模式完全相同的启用表达式（`disabled: !!js "!ctx.get('profileContext')"`）启用，`plugin_manager` 工具可安装/启停 bundle 与插件。
3. **宿主开发文档技能**：预设内 `weir-skill-selection` 行声明 `customSkillDirs`，以 `!!js` 表达式（与创造模式同款解析式 + try/catch 兜底）在运行时解析 `@deepseek-ai/dsh-agent-preset` 包内 `skills/` 目录，把**当前安装的宿主版本随包分发**的开发文档技能（DSH 0.2.2-rc.1 起为 `dsh-doc`；此前的四项 Creator 技能已被宿主移除，不得再按名称引用）纳入目录（scope `custom`）；同行声明 `baselineScopes: ['weir-builtin', 'custom']`，无选择记录的新会话**首次即默认启用**该技能（`baselineScopes` 默认 `['weir-builtin']`，`weir` 预设不声明、行为不变）。解析失败时表达式回退为不存在路径，枚举为空根，profile 加载绝不受累。
4. **使用指引提示词段**：仅创造模式挂载 `weir-harness/creative-guide` 模块行（紧随 `weir-core`），注册 `orchestrator:creative-guide` 系统提示词段（order 610，紧随 doctrine 600）——教代理创造工具的正确用法：`cordis_inspect` 先无参列出 Provider、再带 `query` 按精确名称和 schema 只读查询，`plugin_manager` 的操作纪律（list 先行、set_bundle 禁用→启用重应用、版本豁免风险）、宿主随包分发的 `dsh-doc` 及其引用文件（插件开发、组合、包目录、工具设计、升级）的加载时机，以及组合纪律（ctx-only、object-rooted schema、isolate realm、`!!js` 求值域）。文本硬编码于 `src/creative-guide/guide.js`（英文模板层，随代码版本化，单测钉住内容标记），与 doctrine 同策略；`weir` 预设不挂载此段。

人格与 `weir` 相同（Orchestrator persona 原文）；技能正文与工具描述承载创造模式的操作细节，与 DSH 自身策略一致。

## 配置

bundle 无运行时配置项。预设组合由 `plugins/weir-harness/cordis.patch.yml` 声明（入库）。

### Weir 设置面板（一站式配置）

bundle 另在 profile 层插入 `weir-harness/settings` 行：以 schemastery 的 DSH fork（`src/vendor/` 内置，含 volatile 机制）声明整树**扁平** schema，全部字段标记 volatile（设置页前置条件，S16）——schema 与 section 重分组由 `src/settings/sections.js` 的**单一 FIELDS 表**生成（每个扁平键只声明一次），服务侧合并由纯函数 `computeSections(config, { readDefaults })` 承载（含 memoized `parseJsonField`），volatile ref 解引用收口在 `src/settings/volatile.js`（S16 义务的唯一现场）；**Weir 设置面**由本包 client 半包（`lib/`：入口 `lib/client.js` 为组合根 + 若干 `require.async` chunk 按特性拆分，手写 `__ModuleLoader__` 格式、零构建，布局见 [client-module-chunking.md](client-module-chunking.md)）注册为 Settings 应用的**两个顶层分区**——「Weir」主页面（`weir-settings`，order 40）与「Weir 模型路由」页（`weir-model-routing`，order 41），各带 item 槽 `settings.weir.item` / `settings.weir-routing.item`（均为 `settings.section` 槽，dsh-web-kimi/内置 General 同款落点；插件面板入口已于设置页 UX 迭代中移除，唯一入口为全局设置），两页各持一个表单模型、经共享 SettingsFormModel（仅支持扁平寻址，故 schema 拍平）读写同一个命名空间；`remote.session` 域须在 inject 同时声明且**调用时惰性访问**（S17，否则槽崩溃、设置页空白）；同行提供 host 层 `weirSettings` 服务，预设模块按 **模块默认值 ← 行 config ← 设置服务值** 读取生效配置（服务缺席=现状不变；设置作用于之后创建的 agent，进行中的会话保持原组合）。schema 不带默认值——产品默认的权威声明是 `sections.js` 的 `FIELD_DEFAULTS` 表（41 键，与模块代码默认 1:1，测试三层钉住：客户端镜像/模块常量/行 config），settings 行 `config:` 承载同样的值供已存 profile 解析，页面客户端镜像该表显示 effective 值（未设置的数字/文本输入框显示默认、未设置的枚举分段控件选中默认项），用户编辑成为覆盖层。两页共按 11 个卡片分组呈现（主页面 8 组 + 模型路由页 3 组；分区视觉与子项缩进详见 [settings-page.md](settings-page.md)）：布尔→开关、分类器枚举→分段选择、provider/model→**包内模型 picker chunk** `lib/client.model-picker.js`（组合根独立 fan-out 的专用 chunk，单行 trigger 显示"模型 · 推理等级"，展开两级菜单：模型列表按 provider 分组 + 推理等级列表；`remote.session.modelCatalog()` 数据源，选模型自动带默认推理等级；`intentGateReasoningEffort` 单独存储）；设置页经 **错误边界**消费该 chunk，chunk 未到达或加载失败时直接渲染同一组三个普通文本字段（S17），绝不空白整页；菜单**视口感知对齐**（触发器靠右向左生长、靠左向右生长，面板内 rung 选择器不再越界）；覆盖徽标与恢复默认位于控件下方（避免横向布局跳动）。**类别模型链不再让用户手写 JSON**：字段旁"编辑"按钮展开可视化面板——9 个类别车道逐条展示，每档位复用同一个 picker chunk 选择模型/推理等级，增删档位与"恢复继承"一键完成，保存时程序化合成 JSON（`chainsToJson`/`jsonToChains` 纯函数，有单测）。其余→文本/数字输入。

页面覆盖：「Weir」主页面 = 意图分类器（classifier/sidecar 路由/超时/jev 连接）、todo 自动续推（开关 + 两个上限）、上下文压力（开关/软硬阈值）、文件编辑（hideStockEdit 开关 + Edit Lock 开关与两个子开关）、Worktree 车道、只读命令行（总开关 + bash 白名单三表 + pwsh 白名单两表明细编辑）、LSP（总开关 + 管理器行）、系统通知；「Weir 模型路由」页 = 任务类别（9 类别模型链可视化编辑 + 逐类别停用勾选）、精选代理（三条模型链覆盖）、监督与重试（三个参数）。13 个**配置文件面键**（robash 默认值接管与重读、todo 退避两项、Edit Lock 保留策略五项、LSP 三个计时器、黑板写入权 TTL）不在任何页面上，只能改配置文件（生效时机不变）。**白名单也不再让用户手写 JSON**：`robashAllow` / `robashGitAllow` / `robashDeny` / `robashPwshAllow` / `robashPwshDeny` 五个字段各有「编辑」按钮展开 `RobashListEditorField` 面板——逐行增删改命令名，保存时程序化合成 JSON（`stringListToJson`/`jsonToStringList` 纯函数，有单测）；折叠行显示条目计数；空白值（各层均未设置，如旧 profile 行 config 先于新键存在）以空列表打开编辑器且不报错，已保存值非法（非 JSON 字符串数组）时显示报错态但仍以空列表打开——保存即覆盖，任何存储态都不会把字段卡死（robashEditorOpenState 纯函数，有单测）。五键语义（安全敏感）：键缺席 → 回退下层（行 config → 模块默认表）；键在场（含空数组）→ 权威生效——**显式清空 = 全不放行（fail-closed 更严），绝不回退默认**；坏 JSON 在服务层激活即败（五表与 lspServers 共用 `computeSections` 的统一 JSON 字段解析器 `parseJsonField`）。pwsh 两表兑现 `robash<Shell>*` 命名约定，git 子命令门控两侧共享 `robashGitAllow`。

## 设计细节

- bundle 是公共 npm 包，清单经 `dsh.bundle.patch` 指向 Cordis patch 文件；宿主版本闸门由 `engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh"]` 双声明为 `>=0.3.0-rc.1 <0.4.0-0`（`<0.4.0-0` 排除 `0.4.0` 预发布）；**不声明任何 `@deepseek-ai/*` 运行时依赖**——这些在运行时由安装环境解析（link 安装下静态 import 不可解析，插件代码一律走 `ctx`）。Host 层远程接收器（`weir-modes-remote`、`weir-capability-remote`、`weir-blackboard-remote`、`weir-taste-remote`）统一通过 `ctx.reflect.provide` 发布服务。
- 预设组合包含：标准工具面（`tool-fs` 显式设置 `applyPatch: false`、搜索、bash 或 pwsh、jobs、todo、web、`@deepseek-ai/dsh-tool-document` 文档工具、ask-user、present、skills）、计划模式组、压缩组、Weir 自有委派模块与 DSH 子代理控制行。两个 `delegation` 组均不再挂载 `tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`，也不再 isolate `workflowEngine`；保留 `tool-subagent-control`，由该主入口统一注册 `list_agents`，不再挂载已删除的 `tool-subagent-list-agents` 子路径行；`tool-ralph` 继续禁用。宿主 `subagents` 服务及 spawn/fork providers 不变。预设刻意排除 DSH 的 goal 行（`command-goal`/`tool-goal`）：goal 驱动的续推与 Weir 事件驱动的多 Agent 编排相冲突。
- 技能经预设内**选择 provider**（`weir-skill-selection` 行，`src/capabilities/skill-selection-plugin.js`）挂载：bundle 自带目录由 provider 枚举并标注为 Weir 内置（原 `skill-filesystem` 行及其 `customSkillDirs` 已移除；宿主层 `skill-filesystem`/`tool-skill` 由 patch 行显式 `disabled: true`），预设保留 stock `tool-skill` 作为 catalog 与 loader。自带目录：`deep-work`、`research`、`mcp-server-setup`、`review-work`、`debugging`、`git-master`、`refactor`、`programming`（含分语言 references/）、`remove-ai-slops`、`work-with-pr`、`remove-deadcode`。结构纪律：frontmatter `name`==目录名、`description` 一行、正文英文（`test/skills.test.js` 机器强制）。详见 [会话能力管理器](session-capability-manager.md)「库存、身份与选择 provider」。
- 服务隔离纪律：被 `isolate` 的服务（如压缩组），其消费者插件行必须与提供者同组，否则预设加载永久等待（历史事故，已修复并镜像进集成测试）。
- **预设库与用户预设的组合关系**：cordis patch 声明的是 Weir 预设自身的静态组合（本节）；**用户预设**（团队能力集合）由会话能力管理器的预设库承载——`global`／`workspace` 两个 namespace 存在 Weir 自管存储里（稳定 ID 与显示名分离、同域重名显式决策、CAS 冲突显式化），可移植导出文档只含无凭据引用（详见 [会话能力管理器](session-capability-manager.md)「预设与默认值」）。用户预设的加载绝不改变宿主组合，只作用于会话选择。
- 对开发用 link 副本，重复安装同一路径会被拒绝；改动经「禁用 → 启用」循环重应用。这不是 registry 用户的升级步骤。
- **双预设同步纪律**：`weir-creative` 的 `config.plugins` 是 `weir` 组合的全量副本加上述创造增量。**修改 `weir` 预设组合时必须同步修改 `weir-creative`**；`test/preset-creative.test.js` 钉住全部插件行序列（含嵌套组；除 tool-cordis / creative-guide 插入外逐一相同）与各组 isolate 表的一致性。
- **插件显示图标**：宿主（`dsh-app-boot`）读取导出 `package.json` 的 `icon` 字段——必须是相对路径、解析后留在包目录内、扩展名为 SVG/PNG/JPEG/WebP、≤256 KiB；插件管理器以 `<img src>` 渲染。`icon.svg` 是品牌资产的**副本**而非符号链接（npm pack/link 安装下符号链接解析不可靠），`scripts/release.mjs` 打版编排不受影响。

## 边界与失败语义

- 预设行激活失败（如服务依赖未满足）会在激活审计中具名报告，不会静默半残。
- bundle 未安装/未启用时，任何会话都不会出现 Weir 痕迹。
- **保证**：预设隔离——Weir 的工具与提示词段落在非 Weir 会话中永不出现（有回归测试证据）。
- 目录精简适用于 Web 宿主组合中新建的 Weir / Weir 创造模式会话；bundle 重应用不回溯改写既有会话保留的预设版本。验收必须新建会话，不能把旧会话目录当新版证据。

## 测试

- 单元测试：`test/preset-creative.test.js`（双预设行序列与 isolate 表同步、创造增量，以及直派/脚本行缺席、`delegate`/控制行在场、ralph 仍禁用）；`test/core.test.js`（不推荐退役工具）；`test/skill-baseline-scopes.test.js` 与 `test/skill-composition.test.js` 保持能力组合防线。
- 真预设集成：`preset-delegation-surface` 使用独立临时 profile，直接加载生产 bundle 的两份完整声明（不复制委派行），禁用 dsh-base 的原生直派/脚本及控制工具行以对齐 Web 委派面，再检查真实模型请求目录的正负名单。每个预设都执行一次性 `delegate` 和 continuable `delegate` → `send_message`，验证子代保留原上下文、父会话收到两轮结果；创造模式补齐宿主 `cordis-host-runner`（DSH 0.3 已删除独立的 `@deepseek-ai/dsh-tool-cordis/host` 子路径行），生产预设不打补丁。
- 装置单测重放两份真实请求 trace，并逐一删除必需工具、注入退役工具/宿主控制工具、删去第二轮子代结果，证明运行时断言能对这些回归报红。
- 常规 headless 组合与既有原生 spawn/fork、MCP、继承场景保持不变，不用它们的宿主工具目录替代真预设验收。正式 GUI 重应用后还需新建两种会话核对活目录，并确认 standard 不变。
