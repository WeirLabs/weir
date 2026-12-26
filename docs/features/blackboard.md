# 会话黑板（Session Blackboard）

> 会话内 Agent 协作的结构化知识交换所：子 Agent 的昂贵发现以可寻址、可仲裁、可计量的条目沉淀在板上，会话内全员复用，用户一键发起策展、把有价值的条目晋升进持久文档。

## 概述

子 Agent 不具备全局视野，无法判断一条信息值不值得缓存——缓存判定式（查找成本 × 查询频率 > 维护成本 × 漂移率）的四个变量里它只看得见"查找成本"。此前的出路是子 Agent 把发现写进结算报告的散文里，由父 Agent 读后人工 triage：父 Agent 上下文是全系统最贵的资源，且"查询频率"对谁都不可见。Retro 实证：单个工作会话 87 次工具调用中 48 次在重复勘探同一运行时布局（21 个包被重新发现）。

黑板把这个判断问题改造成基础设施问题：**发现即写**（子 Agent 只观测代价，不做全局判断）、**按需读取**（list 摘要层 + read 正文层）、**仲裁写入**（申请→一次性令牌→TTL→超时释放→通知等待者，与 Edit Lock 同构）、**用量可计量**（read/subscribe 计数提供复用证据）、**晋升归用户**（用户在面板发起评估并逐项裁决）。

黑板按**持久根 Session ID** 独立保存；同一个 Session 重启或重装 Weir 后恢复，不同 Session 不共享。它是两层缓存架构中的 L1（会话内 staging + 横向共享），持久文档（`docs/spikes.md`、runtime map、AGENTS.md 指针）是 L2；L1→L2 的门只有一扇，钥匙只在用户手里。

## 用户可见行为

- **同一会话可恢复**：重启 DSH 或卸载重装 Weir 后，重新打开同一个持久 Session，正文、摘要、读/订阅计数、取代关系与晋升只读标记继续存在。新建另一个 Session 不是恢复旧黑板。

- **Fork 会话带上黑板快照**：通过 GUI 的「Fork」或 `session/fork` 创建新会话时，黑板以源会话持久根黑板的一次性快照开局，复制条目、`supersedes`、read/subscribe 计数与晋升只读标记，不复制写入权令牌、订阅或晋升工具的武装状态。快照之后两块板独立，互不传播修改。不经宿主 fork 通道创建或无法捕获来源的 seeded 会话按普通空板开局。

