# 偏好与品味（Preferences & Taste）

> 以单一用户视角持续学习并应用你的工作偏好与品味：在常规对话与打断纠偏中自然沉淀，上游直接注入核心品味卡与子代理切片，低风险提问自动给出建议并配 3–10 秒动态阅读宽限卡，同时保留完整的人工编辑、版本回滚与跨设备同步导出/导入。

## 概述

传统「决策助手」要求用户预先建立多个本地助手、手工配置范围与授权开关，导致冷启动门槛高且只在提问时被动生效。**偏好与品味（Preferences & Taste）** 将整套体验收口为**单一用户视角**：不再有「多助手」概念，所有偏好统一沉淀在 profile 私有的本地 SQLite 库（Sync-ready v4 + 内置 FTS5，零外部 npm 依赖）中，并以**反事实四元组**（`when` / `prefer` / `over` / `because` + `exceptions`）表达可迁移的取舍理由。

整套能力由四层协同构成：
1. **统一存储与 Sync-ready 契约**（`weirTasteBroker` + `weirTasteRemote`）：严格区分可同步数据表与设备本地运行态表，所有可同步内容均携带 UUID、revision、tombstone ；工作区条目另有可携带的 `ownerId`，不是路径、仓库远端或本机注册 ID。
2. **上游注入与按需召回**：Tier 1 核心品味卡（`{{weir_taste_card}}`）在根会话内冻结，受条目数与 token 预算约束；会话中途的生效变化走消息尾部增量提醒，避免因偏好变动重写系统提示词前缀。委派子代理按类别/代理注入 `<User_Taste_Slice>` 切片；Tier 2 提供 `taste_recall` 按需召回，另有 `taste_remember` / `/remember` 用于显式记住。
3. **零成本触发与静默捕捉**：用确定性触发器扫描用户打断纠偏、显式偏好声明、多轮讨论定案、宽限卡推翻与实质性问答，在空闲防抖后调用无状态反事实 sidecar 提取偏好，经反噪音闸门与抑制指纹过滤后落库。
4. **轻量自动代答与宽限卡**：在安全基线放行的低风险、可逆提问上，由软推理评估器生成建议答案，并在回合层渲染 Host 权威的 **3–10 秒动态阅读宽限卡**（支持立即应用、停下改为无限时长人工决定、无人值守到期自动应用，以及事后认可/转正与事后纠正）。

## 用户可见行为

- **上游核心品味卡与子代理切片**：
  - 根会话系统提示词自动注入 `weir:taste`（`{{weir_taste_card}}`，order 620），按 `hot > auto`、`workspace > global`、`active > trial`、权重（`reinforcements + appliedCount`）排序并受条目数与 token 预算封顶；`warm` 条目不占热卡槽位。
  - 普通会话不等开库或扫描。首次组装用当时已确认的快照：库未就绪时基线为空，工作区尚不确定时只用全局，已有明确绑定无需等其他目录。就绪之后在下一次获准的步骤补一次实际变化，不唤醒空闲会话。后台暂时读不到不代表条目已删除。冷恢复不会删除历史中已有的偏好正文。
  - 第一次组装后，品味卡在本次根会话运行中逐字节保持不变；管理页编辑、其他会话写入、后台捕捉、同步导入和工作区改绑等若改变了当前热层，会在下一次获准的模型步骤末尾追加一条 `<system-reminder>`。提醒只列新增、更新和不再生效的偏好；仅修改 `warm` 条目或其他工作区的条目不会触发提醒。
  - 原生上下文压缩成功后，下一次系统提示词组装会以最新的完整品味卡重新建立基线并冻结，不重发已纳入新基线的变更。压缩失败不重置；冷恢复创建新的 `Session` 对象，首次组装时也会建立新基线。
  - 委派给子代理时，根品味卡自动抑制，改为按目标类别/代理注入裁剪后的 `<User_Taste_Slice>`（例如 `visual`/`artistry` 聚焦 `ui`/`general`，`finder`/`scholar` 聚焦 `communication`/`workflow` 且收紧上限），冷恢复（cold-resume）时从 SQLite `child_taste_slices` 原样重放。
- **按需召回与显式记住**：
  - `taste_recall({ query, category?, scope?, limit? })` 只检索工作区可见的 `active`/`trial` 偏好。`query: ""` 可用于列举，不会绕过分类、作用域与工作区限制。
  - 用户明确要求记住偏好时，根会话可调用 `taste_remember` 工具或直接执行 `/remember <preference>`（也支持直接传四元组 JSON），命中同指纹条目时更新而非重复创建；子代理禁止调用 `taste_remember` / `/remember`。
  - `taste_remember` 新建时省略 `categories` 默认 `general`；更新时省略则保留原分类，显式列表替换，`[]` 清空。`exceptions` 始终合并去重，传 `[]` 不删除已有例外。
  - 同一会话的 `taste_remember` 调用与结果已在模型历史中，因此不会再为该工具刚保存的同一条修订发提醒；尚未送达的其他变化不受影响。`/remember` 不记录命令输入（`recordInput: false`），若改变了 Tier 1，仍由下一步骤的增量提醒送达。
