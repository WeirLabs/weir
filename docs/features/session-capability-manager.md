# 会话能力管理器（Skill/MCP）

> 会话级的 Skill/MCP 选择与持久化：你能清楚地区分「已安装」「本会话启用」「以后新会话默认启用」，未选中的能力对模型与你都不可用。

## 概述

本特性把 Weir 会话的 Skill 与 MCP 配置收敛为一份**显式的已选集合**：编辑先进入草稿，确认（Apply）后才生效并持久化；持久化由 Weir 自管的带锁侧文件承担，不依赖宿主 storage 的跨进程保证。Skill 侧保持官方形状（宿主注册表 + stock `tool-skill`）；MCP 侧按 DSH 官方连接器插件启用状态实行单源双模——未启用时由 Weir 独占挂载（managed/unmanaged 区分），启用后由官方 `mcpManager` / Connectors 独占连接、Weir 专注会话级门控与启用/禁用。

当前实施进度：**全部任务组已交付**。存储层、选择 provider、Apply 事务、生命周期、MCP 会话级关闭、预设库与工作区默认值、管理界面（右侧栏 Capabilities 面板 + Badge 入口）与打包导出/两阶段导入均已落地（最后两者经 OpenSpec 变更 `capability-manager-ux`）；自定义 Skill 扫描路径（OpenSpec 变更 `add-custom-skill-scan-paths`）随后落地，Skill 发现根可由用户在 Skills 视图按 Profile 增删；该入口再经 OpenSpec 变更 `compact-skill-path-management` 从常驻卡片收敛为工具栏 folder 图标 + 按需浮层（纯客户端呈现变更，注册表、选择与 Apply 语义不变；该变更的真实 GUI 验收已完成，右侧栏面板与 composer 弹层两种外壳都经过实况验收，证据见下文「真实 GUI 证据」两条）；焦点呈现再经 OpenSpec 变更 `capability-toolbar-click-focus` 改为按输入方式区分（鼠标/触控点击不留外框、键盘导航保留可见焦点，纯客户端呈现变更；该变更的真实 GUI 验收已完成，鼠标点击与 Tab／Shift+Tab 导航均已验证，证据见下文「输入方式焦点」）。

## 用户可见行为

- **可见性变化（自选择 provider 落地起）**：Weir 会话只看到**已选** Skill；未选中的第三方 Skill 不再自动出现在模型目录、`skill` 加载与 slash 列表中。选择记录尚不存在的会话看到空目录与可见的状态提示（fail closed，绝不回退为全量发现）；工作区默认值、管理器界面与 Apply 流程交付后，选择集合由用户显式编辑产生。
- **管理器入口与页签图标**：Capabilities 面板经右侧栏页签 `weir-capabilities` 打开（点击输入框 Badge 直达，或从向导页胶囊进入）；页签在向导胶囊与标签 chip 两层都显示专属滑块图标（16×16 stroke glyph，`currentColor`），chip 为「图标 + 标题」。
- **自定义 Skill 扫描目录**：Skills 视图工具栏的 folder 按钮按需打开路径管理浮层，在其中增删**本 Profile 共享**的扫描目录（绝对路径或 `~/…`）；Skill 列表本身不再被路径管理卡片占据。按钮上的小计数只在注册表读成功时显示已登记条数——读取中或不可读都不显示伪造的 0，且按钮仍可打开以呈现加载/错误状态并重试。新目录里的 Skill 只作为**未选中**候选进入列表，勾选并 Apply 之前模型与你都无法调用。浮层只呈现注册表登记的路径——Weir 内置、Creative 的 cordis 开发技能、project/user 标准根与 host bundled 根不在其中，也不能从此界面移除。路径增删本身不产生 Apply 差异，也不改写选择草稿、已应用集合、工作区默认值与预设。
- **选择与调用**：侧栏和输入框弹层共用同一套草稿与 Apply 操作。勾选并应用决定会话中可用的技能；从宿主斜杠菜单调用技能只针对当次请求。
- **不可用的技能**：侧栏和输入框弹层的 Skills 页都按实际来源列出，可按目录名或文件名搜索。行内会说明文件缺失或无法读取、文件头格式无效或不支持，或技能暂不可用。该行不能勾选，也不会替代同名技能或解析旧名称。会话选择失败会单独提示。修复文件并刷新清单后，行内恢复显示声明的名称和描述；刷新不会改写选择或默认值。
- **焦点呈现按输入方式区分**：用鼠标或触控点击 Skills／MCP／Presets 页签、folder 按钮以及面板内其它控件时，点击结束后不留下焦点外框，选中与 hover 样式照常；若该控件此前已显示键盘焦点外框，pointer-down 会先把它清除。键盘导航（Tab／Shift+Tab 到达、Space/Enter 激活）保留既有的可见焦点环，当前控件仍可辨认。该行为纯属呈现：页签切换、搜索、路径浮层、勾选、草稿状态、底栏 +n/−m 与 Apply 语义以及任何服务端行为都不变。

## 配置

组合期配置在生产 patch 的 `weir-harness/skill-selection` 行；修改后须重应用 bundle，不提供在线编辑。

| 键 | 作用 | 当前组合取值 |
|---|---|---|
| `readPresetId` | 该挂载归属的预设 id | `weir` / `weir-creative` |
| `customSkillDirs` | 组合附带的 custom 扫描根（scope `custom`、rank 300） | 仅 `weir-creative`：`@deepseek-ai/dsh-agent-preset` 的 cordis 开发技能目录 |
| `supplementalSkillDirs` | 把 Apply 缺失名称分类为「已知但不适用于本预设」；同时作为宿主退役技能（宿主升级已移除）的判定根；不参与枚举 | 两预设行注入同一根 |
| `baselineScopes` | 新根会话初始基线可纳入的 scope | `weir`：默认仅 `weir-builtin`；`weir-creative`：`weir-builtin` + 预设提供的 `custom`。仅由用户注册的扫描根只供发现，不自动启用，也不会因同名阻断预设技能。 |
| `weirBuiltinDir` / `bundledSkillDir` | Weir 内置技能根 / 宿主 bundled 根 | bundle 自身 `skills/`；`DSH_BUNDLED_SKILL_DIR` |
| `machineId` | identity 的安装级 opaque 命名空间 | 缺省由 `profileContext` 的 home + name 派生 |
| `dshHome` / `agentsHome` | 标准 user 根的家目录 | `profileContext.home` / `DSH_AGENTS_HOME` |

**Profile 级用户扫描路径注册表**：Skills 视图添加的目录写入 `join(profileContext.home, 'weir', 'profiles', <name>, 'capabilities', 'skills', 'scan-paths.json')`，payload 严格为 `{paths: string[]}`。它与选择记录是不同的存储单元，自带 revision 与 CAS（缺席读作 `{status:'ok', revision:0, paths:[]}`）；登记值是 realpath 之后的**规范化绝对路径**，输入可用 `~`／`~/…` 展开，且必须是存在、可读的绝对目录。语义、失败码与失效范围见下文「自定义 Skill 扫描路径」。

## 设计细节

### 持久化与锁

已接受的会话选择、内容代次指针等状态保存在 Weir 自有目录：
`join(profileContext.home, 'weir', 'profiles', profileContext.name, 'capabilities')`，
经受支持的路径解析得到（`ctx.get('profileContext')`，不静态 import `@deepseek-ai/*`）。
`profileContext` 不可得时所有存储单元标为 unsupported 并显式报错，**不回退**到 cwd 或用户工作区；
正式与测试 profile 因此天然隔离（各自 DSH home 下各自 profile 名）。

- **不依赖宿主 storage 的持久性保证，只依赖文件系统 rename／fsync 语义。** 每个存储单元（会话选择、content pins、工作区默认值、预设库、分发记录、MCP 注册表、Skill 扫描路径注册表 `skills/scan-paths.json`）是独立文件与独立 revision，互不覆盖；记录与锁都带 `schemaVersion`，未知版本 fail closed（拒绝读写、不迁移、不改写、不删除）。
- **原子提交**：选择与其回执在**同一文件的同一次原子提交**中落盘——写临时文件、fsync、rename、目录 fsync；在持锁区间内做 expected-revision CAS。同 requestId 同 payload 重放返回原回执（duplicate），同 ID 异 payload 拒绝（request-conflict）。进程内 mutex 只作本进程串行化，不当跨进程保障。
- **锁协议**：每单元一把独占锁（owner token、进程标识、启动标识、租约时间），获取走「写私有候选 `<file>.<token>.cand` → fsync → `link(cand, file)`（`EEXIST` 即竞争失败）→ 删候选」。刻意**不用**「`wx` 先建后写」：第一轮 G0 spike 实测该写法在崩溃点留下 0 字节锁文件，单元从此永久卡住——这是本设计绕开宿主方案、自管锁文件的直接动因（见证据目录 C-1.10）。`link` 遇 `ENOENT`（候选被持锁者的孤立清理删掉）视为本轮失败并重试。
- **陈旧锁回收**：必须先同时满足「租约过期」且「owner 已不存活」（pid + 启动标识双重核对），不得仅凭超时抢占；过期租约 + 存活 owner 不回收。回收经 `<unit>.lock.recover`（同样以 `link` 发布）串行化，持有后重读锁文件、核对 owner token 仍等于所观察的已死 owner 才 rename，否则中止。持锁期间崩溃留下的本单元孤立 `.tmp`／`.cand` 在下一次持锁时清理；已死回收者遗留的 `.recover` 不自动清除，提供手动恢复入口（`inspect`/`clear`）。
- **内容代次发布**：`distribution/<scope>/active.json` 指针在同一文件系统内以 rename 切换，指针 + provenance + 操作回执在同一次原子发布中提交；任何中断点之后读者只见完整旧代次或完整新代次。
- **平台矩阵**：只在 rename/fsync/link 语义经实测的平台行启用写入（`darwin` 行：1.10 矩阵；`win32` 行：windows-platform-adaptation——NTFS 上硬链接 EEXIST、rename 原子替换、文件 fsync、`kill(pid,0)` 与 `powershell.exe` 启动时间探测经本机实测，跨进程 SIGKILL 竞赛套件全绿；目录 fsync 在 win32 不可用（EPERM），该行跳过目录 fsync）；其余平台写操作标为 unsupported 并显式报错，**绝不**「先删后拷」。

### 自定义 Skill 扫描路径

Skill 发现根 = 组合/标准根 + 用户注册表根。用户根来自 Profile 级注册表 `skills/scan-paths.json`，其读写由 [skill-scan-path-registry.js](<../../plugins/weir-harness/src/capabilities/skill-scan-path-registry.js>) 承担，根合并与去重由 [skill-inventory.js](<../../plugins/weir-harness/src/capabilities/skill-inventory.js>) 的 `resolveSkillRoots` 完成。

- **规范化与校验**：添加前先 trim，`~`／`~/…` 展开为 home（home 不可得报 `home-unavailable`），展开后必须是绝对路径（`path-not-absolute`——相对路径、`~someone/…`、`$HOME/…` 都拒绝），`realpath` 必须成功（`path-missing`／`path-unreadable`／`path-canonicalization-failed`），必须 `stat` 为目录（`path-not-directory`），并且 `access(R_OK)` 可读（`path-unreadable`）。成功时**存储 realpath 后的规范化路径**，显示与读回都用它；去重与匹配另用平台折叠键（win32 折叠大小写与分隔符，不改写已存储的显示路径）。任何校验失败都是 `validation-failed` 加具体 code，**磁盘零写入**。
- **重复与移除**：同一规范化键已登记时添加返回 `duplicate`（零写入，回带当前 `revision` 与 `paths`）。移除优先匹配确认版本中的登记路径：即使目录消失、变成文件或被换成指向另一登记的链接，也只移除确认的那一项，不动磁盘内容。未直接登记的有效别名仍可按规范键移除目标；没有匹配项返回 `not-found`。移除不接受含 `..` 路径段的输入，以免跨链接时误判目标，请使用列表中的规范路径。
- **合并与去重**：注册表根在组合根与标准根之后追加为 scope `custom`、rank 300，既有根的 source/scope/rank 不变；最终根列表按规范化路径键去重，先出现者获胜（组合与标准根语义优先）。Creative 的 `customSkillDirs`、project/user 标准根、Weir 内置根与 host bundled 根不是注册表条目，不能从此界面移除；规范化键无法证明的根保持独立，落到发现层既有的部分失败路径。
- **读失败即显式失败**：损坏、未知 schema、撕裂、非法 payload、平台不支持都读成 `{status:'unavailable', error:{code}}`（`corrupt`／`unknown-schema`／`torn`／`invalid-payload`／`read-failed` 等），绝不解释为空列表、绝不修复或删除记录；`requireSkillScanPaths` 让根解析抛出，于是清单读取显式失败，而不是假装库存完整。
- **写失败与归属**：路径登记使用独立单元锁和修订 CAS。校验失败、重复、未找到、修订冲突及暂存失败等交付前错误保持 `saved:false`，不失效、不刷新清单。交付替换后无法确认结果时返回 `indeterminate`（`saved:false`、未知 `revision`/`paths`），既不声称保存也不声称回滚。提交后归属复核失败仍保留已知的修订和路径。
- **失效范围限接受进程**：已落地或 durability 不明的写入在响应之前，对**接受该请求的 Host 进程**内每个同 Profile 挂载逐个调用 `provider.sourceChanged()`——同一 Profile 的 `weir` 与 `weir-creative` 都失效，其他 Profile 不动。已落地写入遇到挂载失效失败或提交后归属检查失败时，状态降级为 `invalidation-failed`／`owner-changed`，并保留 `saved:true` 与真实 `revision`／`paths`；`indeterminate` 遇到这些后验失败时仍保持 `indeterminate`、`saved:false` 与未知 `revision`／`paths`，以 `error.code` 报告后验原因，绝不改判为确定失败或声称回滚。客户端对所有 `indeterminate` 结果重读注册表 + 清单 + 回执。**不承诺 watcher**：其他 Host 进程按下一次 fresh 读收敛——每次枚举都会重读注册表文件，既有的 Apply `control.invalidate()` 与 `agent-preset/selected` 收敛帧也会强制重枚举；即时跨进程可见性不在承诺内。
- **与选择、默认值、预设分离**：路径单元有自己的 revision，选择 CAS 仍只用 accepted 回执 revision；路径 revision 不参与 `draftAfterRefresh`、不进入 Apply 的 `expectedRevision`，因此路径操作本身**不产生 Apply 差异**（底栏 +n/−m 不变），新发现的 Skill 保持未选中，已应用记录、工作区默认值与预设都不被改写，dirty 草稿连同其身份条目原样保留。
- **移除之后**：被移除根的候选不再出现在清单里；仍在已应用集合中的 identity 走既有缺失语义——`skill` 加载返回不可用、回执带 `selection-unavailable` 警告且 revision 不前进、以该 identity 提交 Apply 报 `selected-identity-missing`，已接受记录逐字保留。恢复方式与其它缺失项相同：重新登记目录后刷新，或显式改选。