- **黑板面板**：从右栏向导或[会话面板 › Weir › 黑板](session-status.md)打开。列表显示 key、类型和摘要，支持按类型分组/过滤；搜索与 `blackboard_list` 使用相同的多词匹配规则。面板区分「黑板为空」和「没有匹配的条目」。点击条目查看正文与读/订阅计数；被取代的条目在列表中以弱化样式和徽标标出，详情中的关联 key 可点击跳转到新结论或旧基线。新建与编辑时可在 `Supersedes` 字段填写旧条目的 key，用逗号或空白分隔。面板在提交前检查 key 格式和自指；目标是否存在、是否成环由宿主校验。
- **慢读取与重试**：页面可见时默认每 10 秒刷新列表。同一网关下，指向同一根会话的可见面板共用当轮列表，包括手动刷新与轮询。若观察者已全部离开或超时，或写操作返回后需要核对，则等旧请求结束再合并补读。同一键的写入权申请也只发一次，包括争用时每 5 秒一次的检查；令牌不转交其他面板。等待 10 秒未收到答复时在面板内提示，已读列表保留并标为旧结果，可重试或离开。页面隐藏、卸载或切换会话会停止观察，恢复可见后补读列表，不自动恢复旧申请。同一页面隐藏再显示不清空筛选和草稿。换键或取消后，迟到的申请不能触发保存，也不能给新条目显示持权；已在服务端授出的写入权仍服从原会话和有效期。
- **保存或删除已送达时**：离开面板不代表撤销。回执缺失时显示待确认，不自动重交；同键请求仍在途时不能再提交。失联后用新发起的列表读取核对现状，原草稿保留供比对，请重新打开条目核对正文后再操作。列表不证明历史提交结果。晋升请求失联后，列表不能证明主 Agent 收到了请求，本次客户端不再重投。
- **精选只读子代理**（`finder`、`scholar`、`advisor`）可以对同一根会话的黑板调用 `blackboard_list` 和 `blackboard_read`。它们不获得申请写入权、写入、删除或晋升工具；需要写入的发现放在交付报告中，由有权限的会话处理。读取保留既有计量语义。
- **子 Agent 会话页显示父会话黑板**：在子 Agent（委派会话）的会话页打开黑板面板时，面板先把浏览会话 id 交给 `resolve` 解析出**会话根**，再绑定根会话的黑板——子 Agent 回合间或结束后，网关的 agent lookup 会拒绝 subagent 身份的会话（`owned by subagent routing`，此前面板显示「黑板不可用」），resolve 以裸 JSON 参数绕开该 lookup。绑定根黑板时列表顶部显示一条 muted 提示条「正在显示父会话的黑板。」；resolve 失败（桥缺失、通道不可用等）时回退浏览会话自身，保持原有行为。
- **会话面板快捷行**：显示本会话状态快照中的条目数，空板只显示名称，未知时标明未知。点整行打开或聚焦右栏 `weir-blackboard`，空板也能直达并创建首条；无匹配右栏时只读。计数不拉正文、不计使用次数、不申请写入权、不触发晋升；保存或删除成功后刷新摘要，不为计数启动独立轮询。
- **页签图标**：黑板页签在向导胶囊与标签 chip 两层都显示专属图标（矩形板 + 列表线的 16×16 stroke glyph，`currentColor`），chip 为「图标 + 标题」。
- **用户操作等价于 Agent**：创建、更新、删除条目都必须先申请该键的写入权，无写入权时操作被拒并给出提示；持有写入权时面板显示剩余有效时间。用户没有绕过仲裁的后门。
- **占用订阅**：申请一个正被占用的键时自动订阅其状态，解锁或删除时收到状态更新。
- **晋升评估按钮**：黑板有未晋升条目时，可点「Evaluate for promotion」向主 Agent 投递评估请求。主 Agent 跳过已晋升的条目，对已被取代的条目默认建议丢弃。用户逐项裁决后，主 Agent 将获准晋升的条目写入目标文档并标记；板上副本保留引用与用量计数，显示晋升徽标及去向，但不可再编辑或删除。
- **Agent 侧（可观察）**：子 Agent 发现昂贵/意外知识时自动写板；后续 Agent 经 list/search/read 复用已有条目，不再重复勘探。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `blackboard.writeTokenTtlMinutes` | `60` | 写入权超时（分钟），超时自动释放并通知订阅者；设置键 `blackboardWriteTokenTtlMinutes` 为**配置文件面键**（`FIELDS` 的 `page: false`，schema/校验不变）：不在任何设置页渲染，只能改配置文件（生效时机不变），见 [settings-page.md](settings-page.md) |
| `blackboard.maxEntriesPerAgent` | （待定） | 单 Agent 写入配额，防黑板变垃圾桶；实施切片中定稿 |

（配置均为 volatile config，在线编辑、无需重挂载。）

## 设计细节

### 定位：两层缓存架构的 L1

```
子 Agent ──发现即写──▶ L1 黑板（根 Session 级持久、会话内全员共享）
                            │
用户点击晋升按钮 → 主 Agent 评估 ──┬── 丢弃（噪音）
                                   ├── 留在板上（会话内还有读者）
                                   └── 晋升 ──▶ L2 持久文档（spikes.md / runtime map / AGENTS.md 指针）
```

信息拓扑不变：子 Agent 是传感器（供证词：查找成本 + 意外度），用户是策展人（供全局判断）。黑板没有改变谁有全局视野，它把需要全局视野的决策压缩到最便宜的形式（摘要列表 + 用量读数），并把决策权完整交给用户。

### 条目结构

每个条目包含以下字段：

- **key**：1–160 个 ASCII 字符，以字母或数字开头，后续还可用 `. _ - /`，不含空格。键是标识符，不承载分类语义。
- **entryType**：封闭枚举，schema 级强制（object-rooted JSON Schema `enum`，严格供应商校验不合规直接拒绝——约定靠祈祷，枚举靠机制）：

| 值 | 判别线（不相交） |
|---|---|
| `map`（索引） | 什么在哪里：模块/包 → 职责映射、布局理由、入口点 |
| `contract`（硬约束） | 什么成立：验证过的硬约束与不变量（带版本戳与证据） |
| `deadend`（已否决方案） | 什么不通：被排除的看似合理方案（重发现成本最高的一类） |
| `wiring`（隐藏耦合） | 改了 A 必须动 B：不存在于任何单文件里的隐藏依赖 |
| `recipe`（操作流程） | 怎么操作：昂贵的多步操作配方 |
| `why`（设计缘由） | 当初为何如此：代码只展示 what，rationale 不重查即永久丢失 |