- **自然捕捉与轻量提醒**：
  - 确定性触发器识别 5 类信号：`user_interrupt_correction`（用户打断后纠偏）、`explicit_preference`（显式偏好语句）、`debate_settlement`（多轮推回后定案）、`grace_card_override`（宽限卡改选/事后纠正）、实质性 `question_answer`（过滤程序性/寒暄问答）。
  - 高置信度或强信号条目直接进入 `trial` 生效并推送轻量通知（侧边栏徽章 + 一键认可/编辑/撤回）；普通信号先进入 `candidate`，跨会话 `reinforcements >= 2` 自动转入 `trial`。
  - 若 sidecar 识别出更适合沉淀为仓库团队规范的结论，会生成 `suggest_repo_doc` 文档晋升建议，可在管理页查看或忽略。
- **轻量自动代答与 3–10 秒动态宽限卡**：
  - 命中 `ask_user_question` 时，先经确定性安全基线检查：`intent.kind === 'approval'`、`plan-review` 以及显式不可逆/破坏性/外部副作用/凭据提权类问题直接旁路，原生提问界面保持完全不受影响。
  - 通过安全基线且会话开启自动代答时，评估器输出 `propose` 或 `ask_user`；仅当返回 `propose` 且全部题目答案通过严格校验时，才在 `conversation.chat.node`（`weir-taste-card`，`groupTree: 'turn'`）展示宽限卡；否则静默交还原生提问。
  - 宽限卡时长按题量、选项与理由长度在 `[tasteGraceMinMs, tasteGraceMaxMs]`（默认 3–10 秒）间动态计算，带平滑倒计时进度条与两个显眼主动作：**「立即应用 (Ns)」** 与 **「停下，由我决定」**。
  - 点击「停下，由我决定」即进入无限时长的 `held` 人工表单（预填建议答案），点击「提交决定」才结算；若无人值守倒计时归零，则自动应用建议答案。
  - 应用后支持 **「认可」** / **「认可并转正」**（将引用的 `trial` 条目转为 `active`）与 **「事后纠正」**（向活跃会话注入纠正消息并触发 `grace_card_override`，把例外沉淀进 `exceptions`）。
- **独立双开关与会话级切换**：
  - 全局设置「偏好与品味」页提供两个相互独立、默认均开启的开关：`tasteLearningEnabled`（偏好学习、注入与召回）与 `tasteAutoAnswerDefault`（新根会话默认开启自动代答）。
  - 输入框下方（`conversation.composer.dock`）提供会话级开关 `weir-taste-auto-answer`，可随时为当前根会话单独开启或关闭自动代答，不影响其他会话或全局默认值。
  - 读取时显示「正在读取自动代答…」，不把未知状态显示成「关」。切换时保留已确认的值，收到保存回执后才改变开关。若提示「更改结果待核对」，点击只读回当前值，不会再次提交。
  - 从子会话切换时，开关作用于它所属的根会话。若两个子会话先后切换同一个根，较早发出的请求不会因为查找归属较慢而覆盖已经保存的新选择。归属查不清时不改设置。
- **「偏好与品味」管理页（左侧栏 + 主视图）**：
  - **分区读取**：启动后立即打开也可以切换页签或离开。偏好列表、工作区范围、通知、文档建议、抑制、代答记录分别到达；页签数字为「—」表示总数还不能确定，不等于没有记录。侧栏徽标不等待通知，切换会话先撤下旧数字。工作区列表尚未读到时不能按默认范围新建，但可浏览已读出的偏好。
  - **局部恢复**：「正在匹配工作区…」不影响已确认的关联。匹配完成会更新范围和核心卡，不清空搜索、不重置编辑草稿，也不会替你更换已选目标。若显示「工作区匹配暂不可用」，可在这里重试，不必重新导入。旧版偏好的检查在「数据与同步」中单独重试。保存后若刷新失败或结果待核对，请点「刷新」并对照记录，刷新不会重做保存或导入。
  - **提交后断连**：新建、编辑、处理建议、反馈或导入后没有收到回执，不代表更改失败。页面保留编辑草稿供对照，核对只采用提示出现后新发起的读取，不用先前在途的列表解锁提交。请先检查当前记录，再决定是否发起新的操作。服务明确拒绝时，按错误提示处理。
  - **范围与计数**：管理页默认显示全部工作区与全局偏好。页头说明当前会话使用的范围；「核心品味卡」与实际入选数／上限保持横排，悬停可看估算 token 用量。侧栏计数只含会话范围内的试运行、候选、未合并建议和文档建议。「通知」可展开、查看仍存在的事项或逐条关闭，关闭不等于审阅。
  - **查找与浏览**：四个视图各自保留本次打开期间的搜索词，匹配数不改变页签总数。生效中和待确认在宽屏预览首项，窄屏先显示列表。聚焦摘要后用 ↑↓ 移动，Enter 打开，窄屏返回时焦点回到原行；Tab 只经过当前行的操作。
  - **生效中**：搜索可叠加范围、「筛选」里的领域和层级，以及「只看试运行」。偏好和待确认候选卡片先列一行情境，再突出最多两行做法，归属显示在底部。仅在对照、理由或例外中命中时，另列带字段名的片段。条件可单独撤销或一键清空，不改变会话范围。琥珀色「试运行」表示已在所属范围生效，只列一次。点卡片末尾的对勾可直接「保留转正」，点铅笔可编辑。处理完最后一条，再点「只看试运行」即可退出。
  - **详情与编辑**：偏好、候选和修订快照在同一张卡内依次列出「适用情境 → 相较于 → 更偏好 → 背后理由」，四项左对齐，例外附在理由之后。试运行详情默认展示来源引文，可「保留转正」或确认「撤回并抑制」。普通偏好的来源、修订历史和文档建议默认收起；可切换「置顶核心 / 自动 / 按需」、展开使用明细、确认恢复旧版本。从卡片或详情进入编辑，展开「领域标签 · 调度层级」可调整分类和层级。手工编辑会锁定偏好，放弃修改前需确认。保存后若不再匹配，可点「查看」，原筛选不会自动清空。停用和永久删除在「更多」中，删除需确认。
  - **待确认**：未生效的候选、同一偏好的每项更新、每篇文档建议分别计数，一次展开一项。对照偏好来源，可采纳、编辑后采纳或确认忽略并抑制候选；更新可合并或忽略。文档可复制 Markdown、标为「已处理」，不会自动写文件。成功后焦点移到相邻事项的标题，取消或失败不前进。
  - **已停用与抑制**：可搜索停用偏好或抑制摘要，分别选择「重新启用」或「解除抑制」。
  - **代答记录**：每次代答独立成卡，多题在同一卡内逐题列出回答。卡内区分已应用与拟定回答，展开「依据」可看原因；已应用的回答可在卡底认可或事后纠正。点击引用可定位偏好，若临时放宽了条件可点「恢复筛选」；定位已停用项不会重新启用它。搜索只覆盖最近加载的记录（最多 100 条），包括问题、所示答案和依据。
  - **数据与同步**：页头打开原生对话框，导出 Markdown、JSON 完整备份（`weir-taste-backup`，含 canonical JSON SHA-256）或 JSONL 同步包（`weir-taste-op` v2；仍可导入 v1），可预览、复制或显式确认导入 JSONL。检测到旧版 `decision.db` 时也可从顶部提示进入该对话框；迁移只读原库、重复导入不创建重复条目。