### 库存、身份与选择 provider

Skill 侧保持**官方形状**：`skills` 注册表留在宿主层，Weir 在预设挂载内经 `ctx.skills.registerProvider` 登记**选择 provider** 为预设层唯一 provider，预设继续挂载 stock `tool-skill` 作为 catalog 与 loader。所有 stock 消费者（模型目录、`skill` 加载、`/name` 手势、`skills/list`）与 Weir 消费者因此自动经过同一份选择视图，无需逐个改造。

- **身份模型**（[skill-identity.js](<../../plugins/weir-harness/src/capabilities/skill-identity.js>)）：scope（project／user／custom／Weir 内置）× 根路径 × 名称 × provenance。无 provenance 的本地项用本机 opaque identity 并标记**不可自动移植**；content digest 标识版本、不构成名称授权；发现顺序（rank）不构成授权。
- **自有原始枚举**（[skill-inventory.js](<../../plugins/weir-harness/src/capabilities/skill-inventory.js>)）：provider 显式重复实现宿主目录解析（已接受的代价），project／user／custom／bundled 各根独立枚举，rank 与 source 标签与宿主 `dsh-skill-filesystem` 语义一致；被遮蔽的同名候选**并列保留**（不丢弃），frontmatter 不可解析的条目保留为 unparsed，根不可读时保留 last-good 并以 `complete: false` 标注为部分结果，绝不伪造完整。frontmatter 解析器是手写严格子集 YAML（[frontmatter.js](<../../plugins/weir-harness/src/capabilities/frontmatter.js>)，零新增依赖），超子集语法一律报解析错误而不是猜。
- **嵌套元数据**：目录型 `SKILL.md` 和扁平 `.md` 在发现与按摘要复读时使用同一解析器。只有顶层 `metadata` 下允许缩进映射（如 `metadata.credits.author`），从 `metadata` 的直接子键算起最多 16 层。空值键后才能增加缩进，退格要对齐已有层级，同层重复键、非法调用开关、序列、块标量、标签和锚点均拒绝。嵌套字段作为数据保留，不覆盖顶层名称、描述或调用限制，也不证明来源或授予调用权限。
- **不可用条目**：`/capabilities list` 与面板静默读取共用清单。`unparsed` 行只返回目录名或扁平文件名 `entryName`、扫描根的 `scope`、失败分类 `reason`、`status: 'unparsed'`、`identity: null` 和 `selected: false`。文件缺失、断链或不可读为 `unreadable`，头部格式或字段无效为 `invalid-frontmatter`，其余失败为 `unavailable`。不从文件名推断调用名，不传原始异常、路径或正文。若会话选择本身失败，清单另带 `selectionError`，只返回固定错误说明、分类和恢复提示，不转发可能含路径的异常原文。所有选择标记为假，仍可从已解析项重新选择并 Apply。
- **按身份精确加载**：只在 Weir 自有清单内按候选身份加载，同名未选项不替代、不按显示名猜测；**软化范围**：宿主 `ctx.skills.get` 仍只按名称解析，精确性只在 Weir 清单内成立。多个选中身份同名时呈现冲突、须用户显式解冲突，Apply 不任意取胜者。
- **挂载不抛出**：挂载路径只做同步、不会失败的登记（挂载抛错会让整个预设 broken、所有会话无法创建）；读取／解析失败 fail closed 为「空选择 + 可见错误状态」（`skillSelectionFor(ctx)` 可读出状态供管理器与 Badge 显示原因）。Apply 被接受后调用 `control.invalidate()`（带重入闸门：N 次连续失效与同步 raw→selected 回波只进入一次重枚举，在途枚举不得重发已被撤销的选择）。
- **组合要求与宿主内置 Office 门控（DSH 0.3）**：宿主层 `skill-filesystem` 与 `tool-skill` 由 Weir patch 行显式 `disabled: true`，避免工作区技能进入全局层或预设模型目录被删除。预设不另挂 `skill-filesystem`。旧 `office-docx`／`office-pptx`／`office-xlsx` 已退役，不自动替换为 `office`。未选时以不可调用的同名条目遮蔽宿主技能。
- **先选中，再加载**：[Office 适配器](../../plugins/weir-harness/src/capabilities/skill-office-adapter.js) 只认当前宿主全局 `dsh-office` 的原始完整清单。以 `profileContext.installAnchor` 核实安装包与配套 `dsh-skill-office` 资产，核对资源根、名称和实际返回的正文，保留原加载器追加的 Python 环境说明。信任宿主安装锚点及进程内注册机制；不认证插件二进制签名，不防已控制宿主进程的代码。
- 正文读取前后都要核对当前 Agent、Session 和选择快照。原加载器返回后，在同一加载预算内复查同一登记的清单和安装资产；清单变得不完整、候选不一致或同编号 Agent 已被替换时，不返回旧正文。选择提供者的挂载信号撤销后，已加载和待交付的凭据同时失效，不等处置回调。
- [选择插件](../../plugins/weir-harness/src/capabilities/skill-selection-plugin.js) 同时限制 `document_render`、`document_convert`、`document_recalculate` 的目录与调用。只在同一 Agent、挂载、选择快照和来源持续有效，且核实本次读取与成功 `skill` 回执或原生 `/office` 消息相符后开放。首次斜杠所在请求可能已生成目录，以下一请求为准。管理预读、历史声明、同名技能、失败或取消不授权。清单与回执正常回查不撤权；撤销后重选、重挂、重开或观察到来源失效均须重新加载。守卫只读内存，不轮询磁盘，不改存档。
- **内置 Skill 迁移**：bundle 的 `skills` 目录由 provider 枚举并标注为 **Weir 内置**（不沿用宿主 `source:"bundled"` 与 bundled 根 rank 600）；首次运行迁移检查核对当前契约中的 11 个内置 Skill 均被发现，名称／来源标签／rank 与原 `customSkillDirs`（custom／rank 300）语义等价，不等价时 fail closed 并显示原因。`mcp-server-setup` 按同一目录、frontmatter 与英文模板契约纳入；目录变化必须显式评审，不再声称目录字节冻结。

### Apply 事务