- **summary**：非空白摘要，去掉首尾空白后最多 500 个 UTF-16 码元。建议用一两句话说明发现、代价和复验办法。
- **content**：非空白正文（证据、脚本、输出全文），保留原文，只在 read 时返回。参数校验失败不会消耗已有写令牌。
- **计数**：read/subscribe 次数随条目累积，是晋升评估的排序依据。**只有 Agent 工具的读取计数**；用户在面板查看条目属审计行为，不计数。
- **`supersedes`**（可选）：当前条目取代的已有条目的 key 数组。`supersededBy` 是 list/read 时派生的反向关系，指向所有声明取代当前条目的存活条目，按 key 字典序排列；没有有效关联时省略对应字段。

### 工具面

模型可见的工具（描述模板一律英文，纪律见 AGENTS.md §3.7）：

- `blackboard_list`：按 key + entryType + summary 列出条目，支持精确的 `entryType` 过滤。`query` 忽略首尾及多余空白，按空白拆词；每个词都必须出现在同一条目的 key 或摘要中，不区分大小写，不要求词项相邻或按输入顺序出现。例如 `writer layout` 可匹配 key `writer.key`、摘要含 `runtime layout` 的条目。只有全板没有条目才返回 `The board is empty.`；筛选无命中时报告生效的筛选条件、全板总数，并提示放宽或移除筛选；部分命中时附 `Showing <matched> of <total> entries.`。先 list 缩小范围，再 read 正文。
- `blackboard_read`：`keys` 为非空数组，整批验键后才增加读取计数；格式合法但不存在的键仍列入 `missing`。`blackboard_list` 传 `query: ""` 不限制关键词，仍保留类型筛选。
- `blackboard_apply`：申请目标键写入权。写入权一次性、带 TTL（默认 60 分钟，可配）；键被占用时申请失败并**自动订阅**该条目，解锁/删除时收到状态更新。
- `blackboard_write` / `blackboard_delete`：创建、更新、删除均须持有目标键的有效写入权，否则显式失败。创建即对新键先取得写入权。
- `blackboard_mark_promoted`：仅向已武装的根会话主 Agent 提供，用于在获准晋升的条目落盘后记录去向。

只有已晋升的条目才在工具文本中显示去向：`blackboard_list` 的条目行附 `[promoted -> <destination>]`，`blackboard_read` 在标题后显示 `Promoted: <destination>`。有效的取代关系也会出现在工具文本中：列表行附 `[supersedes: <keys>]` 或 `[superseded by: <keys>]`；读取时在正文前显示 `Supersedes: <keys>` 或 `Note: superseded by <keys>.`。

### Agent 契约（注入模板的纪律）

- **写入触发器**（满足其一才写）：代价（发现花了多次调用或一次实验）、意外（与先验/文档相矛盾）、死路（排除了看似合理的方案）、不可逆（丢失后须重做实验而非重跑命令）。豁免：一条便宜命令能重查出来的不写。
- **search-before-create 硬流程**：写入前必须先 list 搜索近似键；仲裁能串行化写入但不能去重，键名漂移靠流程封堵。
- **黑板承载知识，不承载指令**：协调信号、进度汇报、任务派发走 steer/followup，黑板不是消息队列。
- **晋升工具按会话武装**：用户点击晋升评估按钮之前，任何 Agent 的系统提示、注入模板和模型工具清单都不暴露晋升；`blackboard_mark_promoted` 不可见、不可执行。点击获受理后，DSH 的动态 `when` 门控仅对当前根会话的主 Agent 开放该工具，执行入口再次检查权限。武装保持到根会话的主 Agent 销毁或宿主进程重启，不随单轮评估结束而清除；其他未武装的根会话与所有委派子 Agent 始终不可见、不可执行。

### 晋升流程（用户发起）

主 Agent 列出全板、跳过已晋升条目，并按 read/subscribe 计数排序给出建议与理由（`docs/spikes.md` / runtime map / AGENTS.md 指针 / `discard`）。若条目带有 `supersededBy`，默认建议 `discard`，优先评估新结论。建议不会修改或删除条目：用户逐项裁决，主 Agent 只将获准晋升的内容落盘，再调用 `blackboard_mark_promoted` 标记去向。