## 工作区归属与换机

1. **添加本机工作区**：在 Harness 侧栏的「工作区」区域用添加工作区按钮选择文件夹。普通写作、资料和设计目录都可以，不需要 Git，也不会向目录写标记文件。
2. **给指定工作区建卡**：打开「偏好与品味 → 新建偏好」，在「生效范围」选择「全局」或一个具体工作区。从 A 的会话可直接给 B 建卡；不必打开 B 的会话。同名工作区在选择器中用本机路径区分。有当前工作区时只在**新建**时默认该工作区，没有会话时默认「全局」。编辑正文不改原归属，即使原偏好组尚未关联。需要移动单张卡片时，才改「生效范围」并保存。
3. **核对范围**：「生效中」列表和详情会显示卡片归属；「范围」可选全部、全局、指定工作区或待关联组。筛选只改变管理列表，不改变当前会话使用的偏好。页头显示会话使用的范围；「核心品味卡」计量和侧栏待处理徽标按会话范围计算，不按管理筛选计算。

### 迁移数据库：单向换机或升级前备份

退出旧端所有打开库的 Host，确认 SQLite 不再被使用后复制完整的 `taste.db` 和任何仍含提交数据的 `taste.db-wal`（成套同一时点；`-shm` 可重建），或用 SQLite 一致性备份。不要只复制仍在写入的主文件。默认目录是 `<profileContext.home>/weir/profiles/<profileContext.name>/taste/`，也可能由 `tasteStorePath` 指定。安装新版本并首次打开后，登记新目录并按下节恢复关联。

保留未升级的备份来回退：再次退出 Host，把 v4 整套文件另存，不搭配旧有 `-wal`/`-shm`，恢复升级前的同一套备份后再用旧版重启。旧版不能直接打开 v4。整库复制会同时保留 `device_id`，旧端应停用该副本；两端继续工作请用 JSONL。

### 交换 JSONL：两台设备继续工作

双方先升级，各用独立初始化的库。发送端用「数据与同步 → 导出同步变更包 (JSONL)」，接收端用「导入同步变更包 (JSONL)」选择文件或粘贴内容，再点「确认导入」。旧 v1 包可重复导入；新包使用 v2，旧版不能消费。JSONL 保留条目 ID 和当前修订号，不代替完整 SQLite 修订历史备份。工作区注册 ID、目录路径及本机关联均不随包传播；同一组可在两台设备分别关联不同的本机路径。

### 恢复或更改本机工作区关联

1. 登记新目录后，打开「偏好与品味 → 数据与同步 → 工作区关联」。这里会显示待关联的组数；「偏好组」列出名称和条目数。待关联组仍可管理，但不会在其他工作区生效。
2. 选中原来的「偏好组」，再选「本机工作区」，点「关联到本机工作区」。普通目录通常只需选一次，整组里仍生效的偏好从后续会话轮次开始使用，重启后关联保留。Git 仅在一个组与一个未占用工作区均唯一匹配时辅助恢复，永不合并同远端工作区。
3. 如果组从另一工作区移来，或目标已有关联，预览会列出哪些关联将解除。点「更改关联」才提交；「取消」保持原状。被替换的组会变为待关联，可再次关联。关联只改变本机对应关系，不改条目 ID、正文或修订，也不影响其他设备。

