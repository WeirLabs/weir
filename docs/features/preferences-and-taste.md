# 偏好与品味（Preferences & Taste）

> 以单一用户视角持续学习并应用你的工作偏好与品味：在常规对话与打断纠偏中自然沉淀，上游直接注入核心品味卡与子代理切片，低风险提问自动给出建议并配 3–10 秒动态阅读宽限卡，同时保留完整的人工编辑、版本回滚与跨设备同步导出/导入。

## 概述

传统「决策助手」要求用户预先建立多个本地助手、手工配置范围与授权开关，导致冷启动门槛高且只在提问时被动生效。**偏好与品味（Preferences & Taste）** 将整套体验收口为**单一用户视角**：不再有「多助手」概念，所有偏好统一沉淀在 profile 私有的本地 SQLite 库（Sync-ready v3 + 内置 FTS5，零外部 npm 依赖）中，并以**反事实四元组**（`when` / `prefer` / `over` / `because` + `exceptions`）表达可迁移的取舍理由。

整套能力由四层协同构成：
1. **统一存储与 Sync-ready 契约**（`weirTasteBroker` + `weirTasteRemote`）：严格区分可同步数据表与设备本地运行态表，所有可同步内容均携带 UUID、revision、tombstone 与规范化 `repo_key`，禁止写入本机绝对路径。
2. **上游注入与按需召回**：Tier 1 核心品味卡（`{{weir_taste_card}}`）按 `storeVersion` 缓存以维持 Prompt Cache 稳定，受条目数与 token 预算约束；委派子代理按类别/代理注入 `<User_Taste_Slice>` 切片；Tier 2 提供 `taste_recall` 按需召回与 `taste_remember` / `/remember` 显式记住。
3. **零成本触发与静默捕捉**：用确定性触发器扫描用户打断纠偏、显式偏好声明、多轮讨论定案、宽限卡推翻与实质性问答，在空闲防抖后调用无状态反事实 sidecar 提取偏好，经反噪音闸门与抑制指纹过滤后落库。
4. **轻量自动代答与宽限卡**：在安全基线放行的低风险、可逆提问上，由软推理评估器生成建议答案，并在回合层渲染 Host 权威的 **3–10 秒动态阅读宽限卡**（支持立即应用、停下改为无限时长人工决定、无人值守到期自动应用，以及事后认可/转正与事后纠正）。

## 用户可见行为

- **上游核心品味卡与子代理切片**：
  - 根会话系统提示词自动注入 `weir:taste`（`{{weir_taste_card}}`，order 620），按 `hot > auto`、`workspace > global`、`active > trial`、权重（`reinforcements + appliedCount`）排序并受条目数与 token 预算封顶；`warm` 条目不占热卡槽位。
  - 委派给子代理时，根品味卡自动抑制，改为按目标类别/代理注入裁剪后的 `<User_Taste_Slice>`（例如 `visual`/`artistry` 聚焦 `ui`/`general`，`finder`/`scholar` 聚焦 `communication`/`workflow` 且收紧上限），冷恢复（cold-resume）时从 SQLite `child_taste_slices` 原样重放。
- **按需召回与显式记住**：
  - 模型可调用只读并发安全的 `taste_recall({ query, category?, scope?, limit? })` 检索工作区可见的 `active`/`trial` 偏好。
  - 用户明确要求记住偏好时，根会话可调用 `taste_remember` 工具或直接执行 `/remember <preference>`（也支持直接传四元组 JSON），命中同指纹条目时更新而非重复创建；子代理禁止调用 `taste_remember` / `/remember`。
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
- **「偏好与品味」管理页（左侧栏 + 主视图）**：
  - **生效中**：顶部把试运行条目集中到独立提醒条，可直接保留转正、编辑或经确认撤回并抑制。作用域、搜索、领域与层级可组合筛选；无匹配时可一键清空，不与空库混为一谈。
  - **详情**：对照呈现「偏好做法」与合理替代方案，独立展示情境、理由、例外与使用次数。三态分段按钮一步切换置顶、自动或按需；若条目移出当前筛选，页面播报并把焦点还给搜索框。来源摘录默认可读；修订历史、回滚和文档建议通过内联抽屉访问。手工编辑自动加锁，永久删除需确认。
  - **待确认、已停用与抑制、代答记录**：候选与已锁定建议附原话摘录；停用项可恢复或删除，抑制可解除。代答记录区分已应用与拟定答案，单题题干只呈现一次，支持认可与纠正。点击引用的偏好会定位并聚焦对应条目；已停用的偏好直接在「已停用与抑制」中查看，不会恢复该偏好。
  - **数据与同步**：页头打开原生对话框，导出 Markdown、JSON 完整备份（`weir-taste-backup`，含 canonical JSON SHA-256）或 JSONL 同步包（`weir-taste-op` v1），可预览、复制或显式确认导入 JSONL。检测到旧版 `decision.db` 时也可从顶部提示进入该对话框；迁移只读原库、重复导入不创建重复条目。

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
  - Host 侧由 `weirTasteBroker`（`src/taste/broker.js`）持有 SQLite 连接、核心品味卡缓存、捕捉调度器（`TasteCaptureScheduler`）、通知流（`TasteNotificationFeed`）与宽限卡协调器（`GraceCardCoordinator`）。
  - 浏览器侧通过 `weirTasteRemote`（`src/taste/remote.js`，命名空间 `weirTaste`）暴露 35 个 JSON RPC 方法（含支持取消信号的长轮询 `waitForCase`），由 4 个专用客户端 chunk（`client.taste-model.js`、`client.taste-page.js`、`client.taste-card.js`、`client.taste-toggle.js`）及共享设计系统 `client.weir-ui.js` 消费。