### 保留历史并取代旧结论

当新发现需要取代历史基线或修正已晋升的结论，可写入新条目，例如为 `acceptance-b` 提供 `supersedes: ['baseline-a']`。只需拥有写入条目的权限，不需要申请旧条目的写入权：它即使已晋升只读或正被其他 Agent 锁定，也可以被取代；原条目内容、权限与晋升标记不变。

写入时校验每个目标 key 的格式与存在性，去重并按字典序排序，拒绝自指及环路。更新时显式提供 `supersedes` 会整体替换旧列表，传 `[]` 清空，省略则保留仍存在的目标。取代关系不阻止合法删除：删除旧条目后，list/read 会忽略不存在的目标，无须回写其他条目；原有写入权和晋升只读规则仍适用。

### 面板数据通道

面板的 list/read/apply/write/delete 走**插件自有 typert remote 服务**（`src/capabilities/capability-remote.js` 先例：宿主 typert gateway + 手写 wire schema，客户端 `ctx.remote.<ns>.*` 直调，读操作零会话日志），与 Agent 工具共享同一仲裁内核；不经 commands 通道（`execute()` 无条件落日志且硬编码 user 来源）。

第 8 个 wire 方法 `resolve`：**无 scope、无 agent lookup**——浏览会话 id 以裸 JSON `agentId` 传输，返回 `{ sessionId }`（会话根 id）。面板在任何 lookup 门控动词之前先调 resolve 绑定根黑板；网桥的 `rootOf` 沿 parentSession 链上行（活体 sessions 注册表优先、后台 `boardInspect` 持久头兜底），走到 `delegationDepth` 为 0 的根为止。depth 0 的 fork 是自己的根。断链、无 parent、环路或超过 8 跳时降级为已知最深祖先，不猜测跨会话的根。resolve 只解析 id、不读板内容，七个板动词仍全部走 agent lookup。

**桥接槽的多挂载所有权（stack-restore）**：preset registry 在 profile 加载时急切挂载 `weir` 与 `weir-creative` 两个预设，两个 blackboard 插件实例永久共存并都喂入 `src/blackboard/remote.js` 的模块级桥接——双挂载是稳态而非边缘情况。桥接槽是**存活喂入栈**：面板 remote 调用由最新存活喂入的 faces 服务；任一挂载 dispose 只移除自己的喂入，若移除的恰是服务中喂入则恢复上一个存活喂入；同一喂入的重复 dispose 幂等无操作。仅当不存在任何存活喂入时，remote 方法才以 `bridge-absent` 显式失败、面板才显示黑板不可用——「非 Weir 预设或桥未挂载」的文案语义由此始终为真。服务权切换不触碰内核与持久状态（条目、read/subscribe 计数、晋升标记、未过期写入权令牌跨切换原样可见可用），因为内核与持久层本就不是 per-mount（运行时全局注册表按 profile home 共享、引用计数）。当前两个预设的 faces 等价（同一全局内核、同一 host-plane sessions/agents/sessionQuery、同一设置行），由哪个存活挂载服务对用户不可见；faces 一旦按预设分化，该等价前提失效，须重新评估按预设键控路由（keyed-faces）或 domains.js 式引用计数共享 faces 的终态方案。兄弟桥 `capability-remote.js` 语义不同：capability 读按会话投影预设分发，其喂入按 `readPresetId` 键控、同预设重叠显式 `owner-ambiguous` 拒读（c5dec75），与本栈式所有权是两个域各自的正确语义。

### 持久文件、冷恢复与版本迁移

黑板不在工作区 `.weir/`，也不在 Weir 安装目录。它位于 DSH home 的根 Session 日志目录，文件名是**当前规范日志完整 basename + `_bb`**，例如：

```text
<DSH_HOME>/sessions/<workspace-slug>/<root-session-id>/
  session.v4.jsonl.zstd
  session.v4.jsonl.zstd_bb
  session.lock                 # 仅 DSH 管理；Weir 不修改/占用
  weir-blackboard.writer       # Weir 进程 authority 身份，不含键令牌
  weir-blackboard.lock         # Weir 的短事务锁
```