旧版若曾把同一 Git 远端的多个目录写成一组，就无法按原目录自动逐卡拆开。可以先关联整组，再通过编辑各张卡片的「生效范围」重新分配。

## 配置

偏好与品味共声明 9 个扁平设置键（`src/settings/sections.js`）：其中 8 个展示在全局设置的独立「偏好与品味」（`weir-taste`）分区（分 `tasteBasics` 基本设置与默认折叠的 `tasteAdvanced` 高级设置），`tasteStorePath` 为配置文件面键（`page: false`，不渲染在设置页）。除 `tasteStorePath` 外均为即时生效（volatile config）。

| 键 | 默认值 | 说明 |
|---|---|---|
| `tasteLearningEnabled` | `true` | 总开关：控制偏好捕捉、核心品味卡注入、子代理切片与 `taste_recall` 召回 |
| `tasteAutoAnswerDefault` | `true` | 新根会话是否默认开启自动代答（与学习开关相互独立） |
| `tasteSidecarChain` | `''` | 有序 sidecar 模型链 JSON（`[{ provider, model, reasoningEffort? }]`）；留空继承当前会话路由；在高级设置中以可视化 `TasteChainEditorField` 编辑 |
| `tasteHotMaxEntries` | `20` | 核心品味卡最大条目数（非负整数） |
| `tasteHotMaxTokens` | `800` | 核心品味卡近似 token 预算（按 `tokens * 4` 字符上限计算，非负整数） |
| `tasteGraceMinMs` | `3000` | 宽限卡最短阅读时长（毫秒，非负整数，须满足 `tasteGraceMinMs <= tasteGraceMaxMs`） |
| `tasteGraceMaxMs` | `10000` | 宽限卡最长阅读时长（毫秒，非负整数） |
| `tasteTimeoutMs` | `30000` | 单次 sidecar（捕捉或代答评估）调用硬超时（毫秒，正整数） |
| `tasteStorePath` | `''` | 配置文件面键（`page: false`，**需重启**）：本地品味数据库的绝对目录路径；留空使用 profile 私有存储 `<profile>/taste/taste.db` |

## 设计细节

- **服务与 RPC 架构**：
  - Host 侧由 `weirTasteBroker`（`src/taste/broker.js`）持有异步存储句柄、根会话的 Tier 1 基线、捕捉调度器（`TasteCaptureScheduler`）、通知流（`TasteNotificationFeed`）与宽限卡协调器（`GraceCardCoordinator`）。
  - 浏览器侧通过 `weirTasteRemote`（`src/taste/remote.js`，命名空间 `weirTaste`）暴露 JSON RPC 方法（含支持取消信号的长轮询 `waitForCase`），由 4 个专用客户端 chunk（`client.taste-model.js`、`client.taste-page.js`、`client.taste-card.js`、`client.taste-toggle.js`）及共享设计系统 `client.weir-ui.js` 消费。
- **两项就绪状态**：`weirTaste/readiness({})` 只读内存，返回 `{ storage, matching }`。每项包含 `state`（`idle` / `loading` / `ready` / `unavailable`）、`generation` 和 `retryable`。`weirTaste/retry({part, generation})` 只启动当前可重试代次的准备，返回同形状态；重复请求不会重放导入或其他用户写入。没有现有库的被动预热不会建库。导入成功仅表示本地事务已提交，自动关联可能仍在进行。
- **客户端读取窗口**：进入管理页就发起实际读取，不等待 `idle` 自行变化；空闲的匹配可按当前代次启动。每次管理请求客户端最多等待 6.5 秒；准备中每隔 500 毫秒回查状态，最多追加 12 次，整轮限 6.5 秒。仍在准备但不允许重试时，点击重试只重新查看状态。页面隐藏停止分区刷新与回查，再次可见重新读取。取消客户端等待不会撤销已交给宿主的写入。侧栏仍保留可见时每 30 秒的常规更新，管理页不靠它完成首屏。
- **执行边界**：开库、版本检查、WAL、迁移、中断代答恢复、FTS、导入导出、反馈与切片由后台单写进程执行。写事务在提交前向 Host 复核；交付后失联会报告 `UNKNOWN`，冲突操作在权威读回前返回 `PENDING`。应刷新核对当前记录，不能据此认定已回滚。后台不可用时不切回宿主同步读写，也不拿默认库替代自定义目录。大同步包分帧传输，完整校验后才在同一事务合并；传输中断不把前缀作为有效包。
- **大库读取**：管理页不加筛选时仍返回完整列表。后台在一次读事务内取得有序结果，按每批最多 1 MiB、整次行数据最多 32 MiB 分帧传递；各批共用同一任务和截止时间。超限或中断会明确报错，不把部分结果当作完整列表。子代理切片在后台按当时的工作区绑定筛选，只传回限长正文。已打开的库读取失败后，重试存储只复核快照，不重新执行启动恢复。
- **会话连续性**：新根会话先捕获当时的代答默认值，再后台补缺；已保存的手动开关优先。代答缺证据时交还原生提问，不事后补答。普通捕捉按会话合并，最多保留 64 个待扫描会话、每次取最近 512 个事件；提炼失败不推进水位，成功后证据和水位在同一事务提交。新子代只有切片已保存才使用；不可用时省略切片，不放宽工具、车道或授权检查，冷恢复不重新计算。
- **按需读取历史**：代答记录按根会话和工作区复用查找结果，冷读、追溯、路径检查和相应存储操作共用 5 秒预算，不影响其他列表读取。每次挂载最多 4 个底层会话查询，同一运行环境最多 8 个，同一查询最多 32 个订阅。超时后调用方不再等待，未结束的宿主查询仍占用名额；已退出的挂载或被替换的会话实例不能凭旧的查询结果提交。
- **Sync-ready SQLite v4 与数据分层**（`src/taste/store/schema.js`）：
  - **可同步权威表**：`taste_entries`、`taste_revisions`、`taste_suppressions` 保留 UUID、`origin_device_id`、`revision`、`created_at`/`updated_at`/`deleted_at`（tombstone 软删）。条目、修订与抑制通过 `owner_id` 引用 `taste_owners`；可携带组只存 ID、显示名与可选 Git 提示，**严禁包含任何本机绝对路径**（`assertNoLocalPaths` 在导出与同步导入时强制拦截）。
  - **派生索引与设备本地表**：`taste_fts`（FTS5 `unicode61` 全文索引）、`workspace_bindings`（可携带组 ↔ 本机工作区注册 ID 与精确规范路径，一对一）、`taste_evidence`（会话摘录与 seq 区间）、`session_auto_answer`（会话级开关）、`capture_cursors`（每会话捕捉水位线）、`auto_answer_cases`（代答记录与宽限卡状态机）、`child_taste_slices`（子代理切片冷恢复表）、`taste_doc_suggestions`（仓库文档晋升建议）。