管理器草稿按 **Skill identity** 寻址而非显示名称：同名候选的勾选独立，净增减按 identity key 比较（[client.capability-model.js](<../../plugins/weir-harness/lib/client.capability-model.js#L14>)）。`list` 每行末尾携带 `identity`（不可解析项为 `null`）；`receipt.effective.skillIdentities` 紧随 `skills`，按已选候选顺序携带 identity；`skills` 名称数组仍供 Badge 计数与旧客户端使用（[read-payloads.js](<../../plugins/weir-harness/src/capabilities/read-payloads.js#L24>)）。草稿优先读 `skillIdentities`，旧回执回退名称；预设载入保留 identity 对象，名称仅在当前 listing 中唯一 parsed 匹配时解析，未解析名称留待 Apply 报告。

`/capabilities apply` 的 `skills` 接受混合条目：identity 对象按完整 key 精确匹配当前库存并采用库存 identity；名称字符串仅在 parsed 候选唯一匹配时绑定。未解析条目**保留原始形态**（identity 对象 vs legacy 名称串）进入分区——名称串无法按工作区分类，identity 携带分类所需的 scope/root。分区（[skill-applicability.js](<../../plugins/weir-harness/src/capabilities/skill-applicability.js>)）：① profile 补充目录里已知、但当前预设不适用的名称 → `skipped`（`not applicable in this agent preset`）；② **宿主 bundle 技能根（`bundledSkillDir`／`supplementalSkillDirs`）下、当前完整库存已不再提供的 identity** → `skipped`（`no longer provided by this host version`）：宿主升级移除的技能目录不会再有 `SKILL.md`，因此按 root 的 canonical 精确匹配判定，而不是按名称；同样只有 inventory `complete === true` 才授权该分类，记录逐字不改写；③ **属于另一个工作区的 project identity** → `skipped`（`not applicable in this workspace`）：当前工作区的 project Skill 根由本次 inventory 的 root 观测派生（`projectRoot` + `.dsh/skills`／`.agents/skills` 两个后缀，以及被观测根自身），按平台规则规范化后做**精确**比较（不是字符串前缀）；只有 inventory **完整**（`complete === true`）且当前 project 根集合非空才授权该分类——inventory 不完整、根集合无法解析或 legacy 名称串一律不 skip；④ 其余（当前工作区里确实缺失的 identity、无法证明的引用）进入 `missing`，维持整批硬失败并保留草稿。因此外地引用不会形成不可操作的同名阻断，也不会被本地同名项替换——原预设记录逐字不改写，回到它所属工作区仍可解析。未知或歧义名称**绝不按枚举顺序静默选胜者**（[skill-selection-plugin.js](<../../plugins/weir-harness/src/capabilities/skill-selection-plugin.js#L549>)）。

**同名 Skill 的管理器反馈**：完整库存中若两个不同 identity 共享调用名称（例如 `user/research` 与 `weir-builtin/research`），两行仍独立可勾选；草稿允许暂存双选，但行内标记与底栏即时点明名称和两个来源，Apply 可见但禁用，取消任一项后恢复（其余草稿与 Discard 保留）。**参与冲突的身份只限当前 listing 中确实解析到 parsed 候选的那些**：一个可用身份 + 一个当前不可解析的引用（例如全局预设里另一工作区的 project identity）不构成同名阻断，Apply 保持可用；该引用仍原样留在草稿里，由服务端分类为 skipped 或真未知，客户端既不擅删也不按名称替换。判断使用完整 listing 与草稿，搜索隐藏一行也不解除阻塞；两个真正可解析的同名身份仍双重拒绝（客户端预检 + engine/same-name-policy）。同行来源相同的不同根用界面内候选序号区分；可访问复选框名称包含技能名与来源，不向提示输出 opaqueId、绝对根路径或凭据。Badge 和面板头的已应用计数只看旧服务端回执，不将冲突草稿视为生效。当前宿主按 Skill 名称寻址（包括模型 `skill({name})` 和 slash），无法同时启用两个同名内容；若需要并用，必须将一份合法改为不同名称，而不是按目录排序选择胜者。

**旧预设纯名称**：载入时仅在完整 listing 恰有一个 parsed 候选时绑定 identity。多个候选时保留旧字符串为“尚未选定来源”，与双 identity 冲突分开提示，Skills 视图提供每个候选的“替换为指定来源”和“移除旧名称”按钮；单独勾选候选不会消费旧字符串。移除/替换仅改变该字符串对应的草稿条目，不更改其余 Skill、MCP、unresolved refs、已应用集合与 CAS revision；歧义未解时 Apply 禁用。当前清单没有匹配则说明“没有匹配”并提供移除；清单读取失败说明“暂不可读”，保留草稿且不猜来源。服务端对过期客户端仍会在写入前拒绝双选；结构化 `same-name-conflict` 和 `missing` 回执在底栏点名并指导取消/刷新/选择/移除，非 JSON 或未知错误仍诚实报告失败、保留草稿，不把已知歧义说成仅仅未安装。两种外壳（右栏与 Badge 弹层）共用该组件树及可读的动态告警。

选择编辑先进入**草稿**（[selection-draft.js](<../../plugins/weir-harness/src/capabilities/selection-draft.js>)）：以 `baseSelectionRevision` 为基线维护规范化启用集合、unresolved requested refs 与局部筛选/布局；Apply 仅在规范化 enabled set 有实质变化时可用（还原、排序、搜索、元数据、安装、更新与身份不变的 content refresh 都不算变更）；显式空集不等于缺失；草稿是纯管理器侧状态，模型与工具读不到。

确认后走**六步事务**（[apply-engine.js](<../../plugins/weir-harness/src/capabilities/apply-engine.js>)）：

1. 服务端从 authenticated session 定位 workspace/preset 并读取最新 accepted revision——不信任客户端传入的 cwd、scope root 或 server config；
2. 校验 requestId 与 payload digest（request digest 覆盖 expectedRevision）、expected revision、完整清单状态、精确身份与冲突（同名单多选直接拒绝，不任意取胜）、一致性条件（未满足显示 unsupported）；
3. 准备纯快照、过滤视图与已验证 content handle——不发布权限、不启动外部安装、不注入通知，准备失败保留旧 authority 与用户草稿；
4. 进入 admission fence，同步关闭本会话本次移除的受管 MCP 服务入口，开始排空已交接的调用；
5. 在选择单元锁内用 CAS 原子写入 selection 与 receipt。按 `store.commit` 返回的实际覆写记录 `committedOver` 补关遗漏的入口并计算净增减。`publishAccepted` **同步**登记通知、切换内存快照、发布 lifecycle 并同步 MCP 可见性、调用 provider `control.invalidate()`、解除 fence。这些操作之间不等待磁盘。选择写入明确失败时保留原策略并撤销本次关闸；结果不确定时保持阻断，按原 request ID 查询 receipt，不猜测回滚；
6. 等待本会话通知的异步合并结算，再发送响应：accepted revision、effective sets、warnings 与发送时刻的排空状态快照。**不等待**排空完成。

**accepted re-enable 的 drain 恢复**：accepted removal 关闭的 `(session, server)` 闸在禁用期间保持关闭。之后若 Apply 重新接受该 server，引擎在 durable commit（或 receipt proof）之后、仍持有 Apply fence 时，按「accepted set − `committedOver` 基准」计算本次实际恢复的 servers，只重开当前 session 的这些闸，然后才发布 owning lifecycle 并同步 manager。失败或结果不确定的 Apply 不借此路径提前开门；reopen 自身失败只报告 `drain-reopen-degraded`，不把已落地提交伪装成拒绝或回滚，也不改动 sibling session 或 identity-wide runtime-operation 关闭。

配套纪律与机制：

- **审计**：`capability-apply` 类型注册于共享 [audit.js](<../../plugins/weir-harness/src/shared/audit.js>)（cordis emit + `.weir/audit.jsonl` 双写），发射失败 warn/swallow 且不改变 policy；生产引擎经 `engineFor()` 接入该冷安全通道与 logger 诊断 `trace`（apply-delta-durable-basis D5——此前审计只在测试中接线），`apply-wiring.test.js` 钉住提交 Apply 与 recovery-`published` 结算两处发射；`command/run`／`command/done`／审计日志都不是提交证据；新增代码静态保证不触碰 `session.append` 与自定义 session 事件（冷读红线）。
- **幂等与丢失响应**：receipts 随会话生命周期保留，清理不允许旧请求重放成第二次变更；已接受请求重放返回原 receipt，异参 ID 复用拒绝；durable acceptance 后响应丢失时按原 request ID 查询取回 accepted revision（「结果待确认」语义）。
- **content refresh 协调**（**当前未交付**：策略模块存在但从未接线生产路径，随分发能力一并待撤回变更处理；设计意图为 refresh 用独立存储单元与 receipt/revision，与 selection 共用同一会话级提交协调者，提交前重查 selection revision）。
- **Skill 侧会话阻断**（[skill-selection-provider.js](<../../plugins/weir-harness/src/capabilities/skill-selection-provider.js>) 生产路径）：未选中 Skill 的 `skill` 调用返回显式 unavailable 且不加载正文；slash 提交由服务端在当前选择上再验证；正文异步读取结束、返回内容之前复核选择快照（已读取 ≠ 已授权）；接受移除后，未 handed-off 的正文加载与子代理 prompt 发布被拒。（变更 capabilities-deepening：重复且从未接线的 `skill-admission.js` 已删除，其测试断言改靶到此生产路径。）

### 目录与菜单收敛

冷会话（页面打开历史会话、尚无运行 agent）与实时会话看到同一份选择视图，但收敛路径不同：

- **无会话调用失败关闭**：宿主对无运行 agent 的调用只给 provider `{cwd, scope=预设常驻 key}`，provider 看不到会话 ID——此时**只能返回空列表**，绝不按目录或预设默认值猜测（同目录多会话选择不同时 cwd 键必然给错）。常驻 key 是预期的冷条件而非策略失败，因此不产生错误状态；office denial 阴影条目保留（它们是遮蔽宿主内置项的防线，不是可选择 Skill）。
- **打开即恢复、先空后收敛**：宿主打开历史会话会自动恢复（follow→promote），预设内 `agent/created` 监听器（agent 已 `enter` 之后）对**根会话**重发 `agent-preset/selected`（[preset-invalidation.js](<../../plugins/weir-harness/src/capabilities/preset-invalidation.js>)：两参数必须是合法 JSON 字符串、取会话**实际**预设 id、全程 try/catch、子代理不发射）；Apply 被接受后同样重发一次。客户端收到帧后丢弃缓存重取，因此**冷会话打开瞬间菜单可能先为空，约一次恢复后收敛**——先空后收敛是允许形态，列出未选 Skill 不是。
- **已接受的语义拉伸**：该宿主事件原义是「会话提交了不同预设」，`dsh-client-ui-commands` 收到后也会重取命令列表（每次发射全客户端广播，故只在根会话创建及 Apply 时触发；冷准备结算另走 provider 失效）。若宿主将来提供专用修订事件，应切换过去（记入宿主后续依赖）。
- **恢复失败保持为空**：另一进程占用会话日志（writer-held）等恢复失败时，菜单保持为空且状态面给出稳定 `reason` 与可操作 `hint`（[selection-status.js](<../../plugins/weir-harness/src/capabilities/selection-status.js>)），绝不回退为非空列表；`acceptSelection` 或显式 `clearFailure` 解除。
- **浏览器侧行为**（缓存丢弃、打开中菜单即时刷新、草稿 chip 短暂空白等）以服务端 + 模拟客户端缓存证据为准，真实 GUI 观察待 1.5 验证。

### 初始化与继承

根会话与普通分叉可以先建立。权限未确认时不开放受管能力，只有确认记录缺席才能进入初始策略：

- **先限制，再按会话准备**（[lifecycle-snapshot.js](<../../plugins/weir-harness/src/capabilities/lifecycle-snapshot.js>)、[lifecycle-preload.js](<../../plugins/weir-harness/src/capabilities/lifecycle-preload.js>)）：挂载不遍历历史会话。根会话的 `agent/created` 不等待磁盘，登记后同步返回 `undefined`，不截断后续监听。按 `selection → inherited` 异步恢复，只有前者确实缺席才读后者。`snapshotFor` 和 `peek` 只看内存，返回 `null` 表示没有可用快照，**不证明没有记录**。Skill 目录与首步可等本次准备；未确认或失败时不开放 Skill、Office、受管 MCP 工具、资源或说明。Classic 和 Connectors 都不借用父会话选择；不干预非受管服务。根会话仍可普通对话。准备结算后刷新本挂载的目录、文档工具和 MCP 可见性。新 Apply、替换会话和卸载使旧准备失效。
- **默认值清除与显式空集不同**：清除后新根恢复内置 Skill 和该模式的 MCP 基线；保存空集则两者均不启用。清单不完整时根可在后续读取重试。仍在本挂载、但尚未确认初始集合的源不是从未初始化的源；分叉不得套用另一工作区的基线。
- **存储边界**：每挂载最多 32 项待确认准备，从登记起限 5 秒。选择、继承、工作区默认与 MCP 注册表的异步单元读写限普通文件、2 MiB，每次含排队和锁等待默认 5 秒，同一 JS 环境最多 64 项。写入前复验锁令牌及原记录摘要。交付 `rename` 后超时不等于回滚；底层操作仍占名额，未结算时同进程不能靠重读认定缺席。待结果可查后按原 request ID 核对 Apply。通知仍使用独立预算与顺序。以上不保证终止内核中未返回的操作，也不覆盖技能目录、工作区规范化和 Office 身份探测。
- **工作区与技能路径**：默认值、工作区预设、导入和初始策略共用异步工作区键。优先使用有效的显式键；否则按真实目录计算原格式摘要，只有确证目录缺席时沿用原路径摘要。链接循环、拒绝访问或超时都不是缺席，不能改写另一键。项目根只在 `.git` 缺席时向上查找，无法核实时不借上级项目。扫描路径增删、别名核对、补充技能判定和普通文件发现与加载共用[只读探针](../../plugins/weir-harness/src/capabilities/skill-source-probe.js)：同一 JS 环境最多 2 个进程、32 个请求，单次含排队最多 5 秒，空闲 1 秒退出。补充项只验证指定名称下不超过 2 MiB 的普通 `SKILL.md`，不返回正文，不能据此授权调用。
- **普通文件发现**：一次解析和扫描共用 5 秒预算，每根的别名核对、枚举各最多 2 秒。最多 128 个根，每根 1024 个目录条目、累计读 32 MiB、返回 1 MiB 行数据；单项元数据最多 64 KiB，整轮新结果最多 4096 项、4 MiB。目录型 `子目录/SKILL.md` 与单文件型 `*.md` 保留原来源、排序和身份。辅助进程只把元数据和摘要交回宿主。缺少正文的目录、失效链接和已确认的格式错误保留诊断，不产生身份；来源无法确认、读取受拒或超限时，其他健康项仍可展示，但清单不完整，不能据此调用、跳过条目或改写选择。排除故障后刷新清单重试。
- **普通对话的等待边界**：根会话首步最多等 160 ms 让准入就绪；宿主被动目录对同一次收集每步最多再等 300 ms。未能确认时返回不完整目录，只保留拒绝占位，不把超时算作显式空集，也不清除通知。已启动的探测在原有后台截止内继续；同一会话的下一步可重新等待，迟到的有效结果使宿主目录失效以便刷新。换实例、撤销或卸载会取消相应探测。主动管理、继承、实际加载与持久通知不使用这份短预算。
- **按身份加载**：只有完整清单中精确命中的已选项才进入 provider 正文加载。每次在[固定助手](../../plugins/weir-harness/src/capabilities/skill-source-files.js)内重读普通文件，核对来源根、实际路径、文件状态、名称和摘要；文件及编码后的回复帧各限 2 MiB。路径或内容变化须刷新，不用同名项代替。撤销、替换或卸载后拒绝迟到正文。同一代的并发读取可以共享，一个订阅取消不影响其余订阅。上述预算不涵盖官方 Office 自定义加载。
- **Office 预算**：固定助手核对普通文件或安装版物理归档，两个包清单及技能文件合计限 2 MiB。原始清单最多 32 项，返回正文含环境说明限 2 MiB。每轮发现或加载最多 1.5 秒且不超过外层剩余时间；每挂载最多 8 个上游调用，未结算仍占位。读取与成功交付最多关联 5 秒，不另存正文。超限或来源不明时，管理器仍可列出健康来源；无法强行终止同进程提供者内部的同步操作。
- **子代理持久捕获**：真正委派子代理要求父选择已在内存就绪，否则拒绝创建。其自身继承仍在 `agent/created` 内用阻塞式同步 I/O（`writeFileSync` + `fsyncSync`，经 `sessions/<id>/inherited.json` 与锁约定）捕获父已接受快照。捕获**并非**与宿主会话发布原子。预留 ID 的异步写入和读回入口只产生候选，不构成启动证明；派发、恢复与私有回执还需一起切换。
- **继承上限与当前边界**：已运行的子代理沿用启动快照，父会话后续编辑和普通消息不会重捕。按同一子 ID 再次捕获时，旧记录限制当前父选择。不能据此推断换 ID 升级也自动受旧记录限制，或同实例显式恢复必定触发创建监听。
- **预留 ID 的准入接口**（[生命周期准入](../../plugins/weir-harness/src/capabilities/lifecycle-admission.js)，尚未接入生产派发）：新建以父会话已接受的选择为上限；显式恢复和换 ID 升级还要指定原子代理的 ID，按完整 Skill 身份与 MCP 登记身份取交集。调用方须核实原尝试和本次私有回执，不能以候选、旧文件或工作区审计替代。仅本次激活范围内的同步消费才发布选择，成功返回 `undefined`；同实例显式恢复在交付前同步收窄并刷新目录。验证见[准入测试](../../plugins/weir-harness/test/lifecycle-admission.test.js)。
- **读取路径**：根会话没有 accepted 记录时从其 inherited 快照解析。真正委派子代理（`delegationDepth > 0`）不能仅凭旧继承文件或同 ID 的缓存获得 Skill 或受管 MCP 权限，也不使用根基线。
- **只读命令另受限制**：选中 Skill 或 MCP 不授予 Shell。白名单未就绪时，Worktree 模式主会话拒绝 Shell，新派发的只读子代理不获得 Shell；准备完成后需重新委派，普通对话无需等待。已有只读子代理的命令须同时符合派发时的上限和当前规则，旧设置快照不能继续授权。冷恢复时，私有回执没有对应平台的 `shellCeiling`、当前策略未就绪或只读 Shell 开关已关闭，都不恢复 Shell。详见[委派与守卫](category-delegation.md)及[设置页](settings-page.md)。
- **Fork 继承有效能力集合**：深度为零且有 `parentSession` 的会话，以及 DSH 0.3 普通分叉经 `sessionController.fork` + `agents.createFromData` 由 [fork-provenance.js](<../../plugins/weir-harness/src/shared/fork-provenance.js>) 捕获来源的会话，在 `agent/created` 登记来源与当时的快照。源 ID 等于自身按无父处理。已有自身选择或继承记录的化身保留原记录，否则在异步捕获并核对后才开放继承集合。源可以是已接受的选择、之前分叉的继承结果或内存中的 revision 0。若源仍在准备，等待该次结果；中途被新 Apply 替代时不会把新策略当作分叉时的权限。已播种的会话无自身记录且无法证明来源时保持限制。

  只有在没有已解析或在途的源快照，且受支持存储已确认源的两份记录均缺席时才跳过捕获，该 depth-0 fork 执行一次普通根初始化并发布自身 revision-0 快照；不支持的存储、损坏、未知版本或不可读记录都不是「真实缺席」，也不把父缺席写成成功空继承。

  捕获失败依旧走**根失败语义**：监听器不抛出、会话照常创建、blocked 空视图 + 分类 reason，hint 点名恢复动作（Capabilities 面板显式 Apply）；绝不回退全量目录、绝不拒创建用户主会话。回执的 `revision` **仍只来自 accepted 记录**（缺席即 0，首次显式 Apply 必须用 0）：inherited 的 revision 只是继承单元版本，绝不当作 CAS token。
  恢复必须经过同一挂载的 Apply 事务。直接写入选择文件不会刷新已阻断的视图。`/capabilities apply` 在清单读取、排队和存储交付前复核原 Agent、会话、挂载与取消信号；失效时不再提交。交付后的取消不代表回滚：结果不明时需核实回执，已确认落地的选择仍然有效；原实例失效时不向替代实例发布旧命令的视图。
- **fail closed 双规则**（6.4，每种情形恰好一条规则）：①根会话／已存在会话的选择记录不可读／损坏／未知版本 → 监听器**不抛出**，会话照常创建／恢复，视图为空 + 分类 reason/hint（`policy-unreadable:*`），原文件绝不改写；恢复 = 人工修复记录 + 新 Apply。②子代理的父快照不可读或无法捕获 → 监听器抛出拒创建，父会话继续并经委派结果得知原因。插件 dispose／reload 窗口保守拒绝（denials-only）。
- **降级列表保真**：选择视图错误态下 `/capabilities list` 回退到全量原始库存——选择标记全 false、scope/provenance/conflict 标签保留（不降级为 unknown/other），错误状态随行。来源捕获失败且自身选择缺席时可显式 Apply 恢复；自身选择损坏仍需先人工修复。`capabilities-command.test.js` 验证列表、提示、回执及命令恢复；`resume-incarnation` 使用合成化身驱动真实挂载的 Apply 引擎，核对当前视图与重建后的冷读，不代表 GUI 点击或进程重启。
- **初始化优先级**（6.5，[initial-selection.js](<../../plugins/weir-harness/src/capabilities/initial-selection.js>)）：新根会话无 accepted 记录时——保存的工作区默认（含显式空集）逐字胜出并报告缺失项（默认不可解码则 fail closed `workspace-default-unavailable`）；无默认时内置 Skill 基线 + 组合中已启用的 managed MCP；历史内容不构成授权，本路径零持久化；闸门对 `weir` 和 `weir-creative` 分别生效。**已解析的初始集合同时作为可继承的 revision-0 内存快照发布**（`initialSelection` 完成时对同一份 Skill/MCP 结果发布 `{ revision: 0, captured: null }`；不新增 `initial.json` 之类持久格式——发布前 `peek` 该会话是否已出现 accepted／inherited 快照，迟到的初始解析绝不覆盖它们；未完整形成的初始结果（库存不完整）不发布），因此未显式 Apply 的源会话被 Fork 时同样能继承同一集合。默认记录中的**纯名称字符串条目**（旧客户端草稿的 wire 形态，即 `default-save from:'draft'` 写入的记录）按实时库存**唯一名称**绑定为完整 identity（`bindDefaultSkillNames`）；无法绑定的条目（库存中已不存在或同名歧义）逐项报告为 missing，绝不猜测、绝不让整个默认 fail closed；identity 形态的条目（`from:'applied'` 写入）在库存**完整**时按精确 identity 核对，宿主升级后被移除的条目同样逐项报告为 missing 并从本会话初始集合排除（记录逐字不改写）；库存不完整时逐字保留、不做排除（不完整视图不是缺席证据）。

### 预设与默认值

**预设库**（[preset-library.js](<../../plugins/weir-harness/src/capabilities/preset-library.js>)）：`global` 与每个 `workspace` 是独立命名空间，稳定 preset ID 与显示名分离；每个预设文件有自己的 revision，所有写者另按**命名空间 → 预设单元**获取跨进程锁，并在锁内严格检查名称，避免不同 ID 并发写入重名。只读列表可容忍坏记录，写入时坏记录／未知 schema 则拒绝而不猜测名称空缺。同 namespace 内改名撞名直接拒绝；新建／导入确认替换必须点名已有预设的 ID 和 revision，真正更新该 ID，旧版只传 `onNameConflict:'replace'` 的命令现报 `confirmation-required`（内部行为 BREAKING），绝不再新增第二份同名项。旧版本已经生成的同名记录仍按各自 ID 列出，用户须通过精确改名／删除逐项化解，系统绝不代删；跨 namespace 同名合法，workspace 预设只在本工作区可见。stale revision 是显式冲突，已删除的 ID 不可由编辑复活；新建可在另一空闲 ID 上复用其旧显示名。

**预设原位编辑（safe-preset-rename-resave）**：预设列表每行分别提供「重命名」与「重新保存」。重命名仅改显示名称，不重建预设 ID、不读取当前会话草稿覆盖原内容；重新保存明确选择当前草稿（默认）或已应用集合，在确认页点名目标 namespace／名称及 Skill、MCP、未解析引用数量，覆盖该预设的选择内容但保留名称和 ID。**所有**从已应用来源保存的路径（重新保存、另存为新预设、旧编辑与精确确认替换）均须与用户确认时所见的有效身份集合一致：回执携带有效集合摘要，提交时与来源 revision 一并在来源锁下复核；若有失效 Skill、来源不完整或确认后变化（包括无持久选择记录的 revision 0 会话），先拒绝并提示修复／重新确认，既不保存隐藏的旧身份，也不悄悄按 0 项清空。旧客户端缺摘要的已应用保存会被拒绝，须刷新页面重新确认；草稿来源仍可独立保存。重命名、重新保存和另存为均不触发当前会话的 Apply；删除、修订冲突、锁忙或结果无法确认时保留现状并要求重新核对，绝不把失败显示为已保存。

**可移植文档与导入安全**（[portable-refs.js](<../../plugins/weir-harness/src/capabilities/portable-refs.js>)）：Skill ref 白名单 = source kind + 无凭据 canonical repository + requested ref + subpath + logical name／target scope + 可选已解析 commit／digest；MCP ref 只含 Weir 管理的逻辑 binding identity + 显示 label——URL、凭据、命令、参数、headers、环境值一律拒收。导入校验原子化（object-rooted schema：version、文档 ≤ 1 MiB、条目 ≤ 1000、字段 ≤ 4 KiB，未知字段与未知版本整体拒绝、零写入）。导入只**绑定**本机已配置的 identity：不创建、不启动、不接受连接内容。

**unresolved 语义**（9.3）：未解析的 ref 保留在 requested metadata 里，绝不进入 enabled 草稿；安装后仍需用户单独勾选并 Apply；同名项不替代；加载或导入不触发网络、安装或启动。
修订（`capability-manager-ux` 用户裁决）：**version-2 打包文档的导入动作本身**是显式安装行为（见下段）；v1 文档与预设**载入**仍零网络、零安装、零启动。

**工作区默认值**（[defaults-transaction.js](<../../plugins/weir-harness/src/capabilities/defaults-transaction.js>)）：「保存为工作区新会话默认值」是独立事务——确认面点名记录的精确能力与 scope、逐项警告无法解析项；记录的是 resolved sets + unresolved refs 的**拷贝快照**（保存后草稿独立演化）：`from:'draft'` 保存时 identity 对象逐字保留、遗留草稿名字在服务端解析为精确 SkillIdentity 再落盘（唯一库存匹配直接定；重名时以会话已应用选择消歧；无法解析/仍歧义则显式 `missing`/`ambiguous` 报错、零写入），`from:'applied'` 行为不变；读侧对存量名字串记录的唯一名绑定（`bindDefaultSkillNames`）为遗留容忍。不需要先 Apply、也绝不改变当前会话；显式空集是可保存的真实选择，而**清除 = 不存在**（新会话回到内置基线）；绑定工作区稳定身份（canonical 根路径摘要，工作区改名不影响绑定）；保存／清除经 CAS，并发保存显式冲突。
**打包导出与两阶段导入**（[preset-package.js](<../../plugins/weir-harness/src/capabilities/preset-package.js>) + [preset-package-install.js](<../../plugins/weir-harness/src/capabilities/preset-package-install.js>)）：`preset-export` 默认产出 **version-2 打包文档**（`format:'document'` 为 v1 检视/备份格式）。导出按 Skill 来源三分：**远程来源**（有 portable provenance）只写合规 portable ref（链接，不带内容）；**工作区安装**（project scope）与**本地全局**（user/custom 且 `portable:false`）打包 UTF-8 文件集随文档旅行（entry path 相对、逐段 segment、禁 `..`/绝对路径；包 ≤ 8 MiB、单文件 ≤ 512 KiB、每 Skill ≤ 256 文件，未知字段/版本原子拒收零写入）；**Weir 内置**按名称引用（任何装了 bundle 的机器可解析，缺失列入 warnings）。导入两阶段：`dryRun:true` 只回摘要（每个 Skill 的目标根/文件数/冲突、unresolved refs）零写入；确认调用携带 `onCollision`（默认 cancel——同名未决策零写入，replace/coexist 需显式，coexist 派生 `<name>-2` 并改写 frontmatter 名称）执行安装：project 包装入**当前工作区** project Skill 根、user 包装入目标机 user Skill 根，逐文件临时名→rename，任一失败回滚已写文件且不建档，安装与冲突决策经 `capability-preset-import` 审计类型落审计。安装是**导入动作本身的显式主效应**：零网络、零 server 启动；远程 ref 保持 unresolved（安装仍走 skill-distribution 的独立动作）；装入的 Skill 不自动勾选（仍须草稿选择 + Apply）。

**导入与预设名称冲突的边界**：version-2 导入的 dry-run 仍零写；确认导入时先在命名空间写锁内校验预设名称和精确替换目标，再安装包携带的 Skill，因此名称撞车／旧版裸 `replace` 在安装之前拒绝。Skill 安装和预设落库**不是**一个跨文件系统的崩溃原子事务：若安装已经完成而后续预设提交失败或结果不确定，回执与导入确认界面必须保留已安装项清单、标明预设结果尚待核查并提示检查预设列表与已安装 Skill；不能宣称文件已全部回滚，也不能用通用失败消息吞掉安装结果。只有安装过程自身失败的清理才按安装器证据报告。

### MCP 会话级关闭

Weir 是自身所管理 MCP server 的唯一挂载入口：用户经 Weir 配置的 server 由 Weir 在运行时逐个挂载（每个 server 一个隔离 `cordis:group`：代理 facade + stock `dsh-mcp-client`，经宿主支持的 loader API 创建/销毁，崩溃残留行启动时清理），会话选择决定每个 agent 能用哪些。

**预设行 realm 布局**：manager 行经 reflect 发布 `weirMcpGate` / `weirMcpManager` 两个服务，而预设注册审计拒绝任何进入根 realm 的预设服务（`Preset services require isolate realms`），因此 `weir-mcp-manager`（提供者）与 `weir-skill-selection`（消费者，`/capabilities list` 读取 manager 列表）同置于预设的 `capabilities` cordis 组、由该组 isolate 这两个服务（S11 同 realm 纪律，`preset-realms` 单测对拍守卫）；facade 侧经模块级 realm bridge 取闸门面，不跨 realm 读服务。

**MCP lifecycle 按 Mounted Preset Revision 归属**：每次 selection 挂载通过实际 `ctx.effect` 注册独立的 Lifecycle Feed token，token 持有该 revision 的 lifecycle 与惰性 manager accessor。manager 在每次 `snapshotFor` 裁决时都按自身可变 face 的引用身份寻找唯一 token；零个、多个、迟到或失败 accessor 均 fail closed，绝不回退到 `processFace`、挂载顺序、preset 名或唯一现存 feed。token 由该次 mount 幂等清理，乱序/重复销毁不影响 sibling 或 replacement。由此，memory-only revision 0（无需 Apply 或 durable 记录）、后续 Apply、继承/冷读与 retained old/new revisions 都读取各自 owning lifecycle；`skillSelectionFor` 仍仅供既有 delegate/intent-gate 消费者。该机制不新增 Cordis service、隔离组或生产 patch 行，也不改变 capability-remote 的冷读路由。

**委派准入接口的归属**：通过 `agentPresets.serviceFor(parent, 'weirMcpManager')` 取存活父 Agent 保留的实际 manager，再核对 Lifecycle Feed 和 Agent 对象，从同一挂载取 provider 与 lifecycle。已指定预设却缺 manager 时拒绝；无预设的组合也必须能确定唯一持有该 Agent 对象的挂载。相同会话 ID 或最后挂载的选择面都不是证明。

**保证等级（如实措辞）：**

| 对象 | 保证 |
|---|---|
| Weir 管理的 server | **网关级强制**：工具调用在**包装后定义的 `execute` 最开头**按「注册表 configured identity + registration generation + 会话已接受集合 + lifecycle 快照」准入（被拒调用零 RPC 到达 server，G3b 语义）；三个资源操作（list/templates/read，经 facade 的 `mcpResources.register` 请求路径）按目标 server 在派发时门控，且与工具调用走**同一个排空闸**：Apply 移除关闸后、提交发布前到达的资源请求以 `mcp-gate-closed` 拒绝（零 RPC 到达 provider），不再被旧 provider 服务；`mcp:<server>` 指令段每次 prompt 组装时按 agent 过滤；Apply 移除后「关闸 → 等待在途 → 超时只报告仍在途」，不承诺强制取消，外部副作用不可撤销 |
| 工具 schema | **按 live agent 实时收敛**：manager 为每个实际 agent × public tool name 维护独立 deny；初次发现、late registration、动态注销/重注册与 runtime phase 变化都会差分同步。已接受 Apply 在响应前同步当前 agent：enable 撤销 deny、disable 增加 deny，因此同一 agent 的后续模型请求会按当前 accepted set 增删 schema，无需重建 agent；其他会话不被这次 Apply 改动。保证边界是后续模型请求的 per-agent 可见性，不把 Host 全局工具表的瞬时状态当作授权；历史消息与 remembered tool name 不清除，旧名调用仍由 execution admission 拒绝 |
| 宿主直接配置／ACP／其他预设挂载的 server | **不提供任何保证**：一律显示为 **unmanaged**，管理器不提供关闭开关、不声称已关闭、不计入关闭统计 |


**官方连接器单源模式（`dual-mode-connectors-mcp`）**：当 DSH 0.3 实验性官方连接器插件激活（`ctx.get('connectors') && ctx.get('mcpManager')`）时，Weir 自动卸载自有 MCP 组并切入官方连接器单源模式：新会话无工作区默认时 MCP 基线固定为空集（`[]`），避免全局开启的连接器自动污染所有 Weir 会话；[connectors-mcp-gate.js](<../../plugins/weir-harness/src/capabilities/connectors-mcp-gate.js>) 在 `weir` 与 `weir-creative` 预设作用域内通过 `ctx.tools.setRoot`（同时覆写继承层工具、`on-demand` `load_tools` 以及 `McpToolLoader` 注册到 Agent 本层的已加载工具）、`ctx.tools.guard`（拦截未启用服务器工具与共享 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 的 `args.server`）以及 `system-prompt/assemble`（过滤 `mcp:<server>` / `mcp:<server>:tools` / `mcp-resource-servers`）实现四面会话级隔离，对非 Weir 预设零干扰。Apply、工作区默认与便携预设（v1/v2）均针对当前活跃模式的受控库存校验和绑定 MCP 标识；本地 Weir MCP 注册表原样保留，关闭连接器插件即可瞬时恢复经典模式。完整迁移与 UI 契约见 [MCP server 管理](mcp-server-management.md)。
**软化条款（如实记录）**：准入基于 Weir 注册层派生的 configured identity 与 registration generation（重连以同 identity 的新 generation 续接，同名不同 identity 不继承授权），范围限于 Weir 管理的 server；宿主发布的权威身份/generation 与 SDK 最终准入是未授权的后续依赖。`tools/pre-execute` 只作额外早拒，唯一防线是包装定义的最后一刻校验。资源请求的排空围栏依赖 manager 注入的 drain（facade 构造参数）：未挂 manager 行的组合没有受管 server 与资源面，该排空保证在那类组合中属 **unsupported**（准入保持仅 admit 行为），不被沉默声称。
  完整替换生命周期、registration incarnation、strict readiness、异步 disposal 与 secret containment 见 [MCP server 管理](mcp-server-management.md)：edit/restart 保留 incarnation，remove/re-add 强制重新 Apply，替换期间新旧 generation 都在 readiness 前拒绝。

**组合期歧义**：一个 configured name 是另一个的 `__` 前缀、或同一公开名被两个 server 声明时 fail closed 拒挂其一（不猜测）；facade 遇到未知宿主方法时该 server fail closed 并可见报错。崩溃残留 `weir-mcp-*` 行启动时识别并清理。

**完整管理面（mcp-server-management）**：MCP 页签现支持两种官方 transport 的添加、编辑、测试、重启、删除、Basic/Advanced 与 JSON 批量预览；严格 mount 结果、真实 generation/incarnation、默认与 Select/Apply 分离。独立 `weirCapabilityMutations/mutate|batch` 通道承载秘密配置，避免进入 session command 记录；`/capabilities mcp-add` 仅保留 legacy 兼容并警告 literal secret 命令历史。完整契约见 [MCP server 管理](mcp-server-management.md)。

**MCP 延迟工具定义配置**：Add/Edit 的 Advanced 提供 **Defer tool definitions** 复选框，新添加与 legacy server 默认关闭；说明文本明确支持的模型会在需要时加载完整定义，权限与调用不变。表单草稿、Preview 与 Confirm 使用顶层布尔 `deferLoading`，启用项的无关编辑保留设置，取消勾选显式发送 `false`。managed 库存行的 `deferred` 标签只表示该配置已开启，不声称 token 节省、模型发现或实时路由支持；添加与编辑仍不自动 Select/Apply，会话授权流程不变。

**纳入 Weir 管理（adopt）**：现有宿主配置不被自动接管；用户确认后才在注册表创建 identity——宿主原条目仍持有先到先得 `serverName` 保留时显示为**冲突**（提示用户自行停用宿主条目，之后由 managed client 接管），绝不显示为成功。便携式 MCP ref 只指向 Weir 管理的逻辑 binding。

### 管理界面与通知

**会话 Badge 与 Capabilities 面板**（客户端 `lib/client.capability-*.js`，服务器 `/capabilities` 命令）：Badge 挂在 `conversation.input.right`（order 95，紧邻 LSP order 100），显示的已应用 Skills/MCP 计数一律以**服务端回执**为准（draft 绝不乐观显示），带内联图标与不可用警告点；空白会话凭明确 session ID 打开。**管理器落点是右侧栏 Capabilities 面板**（`sidebarRightTabs` tab `weir-capabilities` + `sidebar.right.pane.tab`，priority `extension`，与 Worktree 面板同模式）：点击 Badge 经 `sidebarRight.openTab` 打开对应会话的面板；shell 无右侧栏时 Badge 回退为输入框弹层——**面板与弹层共享同一视图组件树**（`shell` prop 只换外壳），降级路径零分叉。面板三个视图：Skills（按 scope 分组 Weir 内置/user/project/custom、真实复选框、名称+描述次行、冲突/缺失标记、搜索）、MCP（managed/unmanaged 分组、逐字段校验的添加表单）、**预设与默认值**（global/workspace 分节列表、保存草稿/已应用为预设、载入预设进草稿并报告 unresolved、重命名/替换/删除显式确认、导出 v2 包下载 `.json`、导入永远先 dry-run 出摘要（目标根/文件数/冲突列表）经显式确认与冲突决策后执行、工作区默认值保存/查看/清除）。底栏 Apply/Discard 带 dirty 净增减摘要（+n/−m），commit 相位语义不变。**Apply 不适用分区（preset-skill-applicability）**：草稿含当前库存无法解析的名称时，经 profile 补充目录（`supplementalSkillDirs`，两预设行同根注入）判定为「已知但当前预设不适用」的条目**跳过**；宿主升级移除的宿主技能按 root 精确匹配分类为 `no longer provided by this host version` 一并跳过（回执 `skipped:[{name,reason}]` 逐条列出，面板以警告 chip 呈现「已跳过 n 项」），可解析部分照常提交、记录不改写（预设往返无损）；真正未知名维持 `{status:'missing'}` 整批硬失败（草稿保留）。服务器面：读取三件套（receipt/list/conditions）走插件自有 typert remote `weirCapabilities`（宿主层行 `weir-capability-remote`，[capability-remote.js](<../../plugins/weir-harness/src/capabilities/capability-remote.js>)）——**读操作零会话日志写入**（宿主 `commands.execute` 无条件落 `command/run`/`command/done` 且硬编码 `source:{kind:'user'}`，Badge 每次挂载拉取曾在每次进会话时永久留对话卡片；S27 实证后迁出）；变更操作与预设/默认值写动词仍走 `/capabilities apply|mcp-add|preset-save|preset-load|preset-delete|preset-export|preset-import|default-save|default-clear` 命令（用户显式触发，留卡片是审计特性）；预设页签的两个自动读取（`presets`/`default-get`）随后亦迁入同一 remote（silent-preset-reads，方法 `presets`/`defaultGet`，域状态如 `no-workspace` 作为值返回）；命令与 remote 共享同一套载荷构造（[read-payloads.js](<../../plugins/weir-harness/src/capabilities/read-payloads.js>)，字节一致），UI 不直连 store；未满足的一致性条件显示显式 **unsupported** 而非隐藏控件，与 loading/unknown 区分；恢复失败显示原因。草稿交互（12.3）：行即复选框（键盘 Space/Enter 可操作），Apply 提交走 `/capabilities apply <json>`——identity 在服务器侧按**全量库存**精确匹配、旧名称条目按唯一 parsed 匹配映射为身份（不在有效选择里的候选同样可勾选），未知名显式报错；关闭 dirty draft 提供 discard/keep editing；提交中复用同一 request ID；失败保留草稿；revision conflict 显示当前状态让用户重选（不静默 rebase）；无 diff 但有缺失警告时提供 install/configure 而不虚构 Apply；结果待确认可查询。命令结果契约注意：`dsh-commands` 的 normalizeResult 只保留 `{kind, text, sourceEventSeq}`，结构化载荷一律以 JSON 文本传输。remote 通道契约：`weirCapabilities.receipt|list|conditions(sessionId)` 经 `ctx.typert.register()` 手写 contribution（src-json codec）注册，服务由预设层 skill-selection 经模块级 bridge 喂面、宿主层行 `ctx.root.reflect.provide` 发布（预设 realm 对网关不可见，S27）；失败为 typed error（`bridge-absent`/`unknown-session`/`payload-failed`），客户端映射为既有不可用态，**不回退命令通道**。
**Skills 视图的自定义扫描路径管理**（[client.capability-manager.js](<../../plugins/weir-harness/lib/client.capability-manager.js>) 的 `SkillPathManager`）：紧凑工具栏入口 + 按需浮层（OpenSpec 变更 `compact-skill-path-management`，纯客户端呈现变更）。面板与弹层共用同一子组件树；注册表读写、校验、失效与 Apply 语义零变化。

- **入口在既有 toolbar 里，inventory 不再被常驻卡片占据**：`SkillPathManager` 只在 Skills 页签挂载，位于面板 header 内、搜索框之后（两种外壳同为 header `children[5]`）；父组件 hook 数仍为 `7/1`、header `children[1]` 仍是 MCP 页签、原 `addBlock` 插槽保持 `null`，inventory 区域不再出现表单、路径行或任何路径管理区块。按钮用 chunk 内联的 folder 描边图标（16×16 viewBox、`currentColor`，渲染 13px）加本地化 `aria-label`／`title`（zh「管理技能扫描路径」／en "Manage Skill scan paths"）与 `aria-haspopup="dialog"`／`aria-expanded`；**计数只在注册表读成功（`status:'ok'`）时显示**已登记条数（小徽标、`aria-hidden`），加载中、不可读与平台不支持都不显示伪 0。按钮从不因此禁用，读取失败时仍能打开浮层看错误并重试。面板 header 的已应用摘要（`n skills · m MCP`，仅右侧栏外壳渲染）以 `flex: 0 1 auto` + `minWidth: 0` + `overflow: hidden` + `textOverflow: ellipsis` 参与收缩：宽度不足时先省略摘要文本，而不把搜索框、folder 按钮与计数挤出面板；修复前它在默认右栏宽度下把 folder 按钮顶出可视区，收敛为可收缩且省略后，原宽度下 folder 按钮与计数都保持可见可点（对照见本地证据 `skills-toolbar.png` 与 `default-width-fixed.png`）。
- **浮层非模态、viewport-fixed、按需打开**：打开时按触发器 `getBoundingClientRect()` 计算位置——宽度 `min(360px, viewport − 24px)`，左边界先按右对齐求值再夹进 `[12, viewport − width − 12]`，顶部取按钮下沿 + 8 并夹在视口内，`maxHeight` 取 `viewport height − top − 12`（底部留 12px）、溢出走浮层内部滚动，因此不会被右栏滚动容器或 composer 弹层裁剪。`role="dialog"`、`aria-modal="false"`（明确不宣称 focus trap）；每次打开都重读注册表，读取成功后才聚焦路径输入（读取中与不可读时输入本就是禁用的）。
- **关闭零写入、焦点回位、未提交状态跨关闭保留、切换会话即重置**：Close 按钮、浮层内 `Escape`、外部 `pointerdown` 只改变可见性；窗口 `resize` 与外层 `scroll` 同样零写入关闭（浮层自身滚动不触发关闭）。关闭后焦点回到工具栏按钮；未提交输入与既有反馈在同一次 Skills 挂载周期内跨关闭/重开保留。切换会话（`sessionId` 变化）时该子组件重置：未提交的路径输入与旧反馈一并清空、注册表重新读取，上一个会话键入的输入不会被带进新会话；重置只涉及本地界面状态，零写入、零 Apply。
- **忙碌不可被关闭误报**：添加/移除在途时 Close 禁用，`Escape`、外部点击、`resize` 与 `scroll` 全部被忽略，`aria-busy` 与「正在添加…」／「正在移除…」保留，绝不把关闭包装成取消或完成；最终结果仍由既有反馈与刷新路径给出。
- **`Escape` 先归移除确认**：确认面（`role="group"`）自己先捕获 `Escape` 并 `stopPropagation`，第一次 `Escape` 只取消该次移除、零写入并把焦点交回该行「移除」，浮层保持打开；确认面消失后（`pendingRemove === null`）的下一次 `Escape` 才关闭浮层。
- **浮层内含既有全部控件与状态**：标题 + 「刷新路径」+ Close、添加表单（标签「技能扫描目录」、占位 `~/skills 或 /absolute/path`、原生 form 提交，`Enter` 可用）、空态「尚未登记自定义扫描路径。」、读取失败 alert，以及每行等宽显示的完整规范化路径 + 「移除」。移除是两步确认：行内「移除」打开 `role="group"` 的确认面，标题「移除此技能扫描路径？」并原样显示该规范化路径，「移除路径」／「取消」都可聚焦（确认主按钮 `autoFocus`）；「取消」与确认面内的 `Escape` 都零写入并把焦点交回该行「移除」，确认面自身不响应 `Enter`/`Space`，确认按钮是原生 button，`Enter`/`Space` 即原生激活。浮层在读取或变更在途时 `aria-busy`；输入、「添加路径」与「移除」在读取、变更在途或注册表不可用时禁用；「刷新路径」在读取或变更在途时禁用，但注册表不可用时仍可用于重试；Close 与确认面两按钮只在添加/移除变更在途时禁用，单纯读取不会禁用它们。`role="status"`（`aria-live="polite"`）显示「正在添加…」／「正在移除…」／「正在加载扫描路径…」；确认面内的 `Escape` 在忙碌时也被忽略。失败反馈保留输入并给添加框 `aria-invalid`：`validation-failed` 不发起刷新；`duplicate`／`not-found`／`revision-conflict` 只重读注册表（不刷新清单与回执、不合并输入）；`saved`／降级／`indeterminate` 重读注册表 + 清单 + 回执，其中 `indeterminate` 不声称保存或回滚。注册表不可读时禁用全部写入并给出可操作 alert，绝不发投机请求；路径增删不自动勾选、不产生 Apply 差异、不改写 dirty 草稿与其它存储单元。
- **通道面不变**：路径读取是同一 remote 的 `skillPaths(sessionId)` 方法（与 `receipt`/`list`/`conditions`/`presets`/`defaultGet` 同属六个读方法，零会话日志），写入走 `weirCapabilityMutations` 通道的 `skillPathAdd`／`skillPathRemove(sessionId, {path, expectedRevision})`；路径响应不含凭据，因此不经 `sanitizeMcpPayload`。
- **真实 GUI 证据（历史，2026-11-04，对应已被替换的常驻卡片呈现）**：2026-11-04 在 macOS DSH 桌面端完成过一次路径功能验收——右侧栏 Capabilities Skills 视图显示该管理器，添加 `/tmp/weir-gui-skill` 登记为规范路径 `/private/tmp/weir-gui-skill`、发现 `custom-gui-skill` 为未选中的 custom 候选且不自动 Apply，既有 `−1` dirty identity 草稿在添加与移除后都保留（收尾经 Discard 还原）；移除确认面原样显示该规范路径，`Escape` 零写入并把焦点交回「移除」，在聚焦的确认按钮上按 `Enter` 完成移除；真实 DSH 重启并重开同一会话后该路径仍在，最终移除把注册表恢复为空态；临时路径、Skill 夹具、辅助脚本与辅助功能开关均已清理还原。该轮只覆盖已被替换的常驻卡片形态，不包含紧凑工具栏呈现。证据截图（本地过程材料，不入库）：`.weir/qa-add-custom-skill-scan-paths/` 下 `capabilities-open.png`、`custom-skill-unselected.png`、`remove-cancelled.png`、`path-removed.png`、`restart-session.png`、`final-removed.png`。
- **真实 GUI 证据（紧凑呈现，2026-11-05，OpenSpec 变更 `compact-skill-path-management` 任务 2.2 已完成）**：bundle 关闭再开启（两次都 `applied`、无需重启）并刷新页面后，在**原右侧栏宽度**下完成验收：刷新即默认无路径卡片，inventory 首行 Skill 直接可见；工具栏 folder 按钮与计数可见、可点，点击打开浮层且路径输入获得可见焦点；Close 与 `Escape` 都零写入关闭，`Escape` 关闭后触发按钮的焦点环可见（Close 与外部指针路径的焦点回位由双外壳组件用例钉住），同一次 Skills 挂载内未提交输入（`/tmp/wcqa`）跨关闭/重开逐字保留；外部指针点击关闭浮层且零写入。在 dirty `+1`（`mcp-server-setup`，未 Apply）草稿下于浮层内按 `Return` 添加 `/tmp/wcqa`，登记为规范路径 `/private/tmp/wcqa`、计数为 1，已应用摘要仍为 26、dirty `+1` 保留；过滤 `compact-qa-skill` 后新候选为**未选中** custom 行，不自动 Select 也不自动 Apply；移除确认面里第一次 `Escape` 只取消该次移除（浮层保持打开、焦点回「移除」、零写入），确认移除后计数归 0、空态恢复、过滤后的候选随之消失。**同一轮点击输入框的真实 Badge 打开了真实 composer 弹层**：弹层内的 folder 入口分别用鼠标与键盘打开路径浮层，输入获得焦点，`Escape` 关闭后键盘重开，未提交草稿逐字保留。边界如实：真实 GUI 覆盖的是**右侧栏面板与 composer 弹层两种外壳**（弹层不再只有组件测试代表），并未构造「无右侧栏服务」的宿主配置，本段不声称该配置经过验收；窄视口几何夹取与忙碌期间不可关闭仍属组件测试证据，变更反馈分支的自动化覆盖以现有测试实际列出的场景为准，本段不声称每个反馈分支都有组件级验收（`client-skill-paths.test.js` 17 例；实际场景与边界见 `qa-matrix.md`）。临时注册表路径（经确认移除）、Skill 夹具与 dirty 草稿（刷新丢弃、未 Apply）均已清理，收尾为原宽度、无顶层卡片、folder 计数 0、无浮层。证据（本地过程材料，不入库）：`.weir/qa-compact-skill-path-management/qa-matrix.md` 及该目录下 `after-refresh.png`、`default-width-fixed.png`、`overlay-open.png`、`default-width-overlay.png`、`draft-typed.png`、`escape-closed.png`、`draft-retained.png`、`outside-closed.png`、`dirty-before-add.png`、`path-added.png`、`custom-skill-unselected.png`、`remove-confirm.png`、`remove-cancelled.png`、`path-removed.png`、`capabilities-restored.png`、`popover-path-overlay-keyboard.png`、`popover-click-retry.png`、`popover-draft-retained.png`。

**双预设读取归属与降级（fix-capability-read-preset-routing）**：普通 Weir 与 Weir Creative 的选择提供者可以在同一 Host 同时挂载；Badge/管理器/预设页的静默读取不能借用「最后挂载」的提供者。Host 对每个目标会话按已提交的当前预设投影选确切提供者（即使创建 header 仍写旧预设、或会话是冷读）；缺失、重复或在读取途中切换的归属返回明确不可用，不重启 Agent、不写会话日志、不改持久选择。若已接受选择记录有内容而库存读取不完整或回执带警告，已应用有效数量显示「未知／暂不可核实」和恢复提示，**不**把 0 个候选误称已应用空集，也不清空用户草稿；首次打开时基线未知，不以虚假的空集计算 +n/−m，用户明确核对并单独确认覆盖风险后才能再次 Apply。异步旧回执不能在新回执后覆盖页面。只有完整且无警告的真实空集才显示 0；已应用来源的预设保存继续要求回执摘要与修订证明，降级时禁用。

**管理请求的等待与取消**：六个静默读取和扫描路径增删从受理起共用一轮 5 秒单调预算，不因排队、新订阅、第二次观察、锁内复核或返回结果重新计时。写请求在解码后限制键和值的字符串总量（2 MiB）、遍历节点（8192）和嵌套深度（24）。

静默读取、扫描路径增删、受管 MCP 单项和批量操作、安装归属检查都在受理时记下存活 Agent、候选挂载及各自 Profile 的 `home` 和 `name`。首次会话观察确认当前预设后才解析归属，逐一核对请求；即使在开始观察前就换了同 ID Agent、重挂或切换 Profile，旧请求也不能借新身份写入。等值的 Profile 副本不算切换。静默读取在取数前后分别观察会话，核对当前投影、工作目录、选择事件序号和归属。

同一接收器、会话和方法的并发读取可合并。首次会话观察挂起时允许一次独立刷新；该刷新尚未取数时，受理身份一致的后来者可以一起等。取数开始后，后来者不借用已取样的结果，而是合并为一轮待取数的刷新。若旧读只剩最后的归属检查，同进程同 Profile 已发生扫描目录变更，写后请求可在有空位时先重读登记，不必等旧检查返回。其他方法和会话不排进这一队列。

每轮最多 32 个订阅，刷新满时最早的订阅收到不可用，为最新请求留位。取消仅退出本次订阅，无人等待的排队刷新不启动。两轮均过期但仍未退出时，新请求可以再试一路，不自动重试。每个模块实例最多 24 轮、每会话最多 8 轮；满额或关闭时明确不可用。卸载撤销在途请求，忽略取消的观察仍占容量，迟到的租约照常释放。

扫描目录仍按预期修订提交，登记文件与 MCP 注册表一样只接受不超过 2 MiB 的普通文件，不跟随登记文件链接。锁内观察取消不等迟到租约；临时文件同步之后、交付替换之前再检查所有者及期限。替换交付后若调用已取消而结果未明，返回 `indeterminate`。底层写入尚未结算时，同一进程同 Profile 的路径读（包括正在做最后归属检查的旧读）显示不可用，不把旧记录或空列表当作有效扫描范围，不放行冲突修改。待结算后刷新登记和库存，不自动重做。

受管 MCP 的增删、编辑、重启和新会话默认开关在交付登记前同步核对取消信号、Profile 和管理模式；远程调用还核对原 Agent 与预设挂载，不因无关的 Apply 拒绝。交付后结果不明先读回注册表，不删除可能仍在使用的凭据。确认保存后即使挂载前取消，仍报告 `saved:true` 和修订，批量操作保留各项结果，未开始的后续项标为 `not-attempted`。保存不等于挂载成功。`mcp_install` 的取消信号贯穿审批前后的归属观察和批准后的操作，不把人工确认、显式安装等长操作改为 5 秒截止，官方 Connectors 模式仍使用官方后端。公开回归见 `capability-observation.test.js`、`capability-skill-paths-remote.test.js`、`mcp-operations.test.js` 和 `mcp-install-tool.test.js`。

**接收器生命周期**：Host 的读写接收器由 capability remote 插件 fiber 提供，并随该 fiber 释放。宿主在空闲状态应用更新时，旧根服务可能仍然存在；旧定义撤下后，当前 fiber 用新的内部服务键恢复同一套公开方法及参数，不覆盖也不代理到旧根接收器。会话 feed 选择与变更规则不变；此修复不接管宿主的更新流程，也不改变 `restart-required`。

**并发读取与降级诊断（2026-10-12 实况修复）**：Badge 与面板会并发请求同一会话的回执；provider 的 `fresh()` 曾先作废 epoch 再重新枚举，并发调用互相触发 stale-epoch 守卫，双双得到无错误详情的 `complete:false`（Badge 永久「?」）。修复后并发 `fresh()` 共享在途枚举（在途枚举本就是最新答案），stale-epoch 守卫仍拦截真正的中途失效（`sourceChanged`/Apply 作废旧结果）。Host 读服务在回执带 warning 时写一条 `weir/capability-read` 审计（方法、观察到的预设归属与 header 对照、live/prepared 来源、feed 数量、provider 状态原因，**不含技能名**），镜像到 `<cwd>/.weir/audit.jsonl`，供「已接受但不可核实」的现场定位。

**视觉语言**（2026-10-06 `capabilities-panel-visual-polish`，skip_specs 纯视觉）：面板与弹层共用一套按 frame/header/tabs/list/row/tag/footer/state 分区的样式表——分段控件标签栏、带图标搜索框（焦点环）、sticky 分组标题（含计数徽标）、按 scope 着色的来源标签（Weir 内置/user/project/custom 四个色系）、行项 hover/选中/键盘焦点三态、MCP 与预设的卡片分组、loading 骨架行、error/unsupported/degraded 完整空态（图标+标题+说明+动作）、底栏 diff 徽标与主按钮层级、破坏操作用警示条；全部 `--dsw-*` token + hex fallback，深浅主题安全，过渡仅 hover/选中 120-160ms，可交互元素统一 focus-visible 环（环只在键盘等需要可见焦点的输入方式下绘制，指针点击不留下外框，见上文「焦点呈现按输入方式区分」）。行为零变化：hook 数、钉死的子节点路径、动词契约、t() 单参 echo-guard 契约全部保持，单测只加不缩。

**给模型的移除通知**（12.4，[selection-notify.js](<../../plugins/weir-harness/src/capabilities/selection-notify.js>)）：Apply 被接受后净增减跨多次应用合并，在**下一次安全请求**时以完整 UserMessage（共享 helper）随该请求注入——绝不自行触发回合、不在 `session/event` 内同步 followup；来源标记为 `weir-selection-notify`（非 `user`），intent gate 与 continuation/intent 分类器按构造排除（共享 `isGenuineUserMessage` 只认 `source.kind === 'user'`）；英文 advisory 模板明确「已 handed off 的调用仍可能完成、历史中任何回合或调用不被撤回或抹除」；注入失败只 audit/warn，绝不影响已接受的提交；待注入的义务本身是**持久记录**（见下段），注入失败不会删除它。

**delta 基准是 CAS 覆写的那条持久记录**（apply-delta-durable-basis，2026-10-16 C4 修复；apply-basis-lock-hardening 收敛为锁内权威）：净增减由纯函数 `selectionDelta(basisSets, acceptedSets)` 计算——`basisSets` 是**提交本身读到的权威记录**：`store.commit`／`commitSync` 在同一把 unit 锁内完成 CAS，并把被覆写的 payload 作为 `committedOver` 返回（首写无记录时为属性存在、值为 `undefined`），提交路径与恢复路径（fence 在提交后丢失时 blocked 条目携带同一基准）都以它为准，不再是每进程为空的内存快照图，也不再是事务起始的无锁读取——那次读取只保留 fail-fast 校验与提前关闸：跨进程写入恰好落在它和 CAS 之间、且请求的 `expectedRevision` 等于新 revision 时，它会整整差一个 revision（通知少点名、被移除的受管 server 不再闸）。因此宿主重启后首次 Apply 的移除通知仍点名**每一个**被移除能力，重放已接受集合则保持静默（无伪 `Added:` 通知）。排空同责且分两段（D3）：提前关闸用事务起始读（尽早拒绝新调用），提交落地后、fence 仍持久时按 `committedOver` 补关差额集合（`committedOver.mcpServers` \ 本次选择 \ 已关集合），响应里的 `draining` 是两个 handle 快照的并集（按构造不相交），无移除时不出现该字段；补关只可能在提交落地后发生，因此永不可 abort。无法证明该记录的提交结果（仿冒或未来不实现该字段的 store）退回事务起始基准并把 `committed-over-unavailable` 写进响应的 `warnings`——绝不伪造全量 `Added:` 通知；补关本身抛错以 `drain-reconciliation-degraded` 报告，绝不把已落地的提交改判为拒绝。receipt 恢复同责：recovery `published` 结算运行与提交路径**同一个**同步发布段，恰好排队一次通知（被阻断事务从未到达提交段、结算只发生一次、notifier 净合并跨 Apply 收敛）；`not-committed` 与 `blocked` 结算不排队任何通知。已知边界（记录在案）：提交抛错（结果未知）的路径没有 committed-over 证明，只能保留事务起始基准——这是记录在案的限制，不是声称。

**待发通知是持久记录**（durable-pending-notice，2026-10-17）：模型侧通知的"欠着未投递"状态不再存在进程内存里，而是能力库里的一条独立单元 `{kind:'notice', sessionId}` → `sessions/<sessionId>/notice.json`（[selection-notify.js](<../../plugins/weir-harness/src/capabilities/selection-notify.js>) 的持久队列 + `store/paths.js` 的单元布局）：与其它单元同样的 record envelope、独立 revision、独立锁与 CAS，不改 `schemaVersion`、不写会话日志（冷读红线不触碰）。它**刻意不放进**已接受选择记录的 payload：那个 revision 是客户端的 CAS token（回执 → `expectedRevision` → 过期即 `revision-conflict`），投递记账若改它会凭空制造"另一个编辑器改了选择"的假冲突，而投递并不改任何能力。

**本会话的顺序**：`onAccepted` 调用异步 `queue`，在任何目录失效回调之前排定本次写入。`agent/pre-step` 等待此前已登记的写入结算，另一个会话不必等待。多次 Apply 通过 `mergeNetChanges` 合并为一条净变更，重启后仍能继续合并。相同请求的 `duplicate` 响应不再次排队，也不消费待发项。恢复只在回执修订、请求摘要和当前记录与待发布选择一致时发布；被更新选择取代的旧回执仍可查询，但结算为 `blocked`，不再发布旧权限或通知。

**投递和清理**：同一通知器按会话串行处理。投递还要在异步存储的通知锁内核对 revision，只有核对成功的请求才会把完整 UserMessage 加入消息列表，成功后才清空该版。锁不可用、请求在注入前取消、列表不可写或记录无法解码时不消费义务。版本冲突重读后最多重试一次。分开确认时，`clearDelivered` 必须携带投递时的通知 revision：只有当时已存在、方向相同且一直保留的名字才会被减掉。跨版本保留的名字在通知 payload 中带可选 `since`（首次出现的通知修订）；没有标记时按当前记录修订处理。因此即使同名项已删除又重新加入，旧确认也不能删掉它。

**等待上限和取消**：通知合并、投递、独立确认或异步查询各从入队起限 5 秒，包含前序任务、读写、锁等待和重试。取消排队或正在读取的请求会立即结束等待。卸载同步关闭入口，投递还会复核当前 Agent 和会话；过期后不再注入或交付新的通知写入。单个 JS 环境最多保留 16 项，同一存储根和会话最多 8 项。即使调用方已经返回，未结算的底层操作仍占名额，同目标后续写入与投递不能越过它。同一挂载、同一代的并行冷查询可共用一次读取；取消其中一个不撤销其他订阅。

**存储故障**：异步通知记录（含完整封装）限 256 KiB，异步锁记录限 16 KiB。特殊文件、符号链接、短读、超限、超时和繁忙均不证明没有待发项。此时请求可以继续，但不据此清除通知；`pending` 查询失败会拒绝而非返回空。只有当前锁所有者能在核对修订后注入，并在交付 `rename` 前再次核验锁和时效。已经交付的写入若迟迟未返回，审计标为 `unknown`，并使镜像失效；不自动重发，也不宣称写入已撤回。底层操作结算后再按权威记录核对。这里限制的是等待和占用，不能强行中止内核中已发出的磁盘操作。

**用户如何处理**：响应带 `accepted-notification-degraded` 表示**选择已经生效，但没有确认通知保存成功**。无需为补发通知再次 Apply；可在能力管理器核对已接受的选择。通知不赋予权限，也不会恢复已撤销的权限。损坏或未知版本的通知记录不会被自动修复。审计经 `weir/capability-notice` 事件报告结果、修订和增减计数，不含名字、路径或异常原文；此处只有会话 ID，没有 cwd，因此不写工作区审计镜像。

**边界**：选择和通知是两次独立提交。如果在选择落盘后、通知落盘前进程退出，通知可能缺失。已注入但清理失败时，本通知器在下一次写入或投递前先重试确认，避免重复注入；若在此期间更换实例或重启，未清除的通知可能重发。已投递只指加入了请求，不证明模型已读。每个通知器保留最多 64 个会话镜像和 64 个待确认项；待确认满时暂停新的注入，不丢弃旧确认。镜像失效后重新异步冷读；同步诊断 `hasPendingNotification` 只反映本地已知状态，不读盘。同一 JS 环境的其他挂载发布会使旧镜像失效，其他进程新写入的通知不保证在热会话即时可见。

**收敛语义（D-E）**：服务端精确性立即生效（任何调用以服务端校验为准）；宿主 `/` 菜单经 provider `invalidate()` + 5.2 的重发事件收敛（草稿 chip 可能短暂空白，侧栏预览与 transcript 中的 catalog 不刷新）；Badge/面板经 `ctx.remote.$on('agent-preset/selected')` 订阅收敛帧按 session ID 过滤刷新（订阅不可用时显示「refresh to sync」提示），Apply 被接受后经 apply 引擎的 `invalidate` 钩子重发该事件（曾长期未接线，2026-10-06 修复）；typert 注册为幂等且每次读取前自愈（fiber 重挂载竞态不再致命）。旧实现的 cwd 三级回退（`agent/created` 缓存 → 存活 agents → 持久化 header）只能定位路径，不能确定预设归属；新的静默读从同一宿主会话观察同时取当前预设投影与 cwd，冷会话也不靠创建 header 猜预设，读中切换则拒绝旧结果。

### 消费者

所有 Skill 可用性消费者共享同一份预设层视图（[consumer-view.js](<../../plugins/weir-harness/src/capabilities/consumer-view.js>)）：选择 provider 的每会话候选（已选 + 可用 + 调用权限旗标）就是唯一事实来源，消费者只按用途（`model`／`user`）与旗标取交集，不各自保留授权副本、不叠加过滤层。

- **模型目录、`skill` 工具、slash 候选与提交**：stock 消费者已经选择 provider（第 3、4 组）。
- **委派 `load_skills`**（7.2）：派发前整批一次性预检，任一未选或不可模型调用即**整批零 spawn**，监督组名在预检失败时不被注册，可立即重用；`maxDepth: 1` 与精选只读契约不变。当前预检通过模块内 `skillSelectionFor(ctx)` 取 provider，未注册跨 realm 的选择服务。该旧入口可能回退到进程最近一次挂载，不能用来证明准入归属。
- **意图门指针**（7.3）：Skill 指针与提醒在注入前过同一资格判定；被抑制时不注入替代文本、首次命中保持 unarmed（后续可用时仍注入完整初始指针）、不撤回历史注入，审计只记录「未注入 + 原因」；非 Skill 意图行为不变。

## 边界与失败语义

- 存储单元损坏、版本未知或撕裂（digest 不符）：fail closed，返回 `unreadable`，保留原文件等待人工处置，绝不自动覆盖或删除。
- 锁被存活 owner 持有、owner 身份无法确认（外主机）、锁文件不可读：提交返回 `locked` 及具体原因，不写任何字节。
- 回收被中断（`.recover` 残留）：单元保持锁定并显示手动恢复入口，不自动清除他人残留。
- 平台矩阵以外的平台（darwin/win32 之外）或 `profileContext` 缺失：所有单元 unsupported，零写入。
- Apply 冲突与并发：同 expected revision 的并发 Apply 恰一胜，败者得到 `revision-conflict`、receipt 不被确认，旧 authority 与草稿保留。
- 扫描路径注册表损坏／未知版本／撕裂／非法 payload／存储不支持：读为显式 `unavailable`（带 `error.code`），根解析与清单读取随之显式失败；零写入、零修复、零删除。
- 扫描路径输入被拒（空、相对、`~user`、不存在、非目录、不可读）：返回 `validation-failed` 与具体 code，客户端保留原输入且磁盘零写入。
- 扫描路径并发：同一 expected revision 的添加/移除恰一胜；败者得到 `revision-conflict` 并回带当前 `revision`/`paths`（当前状态不可读时为 `current-state-unavailable`），客户端只重读注册表、不合并输入。
- 扫描路径写已落地但提交后检查失败：回执保留 `saved:true` 与真实 `revision`/`paths`，状态为 `invalidation-failed`／`owner-changed`，绝不声称回滚；未落地时不得据此声称已保存。
- 扫描路径 durability 无法证明（包括 rename 后 fsync 与 settle-read 均失败）：返回 `indeterminate`、`saved:false` 与未知 `revision`/`paths`，同 Profile provider 仍尝试失效，客户端重读注册表 + 清单 + 回执；后验失效或归属检查失败不改变这一不确定语义。

## 测试

- 客户端回归：`client-capability-model.test.js` 覆盖同名草稿完整预检、字符串歧义/未知、精确替换与移除、身份/dirty/安全标签；`client-capability-manager.test.js` 覆盖双外壳、搜索隐藏、可访问告警、旧名称恢复按钮与 stale 回执，并钉住路径入口的结构位置：父组件 hooks 仍 `7/1`、header `children[1]` 仍是 MCP 页签、header `children[5]` 是 `SkillPathManager`（含注入的刷新回调）、弹层 `children[1]` 的旧 `addBlock` 槽位为 `null`、inventory 区域不含表单/路径行/浮层根；`client.test.js` 覆盖真实 Apply 命令包装的 `kind:'error'` JSON 解包与 chunk 内容绑定。完整客户端表面（`node --test plugins/weir-harness/test/client*.test.js`）合并后实测 369 例、43 个套件全绿，焦点路径用例 29/29；完整产品套件（`pnpm --filter weir-harness test`）3062 例、3061 通过、0 失败、1 例既有平台跳过；静态检查（`pnpm --filter weir-harness run check`）通过。紧凑呈现的真实 GUI 验收已完成（见上文「真实 GUI 证据」两条）；自动测试不构成持续的 GUI 回归保证，后续改动仍须重应用 bundle 后刷新页面观察。
- 客户端回归与真实 GUI（输入方式焦点）：`client-capability-manager.test.js` 从真实 header 控件与 Skill 行取得共享焦点处理器，用事件桩钉住键盘焦点绘制外框、指针焦点不绘制、先键盘聚焦后 pointer-down 清除既有外框、blur 仍清理，以及 checkbox 冒泡到非可聚焦 label 时仍按实际 `event.target` 保留行焦点；既有 hooks、DOM 索引、选中/hover 与布局断言保持不变。2026-11-05 在 macOS DSH 桌面端重应用 bundle（off/on 均 `applied`）并刷新后，逐一鼠标点击 Skills／MCP／Presets 与 folder：各视图与路径浮层正常打开，按钮均不再留下白色外框；Tab 与 Shift+Tab 在页签和 folder 上均显示清晰键盘焦点；先以键盘聚焦 folder 再用鼠标点击，旧外框在 pointer-down 即清除且浮层正常打开。继续以 Tab 进入首个 Skill checkbox，真实整行焦点外框保持可见；修复前的行级缺失基线为 `before-row-keyboard.png`，修复后为 `keyboard-skill-row-fixed.png`。其余基线 `before-presets-ring.png` 与修复后 `click-*.png`、`keyboard-*.png`、`pointer-after-keyboard.png` 均保存在本地过程材料 `.weir/qa-capability-toolbar-click-focus/`（逐条结果见同目录 `qa-matrix.md`）；收尾恢复 Skills 视图且无浮层、无按钮或行焦点外框。

- 单元测试：`plugins/weir-harness/test/capability-store.test.js`（18 例：路径解析与隔离、单元布局、fail-closed 解码、CAS 与幂等回执、committed 结果形状含 `committedOver`（首写为 `undefined`、其后为被覆写 payload）、锁获取／回收／手动恢复、平台桩零写入、win32 行真实提交、代次指针原子切换）。
- 通知复验：按[测试隔离说明](../contributing/testing.md)设置仓外短临时根，在仓库根运行 `node --test --test-concurrency=3 --test-timeout=18000 plugins/weir-harness/test/{selection-notify*,notice-store,apply-*,lifecycle-*,capability-store*,host-blocking}.test.js`。覆盖异步写入受阻时的另一会话、同会话下一请求、跨重启合并、同名项取消后重加、拒绝取消的读者、排队超时、交付前后暂停、锁被替换、挂载失效和超限文件；macOS 另有外部截止保护的真实无写者 FIFO。安装版隔离集成运行 `custom-skill-paths cold-session lifecycle-inheritance resume-incarnation`，核对真实 provider 失效、应用通知只出现一次且不含扫描路径、重启后的选择。
- 跨进程交错：`plugins/weir-harness/test/capability-store-process.test.js`（真实子进程：写入者在读与 CAS 之间落地时 `committedOver` 点名该进程的 payload）、`capability-store-sync.test.js`（sync 路径同一语义）。
- 多进程与故障注入：`plugins/weir-harness/test/capability-store-race.test.js`（真实子进程：两进程同 revision 恰一胜、两回收者竞争已死锁恰一个新 owner 且活锁零移除、SIGKILL 发布点循环只见完整旧/新记录）。
- 单元测试（Apply 事务）：`selection-draft.test.js`（dirty 语义）、`apply-engine.test.js`（六步 + 顺序断言 + 故障注入 + 通知语义/重启 delta 基准钉 + committed-over 交错基准与 `committed-over-unavailable` 退化 + `onAccepted` 第三参数与持久通知钉）、`selection-notify-durable.test.js`（见上）、、`apply-fence-recovery.test.js`（fence 恢复 / 幂等 / 静态红线 / 恢复路径通知恰好一次与静默边界 / fence 丢失后按 committed-over 基准恢复）、`apply-wiring.test.js`（生产引擎接线的审计发射钉：挂载面提交 Apply + 钩子装配 recovery-`published` 结算 + `agent/pre-step` 投递缝：注入恰一条 UserMessage 后清除、注入失败保留义务）、`content-refresh.test.js`（refresh×Apply 并发、移除后 refresh）、`skill-admission.test.js`（三条阻断路径 + 发布前拒绝）、`mcp-gate.test.js`（facade 生产资源门的 admit 拒绝与排空围栏：关闸后资源请求 `mcp-gate-closed`、A/B 会话隔离、abort() 重开）。
- 集成测试：`plugins/weir-test-harness` 的 `apply-transaction` 场景——Apply 后收敛、并发冲突恰一胜、响应丢失按原 request ID 取回、移除后旧引用显式 unavailable。
- 集成测试：`plugins/weir-test-harness` 的 `capstore` 场景——探针分别在宿主层与 isolated `cordis:group` 内读取 `profileContext` 并经真实 store 往返一条选择记录，证明预设 realm 结构内存储根可解析（任务 2.1）。
- 单元测试（库存与身份）：`skill-identity.test.js`、`skill-inventory.test.js`（含宿主 0.2.0-rc.2 解析器生成的兼容性 fixture 逐文件比对，宿主漂移即红；生成器 `test/helpers/generate-host-reference.js`）、`skill-selection-provider.test.js`（精确加载、冲突呈现、挂载不抛出、invalidate 反例与重入闸门）、`skill-office-adapter.test.js`、`skill-composition.test.js`（patch 静态检查）。
- 单元测试（跨工作区预设，`fix-capability-fork-and-preset-workspaces` 组 2）：`capabilities-command.test.js` 覆盖外地引用（唯一 Skill 项）、外地引用 + 本地同名 + 可解析余项一次 Apply、两个本地可解析同名项仍硬失败零写、未知引用与同工作区缺失 identity 仍硬失败、inventory 不完整或当前根集合不可解析时不得 skip、工作区路径别名（symlink 拼写）不被误判为外地，以及 `partitionUnresolvedSkills`／`workspaceProjectSkillRoots`／`isForeignProjectIdentity`／`canonicalPathKey` 的纯函数契约（证据闸、reason、顺序与重复保留、root 观测两种形状、win32 大小写折叠）；`client-capability-model.test.js` 覆盖「只有当前 parsed 身份参与 selected 冲突」、两个可解析身份仍冲突、未解析/unparsed 引用不参与；`client-capability-manager.test.js` 覆盖不可解析引用不禁用 Apply、草稿原样提交、回执 `skipped` 以警告 chip 呈现，以及两个真正可解析同名身份仍禁用 Apply（双外壳）。
- 单元测试（Fork 继承，`fix-capability-fork-and-preset-workspaces` 组 1）：`lifecycle-snapshot.test.js`（源只有 inherited 快照／源已解析初始快照／连续 Fork 两次捕获与冷读／源真实缺席不写空 inherited／自身 Apply 逐字保留／损坏与未知 schema 不回落／inherited revision 不进回执）、`lifecycle-preload.test.js`（按需异步载入 inherited 集与谱系、accepted 优先、任一单元损坏即 BLOCKED、内存优先、不支持的存储不授权）、`initial-selection.test.js`（revision-0 发布、默认值集合含 MCP、迟到发布不覆盖、库存不完整不发布、depth-0 fork 根初始化与子代理拒绝）、`mcp-gate.test.js`（冷 Fork 与连续 Fork 的准入集合与继承集合一致）、`capabilities-command.test.js`（冷 Fork 回执 `revision: 0`、首次 Apply 以 `expectedRevision: 0` 提交）。
- 集成测试：`plugins/weir-test-harness` 的 `lifecycle-inheritance` 场景通过真实网关 `session/fork` 连续分叉，核实无 `parentSession` 的已播种头、继承记录、首请求前的 Skill 目录、内存和冷读快照，以及 MCP 准入。双预设两种挂载顺序在创建会话前配置真实 MCP 默认服务，检验不经 Apply 的 revision 0 和后续变更的实际 RPC。
- 集成测试：`plugins/weir-test-harness` 的 `skill-composition` 场景族（OFF／LEAK／HOST／office 四组合）：只有 OFF 形态下未选 Skill 不出现在模型目录、`skill` 加载、预设内消费者与 slash 列表；未选 office Skill 被同名遮蔽；预设不进入 `broken`。
- 单元测试（自定义扫描路径注册表）：`plugins/weir-harness/test/skill-scan-path-registry.test.js`（独立 Profile 单元与缺席 revision 0、`~`/symlink/词法别名归一、非法/相对/缺失/非目录/不可读零写入、CAS 冲突与 `not-found`、消失或被文件、改指、悬空及循环链接替换后按原登记移除、拒绝跨链接折叠 `..`、损坏/未知/撕裂/非法 payload 拒绝改写、rename 前 I/O 失败保留旧记录、rename 落地后 fsync 与 settle-read 均失败时返回 `indeterminate` 且重读看见新记录、win32 home 展开与大小写折叠）；`skill-inventory.test.js` 覆盖组合根与注册表根合并后按规范键去重、注册表读失败显式失败根解析。
- 单元测试（路径 remote 通道）：`capability-skill-paths-remote.test.js`（6 例：精确归属 + CAS + 同 Profile 多 revision 全失效 + 零会话日志、损坏注册表读为值且写失败不回退、落地后失效失败保留 saved 事实并尝试每个同 Profile provider、真实 post-rename 故障下添加/移除均为 `indeterminate` 且 fresh read 已收敛、仅同 Profile 失效且后验失败不消除刷新语义、CAS 前归属变化阻断写入且不失效、落地后归属变化保留真实 revision/paths）、`capability-remote.test.js` / `capability-remote-registration.test.js`（六个读 + 四个写端点、旧代次恢复为全部十个端点）。
- 客户端回归（扫描路径）：`client-skill-paths.test.js`（17 例：双外壳默认视图无路径卡片/表单/路径行、工具栏按钮的本地化 aria/title 与 folder 图标、计数只在读成功时出现、打开时重读注册表且聚焦输入、浮层 fixed 几何与内部滚动；双外壳 Close/外部 pointerdown/Escape 零写入、回焦、未提交输入保留；双外壳窄视口几何夹取与 resize/外层 scroll 零写入关闭；loading/不可读不显示伪 0 且按钮仍可打开、打开后可见错误并禁用写入；双外壳添加忙碌时 Close/Escape/外部点击/resize/scroll 全忽略、成功后全量重读、脏身份草稿保留与新发现未选中、其他页签不出现入口；服务端拒绝保留输入且只重读注册表；duplicate 与 revision conflict 各自只重读注册表；双外壳移除确认点名精确路径、Cancel/Escape 零写入并回焦、Escape 分层交给确认面、落地后仅一次 CAS 移除；落地降级保留 saved 事实；不可读注册表禁用写入并在恢复后显示 0；字典键 en/zh 覆盖 29 个使用中的键）、`client-capability-model.test.js`（读写结果归一化、路径 revision 不进选择 CAS、路径刷新保留草稿 diff）、`client-channel-adapter.test.js`（`fetchSkillPaths`/`skillPathAdd`/`skillPathRemove` 走原始 RPC、无命令回退、组合根适配器绑定面板）。
- 集成测试：`plugins/weir-test-harness` 的 `custom-skill-paths` 场景 39 项检查——真实临时 Skill 目录、真实 gateway 读写、真实 accepted 记录与 stock `skill` 加载、durable 会话日志：添加只登记规范路径且回执逐字不变、清单出现未选中 custom 候选、显式 Select/Apply 后才可加载、移除后清单消失且加载拒绝、回执只加 `selection-unavailable` 警告不前进 revision、缺失 identity 的 Apply 报 `selected-identity-missing`、会话日志与模型请求都不携带该路径，且路径操作不追加任何命令/自定义事件。