根 Agent 创建监听同步返回，不等待黑板。创建和晚挂载 catch-up 在后台等待 `ctx.sessions.flush(session)` 的持久化参与，再校验真实日志头的 id/cwd，幂等建立空板。首次工具/面板访问依序进入同一个 ensure 路径，首次 pre-step 不保证已有旁置。同一挂载对同一 Agent 的并发创建通知合并。持久化 stat/flush 共享 5 秒准备窗口，销毁时终止等待，不把晚到结果用于新实例；不代表已经发出的 flush 已撤销。逻辑 Session 未物化、不存在合法日志、缺少 profile 服务或 flush 失败时不创建孤儿旁板、不回退内存假成功。观察到日志缺失后不会仅凭缓存重建 Session 目录。

安全定位扫描已存在目录，拒绝路径穿越、symlink、外来所有权、错根 ID/cwd、歧义目录或相同日志版本的双物理编码。遵循宿主最高规范版本选择；日志从 v4→v5 或压缩名变化时，在同一根目录固定 Weir 锁下迁移已校验快照，先持久发布相同内容，再清除匹配的旧 `_bb`，之后才允许新变更。多个不一致候选、损坏内容和未知黑板 schema 都明确报错、保留原件，不猜赢家。

[后台探测](../contributing/background.md)只开放 `boardInspect` 和 `boardCount` 两个黑板操作。输入仅 `{sessionId}`，辅助进程从 Host 提供的 profile home 推导 `sessions` 根；双端检查投影字段、会话 ID、版本与日志名，Host 重建规范路径、核对文件和目录身份及已知 cwd。状态只在当前根已就绪后读计数，探测限 1 秒，不迁移、不创建、不计使用、不取写权。无法确认或还在播种时计数未知，不报告零。

- `sessions` 最多扫描 4096 项，每个候选目录 1024 项。普通和多帧 zstd 均以 4 KiB 分块，要求 256 KiB 内出现首个 LF，严格解码首行 UTF-8；压缩输入限 512 KiB，窗口最大 8 MiB，找到首行或达到输出限额即停止解压并关闭流。只验证头部，不替代宿主完整日志校验。Host 不解压日志，探测失败没有整读回退。
- 旁置单件不超过 4 MiB，每次核对最多 16 个候选、合计 8 MiB；锁与 writer 各限 4 KiB。超限拒绝，不截断，不用空板替换。持久格式与旧版一致。

旁置 schema 独立于 DSH 日志版本。`schemaVersion: 1` 保存根 ID、全局 revision 和完整条目：key/type/summary/content、readCount/subscribeCount、createdAt/updatedAt、entry revision、晋升去向和时间，以及非空的 `supersedes`。缺少 `supersedes` 的既有版本 1 文件无需迁移即可读取；`supersededBy` 按存活条目实时派生，不写入文件。键令牌、timer、活跃订阅和晋升工具的武装状态均不持久化、不恢复。

### Fork 播种（fork blackboard seeding）

fork 是自己的板根（不继承源板），但它的板不从空板开局：`resolveDurableRoot` 在 depth-0 分支首次解析某个 fork 时（先于首次 ensure 物化空旁置）调用 `storage.seedFork(id, sourceId, cwd)`，从源会话的持久根板播种一次性快照。触发时机即 fork 创建：黑板插件的 `agent/created` → `ensureRoot` → `boardOf` → `lifecycle.run` → `resolveDurableRoot`。

**来源判定按序进行**：① **执行期捕获**——当前宿主的普通 fork 不再写任何来源（`agents.create` 的 `meta` 只有 `{cwd, isSeeded}`，子会话头部无 `parentSession`、也无替代字段），来源只在 fork 调用期间存在。`installForkProvenance` 用 `ctx.inject(['sessionController','agents'])` 拿到宿主服务后包装 `sessionController.fork`：把源 session id 放进 `AsyncLocalStorage`，并在同一窗口临时包装 `agents.create`（按在飞 fork 计数，且链接被顶替的处理器）读取其 `sessionId`，形成 `childId → sourceId` 的运行时映射，在创建监听入队前同步消费（当前宿主 `agents.createFromData` 同样捕获）。② **头部 `parentSession`**——老日志与老宿主仍然携带，优先使用。两者皆无的 depth-0 会话视为非 fork，不播种；来自映射的来源还要求 `header.isSeeded === true`。