- **Sync-ready SQLite v3 与数据分层**（`src/taste/store/schema.js`）：
  - **可同步权威表**：`taste_entries`、`taste_revisions`、`taste_suppressions`。全部使用 UUID 主键、`origin_device_id`、`revision`、`created_at`/`updated_at`/`deleted_at`（tombstone 软删），工作区范围条目只存规范化 `repo_key` 与 `repo_label`，**严禁包含任何本机绝对路径**（`assertNoLocalPaths` 在导出与同步导入时强制拦截）。
  - **派生索引与设备本地表**：`taste_fts`（FTS5 `unicode61` 全文索引）、`workspace_bindings`（本地路径 ↔ `repo_key` 映射）、`taste_evidence`（会话摘录与 seq 区间）、`session_auto_answer`（会话级开关）、`capture_cursors`（每会话捕捉水位线）、`auto_answer_cases`（代答记录与宽限卡状态机）、`child_taste_slices`（子代理切片冷恢复表）、`taste_doc_suggestions`（仓库文档晋升建议）。
- **反事实四元组与 Prompt Cache 稳定**：
  - 每条偏好包含 `when` / `prefer` / `over` / `because`、`exceptions`、`categories`、`scope`（`global` / `workspace`）、`tier`（`hot` / `auto` / `warm`）、`status`（`candidate` / `trial` / `active` / `disabled` / `rejected`）与 `user_locked`。
  - `renderTasteCard`（`src/taste/injection/prompt.js`）按 `storeVersion` 缓存渲染文本，未发生写入时逐字节不变，保护宿主 Prompt Cache；文本中对 `<`、`>`、`{{` 做转义以防模板/标签注入。
  - `overview().hotCard` 复用 Tier 1 的同一套选择和截断，返回实际装载条数、其中手动置顶数、条目上限与估算 token 占用。无工作区时列表仍可看各仓库条目，但核心卡只装载全局条目；关闭学习后装载为零。没有有效预算快照时不渲染容量条，客户端不代填默认值。
  - 子代理切片由 `renderChildTasteSlice`（`src/taste/injection/slice.js`）按目标类别/代理过滤并写入 `child_taste_slices`，审计事件 `weir/delegate/spawn` 仅记录不透明的 `tasteSliceId`，冷恢复时按 ID 回填，绝不将偏好正文写入 `.weir/audit.jsonl`。
- **捕捉流水线与反噪音防线**（`src/taste/capture/`）：
  - `triggers.js` 仅扫描 `delegationDepth < 1` 且 `seq > last_seq` 的根会话事件，剥离代码块并过滤寒暄/程序性短语；`capture_cursors` 持久化水位线，配合空闲防抖避免高频触发。
  - `extractor.js` 以 `taste-extract-contract/1` 调用无状态 sidecar（不传 tools、不设 temperature，输出上限 1800 tokens），支持 `create` / `reinforce` / `refine` / `suggest_repo_doc` / `noop`。
  - 写入前执行三道防线：① `isDegenerateCounterfactual` 拒绝空字段、`prefer === over` 或垃圾 `over`（如 `do nothing` / `写差代码`）；② `matchesSuppression` 按精确指纹与字符/词组 Jaccard 相似度（`>= 0.65`）拦截已被用户拒绝的偏好；③ 对 `user_locked = 1` 的条目永不直接覆盖，改为追加到 `pending_suggestions_json` 待用户审阅。
- **自动代答与宽限卡状态机**（`src/taste/auto-answer/`）：
  - `safety.js` 的确定性基线优先拦截 `approval`、`plan-review` 与显式高风险操作正则（`force push`、`git reset --hard`、`rm -rf`、`drop table`、`production deploy`、`npm publish`、凭据/提权等），同时刻意不误拦常规架构、设计或配置权衡。
  - `evaluator.js` 使用 `taste-answer-contract/1`，组合热卡条目 + 基于题干/选项关键词的 FTS5 召回（`retrieveRelevantTaste`）与最近 2 轮脱敏对话摘要（`buildRecentSummary`），要求输出严格 JSON 且覆盖全部题目与合法选项标签。
  - `grace-card.js`（`GraceCardCoordinator`）是宽限卡的唯一权威状态机（`grace_countdown` → `held` / `applied` / `cancelled` / `interrupted`），定时器与 deadline 均由 Host 维护；`waitForCase` 支持 `afterUpdatedAt` 无竞态等待与 `AbortSignal` 取消。