- **反事实四元组与 Prompt Cache 稳定**：
  - 每条偏好包含 `when` / `prefer` / `over` / `because`、`exceptions`、`categories`、`scope`（`global` / `workspace`）、`tier`（`hot` / `auto` / `warm`）、`status`（`candidate` / `trial` / `active` / `disabled` / `rejected`）与 `user_locked`。
  - `selectTasteCardSnapshot`（`src/taste/injection/prompt.js`）返回正文与按 `entryId` 索引的渲染行；正文和尾部提醒都转义条目文字中的 `<`、`>`、`{{`，不翻译偏好原文。
  - Broker 用 `WeakMap` 按 `Session` 对象身份保存冻结正文和已送达快照。`agent/pre-step` 先等待下游允许进入步骤，再比较有效 owner、`storeVersion`、学习开关及预算；这些值无变化则跳过渲染，渲染行无变化则静默更新快照。有效变化通过 `userTextMessage(..., 'weir-taste-delta')` 追加到步骤末尾，宿主记录为原生 `user/message`；拒绝或已取消的步骤不消耗待发变化。仅无 `error` 字段的根会话 `compaction/end` 清除冻结和送达基线。
  - `overview().hotCard` 复用 Tier 1 的同一套选择和截断，返回实际装载条数、其中手动置顶数、条目上限与估算 token 占用。无有效绑定时徽标计数与核心卡只使用全局条目；管理列表单独按 profile 读取；关闭学习后装载为零。没有有效预算快照时不渲染容量条，客户端不代填默认值。
  - 子代理切片由 `renderChildTasteSlice`（`src/taste/injection/slice.js`）按目标类别/代理过滤并写入 `child_taste_slices`，审计事件 `weir/delegate/spawn` 仅记录不透明的 `tasteSliceId`，冷恢复时按 ID 回填，绝不将偏好正文写入 `.weir/audit.jsonl`。
- **捕捉流水线与反噪音防线**（`src/taste/capture/`）：
  - `triggers.js` 仅扫描 `delegationDepth < 1` 且 `seq > last_seq` 的根会话事件，剥离代码块并过滤寒暄/程序性短语；`capture_cursors` 持久化水位线，配合空闲防抖避免高频触发。
  - `extractor.js` 以 `taste-extract-contract/1` 调用无状态 sidecar（不传 tools、不设 temperature，输出上限 1800 tokens），支持 `create` / `reinforce` / `refine` / `suggest_repo_doc` / `noop`。
  - 写入前执行三道防线：① `isDegenerateCounterfactual` 拒绝空字段、`prefer === over` 或垃圾 `over`（如 `do nothing` / `写差代码`）；② `matchesSuppression` 按精确指纹与字符/词组 Jaccard 相似度（`>= 0.65`）拦截已被用户拒绝的偏好；③ 对 `user_locked = 1` 的条目永不直接覆盖，改为追加到 `pending_suggestions_json` 待用户审阅。