- **源为委派子会话时沿链上行**：被 fork 的源若是 delegated child（`delegationDepth > 0`，自身没有 `_bb`），seedFork 沿磁盘上的 `parentSession` 链上行到 depth-0 根，从根板播种——即源会话实际使用的那块板。环路、非法 depth、超过 64 跳上限分别报 `cyclic Session parent chain` / `invalid Session delegation depth` / `Session ancestry exceeds safety limit`。
- **顺序与快照**：在创建监听返回前同时为子板、来源和已知根排队，后续同根访问不能越过播种，连续 fork 等上一代准备，其他根不排在坏根后面。来源是尚未解析出根的冷委派会话时，准备窗口内按需保留本进程写入前的第一份快照（每窗口至多 64 个根、共享快照按序列化大小合计最多 8 MiB），超限不拿后写内容代替。这是本进程内的操作顺序，不提供跨宿主历史版本查询。
- **无法保留分叉时点**：接纳位已满或源板发布待确认时，记录 `blackboard fork seeding failed: admission refused`，放弃这次播种，不另排无界任务。来源映射和旧日志的 `parentSession` 都只认一次创建窗口；在本运行时内，后续访问只验证子板，不能用重试时的源内容补种。已有旁置保留，确证子板尚未初始化时按空板开局。
- **双目录定序锁**：源目录与 fork 目录按路径字典序取得 `weir-blackboard.lock`，发布前复查双锁身份、源与目标日志、源旁置和子板是否已存在。只有完成播种或确认降级后才允许建立空板。
- **幂等**：仅当 fork 目录不存在任何 `_bb` 旁置时才播种并返回 true；已有旁置（已初始化）直接返回 false，永不覆盖或合并。每个 runtime 对同一 fork 只尝试一次（`runtime.forkSeeded`），重启后由磁盘上的「无旁置」检查保证跨进程幂等。
- **快照内容**：`{ schemaVersion: 1, rootSessionId: <fork-id>, revision: 0, entries }`。条目字段（含 `supersedes`）经 `decodeRecord` 校验后复制，fork 板按自身条目派生 `supersededBy`；令牌、活跃订阅、timer 与晋升工具武装状态不播种。快照按同目录私有临时文件（0600）→ 文件 fsync → 排他硬链接发布并摘除临时名 → 目录 fsync 的方式发布，发布前经 `decodeRecord` 回读校验。
- **源侧只读**：除临时取得并释放 Weir 事务锁外，播种不修改源旁置字节、`weir-blackboard.writer` 或 `session.lock`；播种本身不建立目标 writer。
- 源根无旁置（从未建板）时不创建任何东西，返回 false——fork 按普通空板开局。
- **捕获不可用即退化**：headless/SDK 等不含 `sessionController` 的组合、或 `ctx.inject` 的依赖始终缺席时，安装器不注册任何东西（每运行时至多一条告警），fork 仍以空板可用，黑板其它能力不受影响。
- **已物化的空板不补种**：若子会话的 `_bb` 在播种前已被 `ensure` 建出（空板），播种不覆盖它——这是「已初始化旁置永不覆盖」的必然推论，也正是捕获路径必须落在 `resolveDurableRoot` 内、而不是 fork 返回之后的原因（现在 fork 返回时可能仍在准备）。
- **代理安全的安装/还原（v2.4.2 修复）**：宿主把服务方法暴露为 cordis traceable 代理——**每次读取函数属性都返回新的 shadow Proxy**（`createShadowMethod`），所以任何 `agents.create === createCapturing` / `controller.fork === forkCapturing` 形式的身份比较恒为假。旧实现靠它守卫还原，导致补丁在第一次 fork 后永久驻留、第二次 fork 捕获到自身代理并同步自递归（`RangeError: Maximum call stack size exceeded`，进程内所有新建会话失败，仅重启可解）。现行实现：窗口内以 `installed` 标记**只捕获/还原一次**；还原按「安装前是否已有自有属性」分支——宿主的 `create`/`fork` 是 Service 原型方法时用 `delete` 去掉自己的自有属性、回到原型解析（不逐次叠加代理层），若已有第三方自有包装则写回；`sessionController.fork` 按安装时的 `ownFork` 还原。dispose 后两个方法都必须真正回到宿主实现，且后续 fork 不再产生捕获映射。

### 原子提交与并发边界

Agent 工具和面板 remote 共用同一可等待事务。Agent 批量 read 的计数、竞争申请的 subscribeCount、write/delete/markPromoted 都纳入持久提交；面板 `count:false` 审计 read 和 list 不增加计数。remote 保留原参数、返回信封及 Agent lookup 权限，不增加绕过网关的冷会话身份后门；旧会话重新打开、宿主重新附着 Agent 后即可显示恢复条目。