- **跨设备同步合并与文件权限**（`src/taste/store/sync.js`、`src/taste/store/export.js`）：
  - JSONL 同步日志（`weir-taste-op` v1）导入采用确定性合并：比较 `(revision, updatedAt, originDeviceId)`；尊重 `user_locked`（远端自动更新不覆盖本地用户锁定内容）、对 `exceptions` 取并集、正确传播 `deletedAt` tombstone，单包上限 32 MiB。
  - 导出文件写入存储目录下的 `exports/`，使用临时文件 + 原子重命名，POSIX 上强制目录 `0700`、文件 `0600`。
- **冷读审计安全**（`src/shared/audit.js`）：
  - 所有偏好审计统一经 `weir/taste/*` 写入 `.weir/audit.jsonl`，仅记录动作、状态枚举、ID 与计数，**零偏好正文、零本机路径、零 `session.append` 自定义事件**（严格遵守 AGENTS.md §3.6）。

## 边界与失败语义

- **学习开关关闭（`tasteLearningEnabled = false`）**：核心品味卡渲染为空、子代理切片为空、捕捉调度器立即取消且不发起 sidecar 调用；已存数据保留且管理页仍可读写。
- **代答关闭或评估失败**：会话开关为关、安全基线命中、sidecar 超时/不可用/输出非法/截断，或评估器返回 `ask_user` 时，Hook 不拦截，原生 `ask_user_question` 流程保持完全不变。
- **重启与中断恢复**：打开数据库时，未结算的 `grace_countdown`/`held` 记录自动恢复为 `interrupted` 并记一条 `recover` 审计，绝不会在重启后自动变成已应用答案；运行中会话中止时宽限卡标记 `cancelled`。
- **路径与体积保护**：任何可同步表、Markdown 导出、JSON 备份或 JSONL 同步包若检出本机绝对路径，立即以 `LOCAL_PATH_FORBIDDEN` 拒绝；导出与同步导入超过 32 MiB 以 `EXPORT_TOO_LARGE` / `INVALID_SYNC_OPS` 拒绝。
- **并发与锁保护**：`user_locked` 条目在自动捕捉与同步合并中均受保护；宽限卡状态转换经原子守卫校验，冲突返回 `CASE_CONFLICT`，不产生重复应用或双结算。

## 测试

- **单元测试**（`plugins/weir-harness/test/taste/`，共 14 个测试文件）：
  - 存储与契约：`store.test.js`（v1→v3 迁移、FTS5、tombstone、revision 回滚）、`sync-export.test.js`（Markdown/JSON 备份/JSONL 同步确定性合并、路径拦截、0700/0600 原子写）、`migration.test.js`（旧版 `decision.db` 只读探测与导入）。
  - 注入与工具：`injection.test.js`（核心品味卡排序/预算/缓存、子代理切片、`taste_recall` / `taste_remember` / `/remember`）。
  - 捕捉流水线：`capture-triggers.test.js`（5 类触发器、代码剥离、程序性过滤）、`capture-extractor.test.js`（反事实退化门、抑制指纹、`user_locked` 待审建议、`suggest_repo_doc`）。
  - 自动代答与宽限卡：`auto-answer-safety.test.js`（安全基线命中与非误拦矩阵）、`auto-answer-evaluator.test.js`（FTS 召回、严格答案校验）、`auto-answer-grace.test.js`（动态时长、立即应用/held/到期/取消/事后纠正）。
  - Broker 与客户端：`broker-remote.test.js`、`client-taste-model.test.js`、`client-taste-page.test.js`、`client-taste-card.test.js`、`client-taste-toggle.test.js`。
- **Headless 集成测试**（`plugins/weir-test-harness/`）：`taste-injection`、`taste-capture`、`taste-auto-answer` 三个端到端场景。
- **隔离 Desktop GUI 验收**（`plugins/weir-test-harness/spikes/taste/`）：`phase1-gui.mjs` 至 `phase3-gui.mjs` 分别运行设置与偏好生命周期、试运行与待确认、真实会话宽限卡与代答历史。`uiux-visual.mjs` 在中英、明暗、360／768／1440 CSS px、100%／200% 的组合下验证生效列表和同步对话框，用真实 SQLite 预置溢出列表，不使用模拟 DOM。视觉测试在车道 `.weir/taste-panel-uiux-desktop/desktop-*/` 保留 `checks.json`、带绝对路径的 `screenshots.json`、运行时错误与进程清理记录；三期流程则分别写到 `.weir/taste-phase{1,2,3}-desktop/desktop-*/`。窄屏验证收起宿主侧栏后的面板；200% 由 Chromium 视觉视口缩放测试，不等同于 OS 辅助功能缩放。