- **自动代答与宽限卡状态机**（`src/taste/auto-answer/`）：
  - `safety.js` 的确定性基线优先拦截 `approval`、`plan-review` 与显式高风险操作正则（`force push`、`git reset --hard`、`rm -rf`、`drop table`、`production deploy`、`npm publish`、凭据/提权等），同时刻意不误拦常规架构、设计或配置权衡。
  - `evaluator.js` 使用 `taste-answer-contract/1`，组合热卡条目 + 基于题干/选项关键词的 FTS5 召回（`retrieveRelevantTaste`）与最近 2 轮脱敏对话摘要（`buildRecentSummary`），要求输出严格 JSON 且覆盖全部题目与合法选项标签。
  - `grace-card.js`（`GraceCardCoordinator`）是宽限卡的唯一权威状态机（`grace_countdown` → `held` / `applied` / `cancelled` / `interrupted`），定时器与 deadline 均由 Host 维护。
  - **卡片观察与作答分开计时**：每次远程 `waitForCase` 最多等 4 秒，包含先订阅再读取记录和补全引用的时间。到期只撤下本次观察，返回 `{ idle: true }`；页面保留手动草稿和倒计时，稍后按最后收到的 `updatedAt` 续订（尚未建卡时为 `-1`）。两次观察之间提交的变化会在下次读取时显示，旧回包不能覆盖新记录。已结束且没有代答记录的原生提问不再订阅。
  - **中断与恢复**：桌面更新暂拒请求或连接中断、没有服务回执时，页面只重试观察读取，间隔从 250 毫秒逐次翻倍，最长 4 秒，不重放提交或其他写入。收到终态、服务关闭（`null`）、取消（`WAIT_ABORTED`）或明确的服务错误时停止；切换提问或卸载也会撤销旧观察和等待中的重试。
- **跨设备同步合并与文件权限**（`src/taste/store/sync.js`、`src/taste/store/export.js`）：
  - JSONL 同步包（`weir-taste-op` v2）每行附带该操作引用的组描述 `owners: [{ownerId, name, gitHint}]`；即使增量只含抑制或补丁引用早期组也能独立导入。组描述不参与条目版本比较。JSON 完整备份（`weir-taste-backup` v2）另有顶层 `owners` 目录及原有 SHA-256；该 JSON 用于备份/检查，不是导入入口。Markdown 依组分节，同名组显示 ID 以区分。JSONL 导入采用确定性合并：比较 `(revision, updatedAt, originDeviceId)`；尊重 `user_locked`（远端自动更新不覆盖本地用户锁定内容）、对 `exceptions` 取并集、正确传播 `deletedAt` tombstone，单包上限 32 MiB。
  - 导出文件写入存储目录下的 `exports/`，使用临时文件 + 原子重命名，POSIX 上强制目录 `0700`、文件 `0600`。
- **冷读审计安全**（`src/shared/audit.js`）：
  - 所有偏好审计统一经 `weir/taste/*` 写入 `.weir/audit.jsonl`，仅记录动作、状态枚举、ID 与计数，**零偏好正文、零本机路径、零 `session.append` 自定义事件**（严格遵守 AGENTS.md §3.6）。

### Host 范围与管理 RPC

运行时只读**全局 + 当前会话的有效 owner**。先核对根会话的工作区成员关系，再匹配规范化后的精确目录（不会向上查找 Git 根）；未绑定或没有有效工作区时，只读全局，`taste_recall` 若限定 `scope: 'workspace'` 则返回空列表。没有 `workspaceRegistry` 的 headless 会话也按精确目录解析：读取不会创建 owner 或本机关联；首次成功保存工作区偏好时，关联与条目在同一事务中建立，条目不会降为全局。该目录以后登记为工作区时可接续原关联。

DSH 0.4 的工作区可包含多个目录。Weir 通过 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 取得主目录，关联仍同时核对本机工作区 ID 和精确路径，不把其他目录当作授权依据。多个工作区共用一个主目录时，已确认的成员可继续使用匹配的关联；仅凭目录无法判断归属时，不选择列表第一项，不把未确认的工作区写入改为全局。先让主目录可唯一识别，再检查或确认关联。更换主目录不会自动把旧偏好转给其他工作区。

自动关联先核对现有绑定和历史路径。只有某个尚未有效绑定的组有唯一的 Git 提示（含旧版仓库标识）时，才为匹配读取 Git 元数据。已经被其他组占用的目录也参与重名检查，避免误认重复克隆。工作区真实路径和 Git 元数据在独立只读进程探测，整轮 5 秒、每个 Git 目标 500 毫秒，执行超时的目标退避 60 秒；手动重试不能跳过退避。探测不持有偏好写事务；写回前重新核对工作区、组和绑定，避免覆盖手动调整。

普通目录确认没有 `.git` 时，不影响其他工作区匹配。如果任一工作区不可访问，或 Git 元数据读取失败、指向循环、不是普通文件（例如命名管道）、单文件超过 2 MiB，本轮不新增 Git 自动关联。已确认的绑定继续生效。有归属争议的目录不能自动另建一组，也不改为全局保存。旧库升级时如果无法判断旧标识的来源，保留偏好组，不把读取失败当作路径绑定；可在目录恢复后重新匹配，或手动关联。

`runtime-visibility.js` 为核心品味卡、召回、新子代理切片、捕捉候选与抑制、代答检索和引用提供同一只读视图，按 ID 读取也不能越过归属或显示已删除条目。状态、类别、层级和预算仍由各调用方筛选：捕捉可以印证可见的 `candidate`，实时注入和代答只使用 `active` / `trial`，历史代答仍可显示未删除且归属可见的已停用引用。新子代理切片以实际父会话为准：即使 `cwd` 的别名已指向另一工作区，也优先采用父会话仍有效的工作区成员关系；目标类别或代理只决定条目分类与预算，不改变归属。已有的子代理切片不重新筛选，冷恢复按保存时的文本原样重放。

绑定变化影响后续读取，但读取范围不授予写入权限。捕捉在串行写事务内复核目标及 owner；推理期间归属改变时不把旧结果写入新旧任一组。自动代答在推理后以及宽限卡应用前重新核对有效 owner 和实时引用；若失效，未应用的自动建议中断并让原生提问接管。管理查询及显式选择的编辑目标独立于会话的可见范围。