事务锁下读取最新快照、校验修订，在无副作用的候选 kernel 上执行，然后用同目录私有临时文件（0600）→文件 fsync→原子 rename→目录 fsync 发布。rename 后目录 fsync 结果不确定时，必须复核权威完整字节；无法确认则明确失败。只有已确认提交才更新内存 authority、消费令牌、发送通知和返回成功。提交前故障不修改原快照、不消费令牌或发释放通知。TTL 到期和 Agent disposal 也进入同一进程串行队列，不能在慢 fsync 期间让另一个持有者的令牌被迟到提交消费。

每个运行时最多接纳 64 个排队或执行中的会话请求。普通准备与工具/面板调用各自从入队起共用一个 5 秒单调时钟截止，覆盖等待前序、宿主持久化、探测、双锁和发布前复验。每把锁最多 500 次尝试，竞争、锁消失或回收后均异步退避，权限失败直接报错。创建、迁移与播种用排他链接防止覆盖新出现的旁置，更新在发布前再次核对原修订、writer、锁及临时文件；锁身份或持有者变化时不删除替换者。

- 工具取消会撤下自己的排队请求或停止等待宿主 stat/flush；已发出的宿主调用可能仍返回，但不再继续准备。只涉及内存的授权在解锁后再次验活，不交付迟到令牌。
- 已交付旁置变更后取消或超时，调用者收到 `publication unconfirmed`，不能据此推断已回滚。事务保留串行位置和容量，确认前拒绝同板冲突请求（`publication pending`）。确认成功仍按原规则结算；若无法确认发布结果，不通知成功、相关一次性令牌不能重用。后续访问重新核对锁内权威记录，不自动重做原写入。
- 卸载同步封闭当前挂载，清理总宽限 2 秒，包含排队、核验和释放 writer，预留 500 ms 给最后一个挂载关闭共享探测。其他存活挂载的持权不因切换而失效。已发出的系统调用不保证能中断；清理超时会告警，未能确认安全释放的 writer 保留，不在超时后重新发起删除。

跨进程通过独立 Weir writer 身份和事务锁拒绝同时存在的第二个 authority；它不是 DSH 的锁，也不保存任何键授权。已证明原 PID 死亡（同机 `ESRCH`）才可回收；超时、不同模块 nonce、PID 仍存在或外来主机均不构成死亡证明。暂停/卡住的活进程不会被抢占。最后一个使用该板的 live Agent 销毁后，串行释放 Weir 自有 writer 身份，其他宿主可接管；仍有参与者的宿主保持独占，必要时先关闭原宿主。PID 复用或中断的锁恢复须离线人工核验，不能删除锁强抢。

子 Agent 经持久 parentSession 链解析到根，即使中间父 Agent 不 live，也不降级写进中间 child 目录；循环、断链或无法核验身份时拒绝。子会话不创建 `_bb`。

### 删除、保留与离线人工清理

- 删除**整个根 Session 目录**时，黑板与目录一起消失。Weir 不重新创建已经消失的目录。
- 归档、窗口关闭、Agent/session disposal、普通回合结束和预设切换都不是删除信号。
- **只删日志时永久保留原 `_bb`，没有自动 GC。** 另一宿主可能还持有 live root；重复 stat/list/本地 registry 缺席都不能证明会话死亡。此时新的持久访问明确失败，旧旁置字节不变。
- 如要清理疑似孤儿：① 用户确认所有可能使用该 DSH home 的宿主和后台进程均已停止；② 逐项确认绝对根 Session 目录、根 ID 及待清理文件不是 symlink，备份 `_bb`；③ 核实没有任何版本的有效规范日志，检查旁置 schema/rootSessionId；④ 只人工删除已确认属于该根的 `_bb`。不要删除 `session.lock`、会话日志或不认识的文件，不提供自动清理命令。
- DSH 内置 **Session ZIP 不包含本特性黑板导出/导入支持**。搬运 ZIP 不等于迁移黑板。旧版已经丢失的内存条目也不会自动从工具日志猜测重放。

### 仲裁与 Edit Lock 的关系

写入权机制是 Edit Lock 仲裁模式在知识条目粒度上的同构实例（申请→一次性令牌→TTL→超时释放→通知等待者）。概念词汇对齐、实现独立；子 Agent 被 terminate 时终止路径主动释放其持有令牌，TTL 兜底，订阅者收到释放通知。

## 边界与失败语义

- 无写入权的写入/删除：显式失败，提示当前持有者状态。
- 申请被占用键：申请失败 + 自动订阅；解锁、删除、TTL 超时释放都会通知订阅者。
- 持有令牌期间 Agent 终止：终止路径主动释放；异常死亡由 TTL 兜底，订阅者不会被无限期阻塞。
- 写入权一次性：写完即失效，迭代补充须重新申请（申请自己刚释放的键无竞争成本）。
- 宿主重启、根 Agent 销毁、预设重挂、归档/取消归档均保留条目；重启后旧写入权和订阅不恢复。不同根 Session 之间复用仍只经用户裁决的文档晋升。
- **Fork 播种失败**：源日志消失、源板损坏、锁不可用等产生 `blackboard fork seeding failed` 告警，每个运行时仅尝试一次。目标身份可靠且能取得锁时，未初始化的 fork 退化为空板；目标身份不明、锁不可用或总预算耗尽时，本次访问失败，后续访问重新验证目标，不重复播种、不覆盖已有板。来源捕获通道不可用时仍可独立使用黑板。
- **永不发生**：Agent 自主发起晋升；无写入权的写入生效；用户绕过仲裁修改条目；用黑板传递任务指令。

## 测试

- 单元测试：[`test/blackboard/`](../../plugins/weir-harness/test/blackboard/) 覆盖检索与工具文本、写入权与订阅、晋升门控、取代校验及持久化。内核与面板检索、编辑校验的一致性见 [client-blackboard-parity.test.js](../../plugins/weir-harness/test/client-blackboard-parity.test.js)。
- [面板生命周期回归](../../plugins/weir-harness/test/client-board-lifecycle.test.js) 加载真实模型和面板分块，以模拟载体控制慢响应、隐藏、切换、卸载、失联与过期顺序。载体未提供撤销确认，客户端只取消观察：每个通道分别限制为 32 个读取或申请、32 个写类记录。未返回的调用继续占位，重开或重试不绕开限制；写后补读最多保留一次，以免写前的列表覆盖新结果。
- [首行回归](../../plugins/weir-harness/test/blackboard/header.test.js) 通过公开定位接口核对实际读取和展开字节、跨块及跨帧 UTF-8、坏头、超限与计数零写入。安装版四场合跑 `node plugins/weir-test-harness/run.mjs blackboard blackboard-promotion blackboard-fork blackboard-persistence` 时使用仓库外新建且确认空、没有 `.git` 祖先的 `WEIR_IT_ROOT`，隔离环境见[测试说明](../contributing/testing.md)。仅装置在首次工具前有界等待旁置发布，不能用产品工具触发建板来代替观察。
- 集成测试：[blackboard](../../plugins/weir-test-harness/src/scenarios/blackboard.js) 覆盖子 Agent 写入、父 Agent 复用、筛选未命中、多词搜索与取代提示；[blackboard-promotion](../../plugins/weir-test-harness/src/scenarios/blackboard-promotion.js) 检查点击前后的实际模型工具清单、用户裁决与落盘，以及后续检索的晋升去向。

持久化回归位于 [persistence.test.js](../../plugins/weir-harness/test/blackboard/persistence.test.js)：真实文件、故障注入、暂停提交/TTL/销毁竞争、跨进程写者与 SIGKILL、迁移/冲突/损坏/身份路径、计数、晋升与取代关系恢复、孤儿保留。[blackboard-persistence 场景](../../plugins/weir-test-harness/src/scenarios/blackboard-persistence.js) 验证同一 Session 冷恢复只读条目与取代关系、不恢复晋升工具武装，以及隔离卸载重装、两层冷 parent 链与 live-orphan 保护。

fork 播种的磁盘语义由 [persistence.test.js](../../plugins/weir-harness/test/blackboard/persistence.test.js) 覆盖，包括条目复制、已有旁置不覆盖、委派源沿链上行、源缺失或损坏，以及播种后两板独立。来源捕获由 [fork-provenance.test.js](../../plugins/weir-harness/test/blackboard/fork-provenance.test.js) 覆盖。[blackboard-fork 场景](../../plugins/weir-test-harness/src/scenarios/blackboard-fork.js) 通过真实宿主 `session/fork` 校验快照中的条目、计数、晋升标记和取代关系，并检查宿主 fork 的会话头与 `agents.create` 参数。