客户端调用 `connection.rpc.call('/api', 'weirTaste/<method>', {args:{args: payload}})`，依次解开网关和插件两层结果信封 `{ok:true,value}` / `{ok:false,error:{code,message}}`。管理读取和卡片读写不要求会话：

| 方法 | `payload` 与返回值 |
|---|---|
| `overview` | `{sessionId?}`；返回 `workspace:null\|{workspaceId,ownerId,title}`（前两者可为 `null`）、`counts`、`hotCard`、`decayHints`、`storeVersion`、`tasteLearningEnabled`、`tasteAutoAnswerDefault`。只按该会话的运行时范围统计。 |
| `listWorkspaces` | `{sessionId?}` → `{workspaces:[{workspaceId,title,path,ownerId}],owners:[{ownerId,name,entryCount,workspaceId}],defaultTarget}`；`null` 表示目标未关联或组没有有效注册，`entryCount` 不含墓碑。`path` 仅供本机选择/预览。 |
| `listEntries`, `listSuppressions`, `listDocSuggestions` | `{ownerId?, ...各方法原有的非会话筛选}`；省略 `ownerId` 查整个 profile，显式 `null` 只查全局，给 ID 只查该组。管理筛选不读 `sessionId`。条目、修订快照、抑制及文档建议均返回 `ownerId`（全局为 `null`）。 |
| `createEntry`, `updateEntry` | 新建 `{entry,target?,sessionId?}`，编辑 `{entryId,patch,expectedRevision?,adopt?,target?}`。`target` 只能是 `{scope:'global'}` 或 `{scope:'workspace',workspaceId}`；新建省略时按会话默认，编辑省略时保持原组。显式修改范围必须传当前 `expectedRevision`，修改卡片并记录一次修订。 |
| `previewWorkspaceBinding`, `bindWorkspace` | 预览 `{ownerId,workspaceId}`，提交 `{ownerId,workspaceId,confirmation?}`。两者均返回 `{owner,workspace,previousWorkspace,displacedOwner,requiresConfirmation,confirmation}`，组与工作区对象同 `listWorkspaces`；没有前一工作区或被替换组时对应项为 `null`。预览不写入；移动或替换须回传匹配的 `confirmation`，过期或缺失返回 `BINDING_CONFIRMATION_REQUIRED`，重新预览即可。取消不调用提交。 |

旧 SQLite 的 `repo_key` 在 v3→v4 事务中成为原组的 `ownerId`，新组使用随机 UUID，两者共用同一个身份契约。迁移从条目、抑制、现存绑定、不可变修订及待审补丁提取归属；旧修订的底层原始快照只在读取、备份、回滚时翻译。v1 JSONL 同样只在导入入口转换。新写格式不包含旧字段。Git 提示为既有规范化远端的摘要，不存 URL、凭据或本地路径 remote。

## 边界与失败语义

- **本地开发链接**：如果通过 `link:` 加载插件，DSH 在显示面板前就可能需要访问链接目标。目标位于受保护的目录或离线卷时，系统授权或文件访问可能拖慢插件加载。此时应先[核对实际加载位置](../contributing/development.md#1-环境上下文)，把加载插件、读取技能和匹配工作区分开排查。
- **学习开关关闭（`tasteLearningEnabled = false`）**：新的 Tier 1 基线为空，已冻结的品味卡不会被就地清空；下一次获准的步骤会收到停用提醒，指示模型不再应用此前偏好。重新开启时，尾部提醒恢复当前选中的偏好。关闭期间新子代理切片为空，`taste_recall` 停用，捕捉调度器立即取消且不发起 sidecar 调用；已存数据保留且管理页仍可读写。
- **代答关闭或评估失败**：会话开关为关、安全基线命中、sidecar 超时/不可用/输出非法/截断，或评估器返回 `ask_user` 时，Hook 不拦截，原生 `ask_user_question` 流程保持完全不变。
- **重启与中断恢复**：打开数据库时，未结算的 `grace_countdown`/`held` 记录自动恢复为 `interrupted` 并记一条 `recover` 审计，绝不会在重启后自动变成已应用答案；运行中会话中止时宽限卡标记 `cancelled`。
- **路径与体积保护**：任何可同步表、Markdown 导出、JSON 备份或 JSONL 同步包若检出本机绝对路径，立即以 `LOCAL_PATH_FORBIDDEN` 拒绝；导出与同步导入超过 32 MiB 以 `EXPORT_TOO_LARGE` / `INVALID_SYNC_OPS` 拒绝。
- **并发与锁保护**：`user_locked` 条目在自动捕捉与同步合并中均受保护；宽限卡状态转换经原子守卫校验，冲突返回 `CASE_CONFLICT`，不产生重复应用或双结算。

## 测试

- **单元测试**（`plugins/weir-harness/test/taste/`，Host 与客户端测试）：
  - 存储与契约：`store.test.js`（FTS5、tombstone、revision 回滚）、`store-owner-migration.test.js`（真实 v1/v2/v3 SQLite 升级、失败回滚与重开）、`sync-owner.test.js`（已发行 v1 行、独立旧库互导、只含抑制的增量）、`sync-export.test.js`（Markdown/JSON 备份/JSONL 同步确定性合并、路径拦截、0700/0600 原子写）、`migration.test.js`（旧版 `decision.db` 只读探测与导入）。
  - 注入与工具：`injection.test.js`（热层排序/预算、逐会话冻结、增量格式与投递、拒绝/取消、工具去重与命令投递、压缩重建基线、子代理切片、显式召回与保存）。
  - 捕捉流水线：`capture-triggers.test.js`（5 类触发器、代码剥离、程序性过滤）、`capture-extractor.test.js`（反事实退化门、抑制指纹、`user_locked` 待审建议、`suggest_repo_doc`）。
  - 自动代答与宽限卡：`auto-answer-safety.test.js`（安全基线命中与非误拦矩阵）、`auto-answer-evaluator.test.js`（FTS 召回、严格答案校验）、`auto-answer-grace.test.js`（动态时长、立即应用/held/到期/取消/事后纠正）。
  - Broker 与客户端：`broker-remote.test.js`、`client-taste-model.test.js`、`client-taste-page.test.js`、`client-taste-card.test.js`、`client-taste-toggle.test.js`。
  - 分区交互回归：从仓库根按[测试隔离要求](../contributing/testing.md)执行 `node --test plugins/weir-harness/test/{client.test.js,taste/client-taste*.test.js}`。挂载客户端组件，使用临时 SQLite 与真实远程服务，在 RPC 边界控制延迟与故障；检查冷打开、订阅合并和释放、切换、超时与迟到响应、按代次重试、回执丢失、双语键盘与窄屏下的内容和焦点。该层不验证真实浏览器绘制。
- **工作区 Host 回归**：`workspace-ownership.test.js` 使用真实 SQLite 验证全局、A、B、未绑定会话的读范围（包括按 ID 取条目与抑制），并核对管理三态、实际捕捉与代答的 sidecar 请求、推理中改绑、headless 首写、历史引用与冻结子代理切片。`workspace-installed.test.js` 在已安装 Electron 的 Node 模式验证真实工作区注册表与 Typert RPC，并通过实际 spawn adapter 验证父会话登记在 A、`cwd` 别名改指 B 时，新子代理只保存全局与 A 的偏好；再次改指并重开 SQLite 后，冷恢复仍按原文重放。测试用合成会话和子代理激活夹具，不加载用户 profile：

  ```sh
  ELECTRON_RUN_AS_NODE=1 WEIR_TASTE_HOST_INSTALL="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh" \
    "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test plugins/weir-harness/test/taste/workspace-installed.test.js
  ```

- **Headless 集成测试**（`plugins/weir-test-harness/`）：`taste-injection`、`taste-capture`、`taste-auto-answer` 三个端到端场景。
  - `taste-injection` 核对首次启动中每个根会话模型步骤的系统提示词摘要、原始日志仅有一条初始 `system/message`、同会话工具保存不产生重复提醒、无自定义 Weir 会话事件，以及测试装置明确等待准备后的冷恢复热卡。生产创建监听不等待；`background.test.js` 覆盖首次冻结空基线、实际锁竞争、自定义目录和失败恢复。`node plugins/weir-harness/scripts/replay-taste-startup.js` 用独立临时目录和外部截止复核子进程开库挂起、慢盘、FIFO 和零 Git 探测。
- **隔离 Desktop GUI 验收用例（非通过记录）**（`plugins/weir-test-harness/spikes/taste/`）：`phase1-gui.mjs` 至 `phase3-gui.mjs` 分别运行设置与偏好生命周期、试运行与待确认、真实会话宽限卡与代答历史。`uiux-visual.mjs` 在中英、明暗、360／768／1440 CSS px、100%／200% 的组合下验证生效列表和同步对话框，用真实 SQLite 预置溢出列表，不使用模拟 DOM。视觉测试在车道 `.weir/taste-panel-uiux-desktop/desktop-*/` 保留 `checks.json`、带绝对路径的 `screenshots.json`、运行时错误与进程清理记录；三期流程则分别写到 `.weir/taste-phase{1,2,3}-desktop/desktop-*/`。窄屏验证收起宿主侧栏后的面板；200% 由 Chromium 视觉视口缩放测试，不等同于 OS 辅助功能缩放。
- **可迁移工作区 Desktop 验收**：在隔离车道将 `git archive 2bcbc458` 解包到 `.weir/` 下的独立目录，写入 `git rev-parse 2bcbc458` 的完整结果到该目录的 `.taste-archive-commit`。从车道根使用安装版捆绑 Node 24 运行 `node plugins/weir-test-harness/spikes/taste/portable-workspaces.mjs --legacy /绝对路径/旧版归档 --product /绝对路径/当前车道`。装置用真实 v3 Desktop 导出文件并关闭数据库，再通过两个独立 v4 profile 验证迁移、待关联、关联一次、重启和实际模型请求。所有写操作经过 Desktop 界面；SQLite 仅供读取证据。`.weir/taste-portable-desktop/run-*/` 保存 `outcome.json`、请求、SQLite 身份/修订快照、截图和进程清理记录。CDP 驱动系统下拉控件的 DOM 选择和 change 事件，Tab、Enter、Esc 与文件选择使用键盘/CDP；不验证 macOS 下拉菜单自身的绘制。
