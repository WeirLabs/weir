# 分类委派（category-delegation）

> 专业的事交给专业的模型：主 agent 用 `delegate` 把任务派给绑定合适模型链与专属提示词的子代理。

## 概述

`delegate` 是 Orchestrator 的执行手臂。任务类别（category）各自绑定一条按优先级排序的模型链和一份类别心智提示词；另有三个精选只读研究代理（`finder` 代码检索、`scholar` 文档/OSS 调研、`advisor` 架构咨询）。委派可单个、可批量（≤16）、可放后台，也可选 `mode: 'continuable'` 派生可续聊子代理；子代理不可再委派，保证拓扑可控。

## 用户可见行为

- 主 agent 选 `delegate({ category, prompt })`、`delegate({ agent, prompt })` 或含 1–16 项的 `delegate({ tasks })`。只填写有用的字段。`tasks: []` 不会将单项转成批量，空白的顶层 `prompt` 不会阻止批量调用。详见[最小示例与旧调用迁移](tool-argument-contracts.md)。
- 子项按字段继承。空白目标、模型、名称、摘要或车道不覆盖默认值；`load_skills: []` 则明确不加载技能。混用类别和专员、绑定和不绑定时，去掉相应顶层默认值，逐项指定。`run_in_background` 必须是布尔值，省略默认为前台；子项只能省略或与顶层一致。
- **关联时间线任务（可选）**：传入 `timeline: {tree, tasks}`，指向当前目标下可派发的 `active` 或 `pending` 叶子。`tasks` 是非空、无重复的 ID 数组。子项省略时继承，显式对象整体替换，不拼接 ID。任一项引用无效、越界或暂停，预检时整批都不创建子代理、后台作业、监督组或车道预约。独立委派可以不关联任务，不从名称或正文猜归属。
- **工作可以分批登记**：在同一目标下追加要求，主代理可以重新引用仍有效的原任务，也可关联后来成功登记的顶层任务或已有分组下的新任务。无需为派工反复修改备注。这样做不会扩大主任务[自动续推](todo-continuation.md)的范围。只读历史树、导入或重开会话不算重新接手。
- **暂停与恢复**：关联成员收到暂停约束时在下一安全点交还结果；混合任务无法拆开时整次让行。暂停中的监督退避不续发，已空闲的相关成员可在 `blocked` 状态保留车道。主代理落实继续请求、重新确认范围后，再用 `resume_agent` 显式恢复。旧重试不会重放，未关联成员的监督次数独立计算。
- **按原因纠错**：`timeline.tree` 指向目标或执行环境，`timeline.tasks[i]` 指向某一项。树不匹配先核对当前目标；只传叶子，不传父组；遇到暂停或定向限制，等待用户确认允许的范围。不要通过搬移任务、去掉绑定或整批重试绕过限制。已经有成员启动时按实际结果处理，不能假定整批都没开始。
- **交付不等于验收**：子代理不维护父树。主代理按实际派发核对各成员报告、后台 `job_output` 和对应修订的检查结果。同批并行任务中，只有证据完整、不与在办成员重叠的交付才可提前单独复核，不能因另一项无人认领就推断它独立。
- **车道检查与合入**：可合并不代表已经合入；检查失败、冲突和待审批也不能写成成功。若主代理或用户已实际请求合入，审批被拒或重检通过仍不等于交付，须核对相应合并提交。Weir 不解析任务标题猜测合入要求，也不代替用户批准。接手、等待及停滞规则见[任务自动续推](todo-continuation.md)。
- **主循环优先、按具体收益委派**：DIRECT 是共享判断、数据或上下文的紧耦合工作的默认拓扑，不因任务可拆、跨文件或规模较大就自动委派。只有真正独立且上下文可丢弃的并行工作、fresh-context containment、工具/权限/指令隔离或独立黑盒验证等收益成立时，才选择 SINGLE/FAN-OUT；FAN-OUT 还必须有真实的独立并行收益，PIPELINE 仍须读取并验证前置结果。写面不相交只是并发写入的安全前提，绝不是充分的委派理由。
- **quick 以委派判断成立为前提**：仅在已经决定委派后，`quick` 才用于边界明确的机械单文件任务；“可拆成多个 quick 子任务”本身不再构成 fan-out 建议。
- **普通前台批量并发与有序逐项结果**：无 `group`、非 background、且未进入车道隐式受监督分派的 `tasks` 批量会并发解析并启动各 item；one-shot 等待各自结果，continuable 完成启动即交回稳定 id，混合调用在两类工作都到达各自边界后返回。`results` 中 one-shot 项与 `children` 中 continuable 项分别保持输入相对顺序，完成、审计或 childId 分配顺序都不是结果顺序。普通项的解析/启动失败与 one-shot 执行失败成为该位置的 `status: 'error'` 结果，兄弟项继续且报告保留；单 prompt 仍整次抛错（`tasks: [one]` 属于批量逐项语义），整批 Skill 预检失败仍零 spawn。显式监督组、后台 job 与车道绑定隐式监督组的既有调度/结算路径不变。
- 类别与精选 agent 都可绑定**期望路由**：链上首个可解析档位胜出，整链不可解析时显式报错（**不回退继承**）；精选 agent 未配置链时继承调用方路由。二者均在设置 › Weir 模型路由（任务类别／精选代理 卡片）在线配置、即时生效。
- **停用的目标对模型不可见**：停用类别/agent 不出现在委托目标指引里，也不出现在任何「可选目标」报错文本中；派发它得到显式 disabled 错误。
- 后台委派（`run_in_background: true`）立即返回 job 标识；完成时主 agent 只收到紧凑通知，完整报告用 `job_output` 拉取——报告全文不会自动灌进上下文。
- **可续聊委派**（`mode: 'continuable'`，默认 `one-shot` 零行为变化）：立即返回 `{ continuable: true, children: [{ childId, label, agent, name? }] }`，不等待结果——子代理的每个回合结果经 **DSH 内建结算通知**送达父会话（不包 jobs 包装，结算通知本身就是报告通道）；父 agent 可用 `send_message` 追问/纠偏（只有 continuable 子代才能接收 follow-up）、用 `interrupt_agent` 打断当前回合而不销毁子代理，应用重启后，只有恢复原角色及其车道限制的证据齐全时才允许 cold-resume。返回项的 `agent` 是 `send_message({ agent, message })`、`interrupt_agent({ agent })` 的直接地址；`childId` 是持久会话标识，不是工具地址。只有旧返回未给 `agent` 时才借助 `list_agents`。顶层与批量 item 级都接受 `mode`，item 覆盖顶层、两级不要求一致（混合批量：one-shot item 等待结果、continuable item 立即返回 childId，渲染先列 childId 清单再附 one-shot 结果）。continuable 子代理 persona 追加 `WORKER_CONTRACT + CONTINUABLE_CONTRACT`（不含 `SUPERVISION_CONTRACT`，无二元终态契约），**不注册进监督协调器**；`supervised_status` 会用派发审计事实排除已知的一次性与普通 continuable 子代，只有无法归类的直接 catalog 子代才可能列为 `untracked`。continuable 子代理占用 DSH continuable 容量池（`maxActiveSubagents`，默认 **8**，满池 `ACTIVATION_LIMIT_REACHED` 显式报错、不排队、不静默降级为 one-shot）——注意批量上限 16 与池 8 的数值差：大 fan-out 仍应使用 one-shot。只读精选目标以 continuable 派遣时在 `agent/created` 内挂同一份只读守卫（与受监督道同一 fail-closed 语义）。
- **受监督分组**（`group` 参数）：同一次调用内的全部任务构成一个组（**组不支持插入**——向已在场的组名再派即报错；批量派发先全量解析后 spawn，中途失败回滚已 spawn 成员并释放组名，未 seal 且全员 terminated 的组名可复用）；成员以 continuable 子代理运行，遵循二元终态契约（只可报 `STATUS: completed` 或 `STATUS: blocked`，无权判定任务存废）；**成员工具面不含 `send_message`**（spawn 时强制 deny，子→父直发通道关闭，唯一上报通道是终态契约；只读成员维持既有 allow 白名单不变且同样挂只读 bash 守卫，主 agent 自己的消息工具与 DSH 结算通知不受影响）；正常结束无终态报告会被催促续推、供应商错误按退避续推（默认 30s 翻倍、上限 5 次）；**每个成员的终态报告经 DSH 内建结算通知即时送达**（通知正文携带成员的 `STATUS/REPORT` 全文，Weir 不再另发逐成员通知）；**非空的已封口组全员终态后安排一条 group-settled 信号**（单行，只含组名和成员数，不重复报告正文；在线时等该批次最后一条终态成员通知，缺失时 1s 兜底。同名复用不取消旧批次的待投递信号；旧批次投递成功或重试用尽并记审计后，才投递下一批。不同组名不互相阻塞）；主 agent 可用 `resume_agent`（注入续推上下文恢复 blocked 子代理）、`terminate_agent`（运行中真正打断 / 非运行中仅状态簿记）裁决，以及 `supervised_status` 查看全量监督状态。
- **车道预约与监督恢复**：显式监督组可将成员分派到不同车道，先解析整组并预约全部写入车道，再并发启动；任何预约失败均释放本批已取得的预约。后台批量也在启动 job 前完成全批解析和预约。`resume_agent` 只接受 blocked 成员；失败后保留原报告和 blocked 状态。重启后以 DSH `listDescendants` 的本父会话直接子代交叉核验，区分历史不全与空注册表；仅当恢复证据能确认非空的已封口批次全员终态、且没有回放到该批次的 `group-settled` 事实时，才补记事实并安排一条信号。同名旧批次的事实不抑制新批次的信号。
- **监督可见性**（`supervised_status` 工具，仅主 agent 可用）：逐子代理报告 id/名称/组/状态（`running`/`blocked`/`completed`/`terminated`）/续推次数/报告摘要，逐组报告成员数与 sealed/settled 状态；并对 DSH catalog 中未被协调器登记的 continuable 子代理做**孤儿检测**（标记 untracked，绝不与空注册表混淆）。
- **Worktree 车道绑定**（`worktree` 参数，详见 [git-worktree.md](git-worktree.md)）：给出车道 id 时，顶层值是默认车道，`tasks[i].worktree` 可逐项覆盖；每个子代理绑定到各自的生效车道——提示词末尾附车道契约、标签显示为 `<目标> · lane:<id>`、spawn 时在只读守卫之后追加车道守卫（`workdir` 必须在车道内、写入路径限于车道与 `scope`、拒绝改变分支的 git 操作），挂载失败按既有语义拆除子代理；同一车道同时只允许一个写入子代理（`LANE_BUSY`），只读目标可绑定车道做调查而不改变车道状态。写入子代理结束时宿主自动检查车道，前台/后台委派把车道结论（含下一步）直接附在结果里，受监督成员的结论以通知送达。会话处于 Worktree 模式时，未带 `worktree` 的写类委派被拒（`WORKTREE_REQUIRED`）。不带该参数且未开 Worktree 模式时行为与以往完全一致。
- **车道绑定 continuable 子代理以受监督运行**（`mode: 'continuable'` × `worktree`）：只有生效 `worktree` 非空的 continuable item 进入**隐式受监督组** `lane:<laneId>`；每个不同车道各一组，在该车道首个 continuable item 的位置派发。无车道的 continuable item 保持普通续聊，one-shot item 保持前台一次性语义——成员获得受监督全套语义：`SUPERVISION_CONTRACT` 终态契约、`send_message` deny、协调器登记、`resume_agent`/`terminate_agent`/`supervised_status` 支持，提示词同样附车道契约、spawn 时挂车道守卫。blocked 不是终态：成员报 blocked 期间车道保持 `working`、绑定保留（其他写入者仍被 `LANE_BUSY` 拒绝），`resume_agent` 注入上下文就地续推；成员的终态报告（或 `terminate_agent` 的 terminate fact）经既有 `childSettled` 路径结算车道并触发宿主检查。组全员终态后隐式组名可复用；组在场时向同一车道再派 continuable 报「组不接受插入」。混合批量（one-shot + continuable item 同调用、同车道）保持既有顺序语义：item 顺序执行，写入者遇到车道被占以 `LANE_BUSY` 诚实失败，绝不静默降级。`lane:` 是保留组名前缀——显式 `group` 使用即以"换个名字"报错。
- 模型链逐档解析：首选不可用自动落到下一档；整链不可用时**显式报错**（点名类别与尝试过的档位），绝不悄悄换到别的模型族。
- 仅已完成的一次性可写 `deep` 子代理首行返回 `ESCALATE: deep-plus` 时，才携带其发现重派一层并声明升级。精选只读代理、未完成结果与其他类别不触发；有车道时绑定在两代工人之间原子移交。
- 只读代理试图写/改文件会被拒绝（只读是强制的，不是建议）；其 shell 访问受**只读白名单守卫**（bash；Windows 上预设禁用 bash、改挂 pwsh 工具，守卫经独立的 PowerShell 解析路径覆盖 pwsh）：白名单内只读命令（bash 侧 `ls`、`cat`、`grep`、`find`、`jq`、`git status/log/show/diff/blame` 等；pwsh 侧 `Get-Content`、`Get-ChildItem`、`Select-String`、`Test-Path`、`Start-Sleep` 等只读 cmdlet 与共享的 git 子命令门控）正常执行；写命令、解释器、嵌套 shell、写重定向、pwsh 逃逸向量（`iex`/`Invoke-Expression`/`Start-Process`/`` i`ex `` 转义拼接等）、以及守卫无法证明只读的命令一律 **fail-closed 拒绝**。pwsh 解析按 PowerShell 词法自实现：反引号转义先还原再查表（`` i`ex `` → `iex` → 拒绝）、反引号换行续行与孤立 CR 语句终止在解析前归一化、**`&` 按位置分三角色**（`>&` fd 复制重定向透传交段内 tokenizer 校验；`&&` 恒为分隔符；**段首**单独 `&` 是 `& <word>` 调用操作符、剥除后查表，动态 `& (...)` 直拒；**其余位置的单独 `&` 是后台操作符——fail-closed 拒绝**，它把尾部语句隔离到另一个管道，“`Get-Date & Remove-Item x`”这类洗白形态曾一度完整绕过白名单（真实 pwsh 7.6 实测其尾部确实执行）；即便尾部命令本身在白名单内也拒，因为不可证明的是该结构而非尾部命令）、`$(...)`/`(...)` 递归校验、here-string 检测、内建只读别名表展开（含 `sleep` → `Start-Sleep`）、**大小写不敏感**查表（deny 优先、且同时命中别名展开前原始名）、`--%` 直拒。**脚本块与哈希表字面量（裸 `{...}`/`@{...}`）一律拒绝**——PowerShell 会执行传给 allow 表内 cmdlet 的脚本块主体，且表达式模式的可执行形态无法自信枚举（三轮独立评审各自发现新绕过形态后定为一刀切）；惯用 `Where-Object { $_.Name -like '*.ts' }` 由简化参数语法 `Where-Object Name -like '*.ts'` 承接（属性名/比较符/值只是参数）。赋值右值与表达式 `(...)` 组过两规则校验（`::` 静态访问与全形态方法调用直拒，`$x = [IO.File]::WriteAllText(...)` / `$x = (Get-Item a).Delete()` 不可执行）。Git 还须通过两壳共享的参数语法：仅接受已明确支持的只读子命令与精确选项，校验必需值及其形式；`-c` 只接受受支持的显示、编码及查询配置键（如 `core.quotepath`、`color.ui`、`log.date`），未知键与 `GIT_CONFIG_*` 赋值一律拒绝。**验收边界（显式登记）**：开发与 CI 均无 Windows 环境——pwsh 解析正确性与绕过抵抗由单测语料（对照 PowerShell 官方语法，含三轮评审的 66 拒/29 放对抗矩阵回归钉死）与 mock wiring 单测保证，真实 pwsh 行为与桌面实机验收待用户在 Windows 环境执行。

## 高级编排边界（BREAKING）

`weir` 与 `weir-creative` 的任务派遣入口统一为 `delegate`；不再暴露 DSH 的 `subagent`、`subagent_fork`、`list_subagent_models` 和 `workflow`。独立任务只有在真实独立并行收益成立时才使用批量或并行后台 `delegate`，不相交写面仍需作为并发写入安全检查；有先后依赖的任务由父代理读取、验证前置结果后顺序派发。

这不是 JavaScript workflow 的等价替换：脚本中的 `agent()` / `pipeline()` / `parallel()`、结构化脚本结果与可编程依赖编排不再是 Weir 的产品能力，旧脚本不自动迁移；后续编排 API 将单独设计。非受监督 continuable 子代通过 `delegate` 返回的 `agent` 地址调用 `send_message`、`interrupt_agent`；`list_agents` 仅作发现或兼容旧返回；受监督子代继续用 `resume_agent`、`terminate_agent`、`supervised_status`。宿主 `subagents` 服务及 spawn/fork 后端不变，其他 DSH 预设不受影响。

## 子代提示词构成

每个 spawn 出来的子代理看到的提示词与工具面都和主 agent 不同，三块差异统一收口在纯模块 `src/shared/child-scope.js`：

- **persona + 协作契约**：类别/精选 agent 的 persona 之后追加 `WORKER_CONTRACT`（模板层英文）：最终消息就是交付给父代理的报告（自包含：改了什么/发现了什么、证据、假设）、不可再委派、不可向用户提问——从任务与代码库决断，真正受阻时以具体阻塞点收尾。受监督成员在其后再追加 `SUPERVISION_CONTRACT`（保持在最后）；非车道 continuable 子代追加的是 `CONTINUABLE_CONTRACT`（父代理可能在任何回合后追问、每个回合的最终消息都会自动送达父代理、被 `interrupt` 打断不等于任务取消——等下一条消息即可），**绝不**携带 `SUPERVISION_CONTRACT`（无二元终态、无协调器）；车道绑定的 continuable 子代改走受监督道（携带 `SUPERVISION_CONTRACT`，见「车道绑定 continuable 子代理以受监督运行」）。三条 spawn 道（一次性/受监督/continuable）的 `personaFor` 装饰点各只有一处。
- **编排者专属 section 在子代渲染为空**：`orchestrator:doctrine`、`orchestrator:delegate-targets`、`orchestrator:worktree-lanes` 三个 section 注册为**静态裸变量引用**（`{{weir_doctrine}}` / `{{weir_delegate_targets}}` / `{{weir_worktree_lanes}}`），抑制由变量 provider 承担——provider 是 DSH 每次提示词装配都以 `(context)` 调用的既有动态点（delegate-targets 清单本就随设置热更新），`isDelegatedChild(context)`（读 `context.agent.session.header.delegationDepth >= 1`，字段缺失 fail-open 到主 agent 渲染）判定为子代时返回 `''`，主 agent 渲染原文、逐字节不变。live 车道看板 context `weir:worktree-board` 沿用其既有的函数 text 形态、加同一守卫。车道绑定子代理的车道契约本就直接附在其委派提示词里，看板缺席不丢信息。
- **工具面扣除编排者专属工具**：spawn 的唯一装配点 `spawnGuardedChild` 在 lane 变换（如受监督道的 `send_message` deny）之后，把 `CHILD_DENY_TOOLS`（`delegate`/`subagent`/`subagent_fork`/`workflow`/监督与车道管控工具/`exit_plan_mode`/`ask_user_question`/`present`/`edit_lock_*`）并入待应用的 deny 列表并去重；带 `allow` 白名单的目标（精选只读 agent）原样返回、语义不动。DSH ≥ 0.2.1 起运行时不再接受 spawn 请求级 `toolFilter` 字段，该列表改由创建窗口垫片（`child-composition.js`）在子代 `agent/created` 时机对子代 scope 调 `tools.restrict()` 应用（严格先于子代初始消息投递，无竞态）。`tools.restrict()` 会拒绝子代 scope 中**不可 restrict** 的 deny 名（如 headless 组合没有 `ask_user_question`/`present`/`edit_lock_*`），故 deny 名单与子代 scope 现读的 `restrictableNames` 求交——组合里没有的工具本来就不出现在子代目录里。`tool.js` 的深度守卫（`delegationDepth >= 1` 拒派）保留为纵深防御第二道。
- 上述原生工具的子代 deny 项仍保留：常规 headless 测试等组合可能从宿主继承这些工具，名单求交继续提供纵深防御；不能因正式预设删行而删除它们。
- **子代品味切片（`<User_Taste_Slice>`）**：当 `tasteLearningEnabled` 开启时，spawn 期由 `src/taste/injection/slice.js` 按目标类别/代理过滤热品味条目并渲染有界 `<User_Taste_Slice>`（例如 `visual`/`artistry` 取 `ui`/`general`，`finder`/`scholar` 取 `communication`/`workflow` 且收紧条目与字符上限），持久化至 SQLite `child_taste_slices` 表；冷安全审计事件 `weir/delegate/spawn` 仅携带不透明的 `tasteSliceId`，应用重启冷恢复（cold-resume）时按该 ID 回填切片，既保证子代理持续遵守用户品味，又绝不把偏好正文写入 `.weir/audit.jsonl`。详见 [偏好与品味](preferences-and-taste.md)。
  切片是可选内容。只有私有存储明确确认保存成功，才把原文加入本次角色并登记引用。没有确认时按无切片启动，恢复时也不以当下偏好补填。省略切片不会免除任何权限检查。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| 类别注册表 | 内置 9 类别 | 每类别：`description`、`guidance`、`promptAppend`、有序 `chain: [{provider, model, reasoningEffort?}]`、可选 `gateModels`、`disabled`；类别链的设置键为 `delegateCategoryChains`（设置 › Weir 模型路由 · 任务类别 卡片在线编辑） |
| 代理注册表 | `finder`/`scholar`/`advisor` | 精选只读代理定义；每条可选 `chain: [{provider, model, reasoningEffort?}]`、`reasoningEffort`、`disabled` |
| `delegateAgentChains` | 空（继承调用方路由） | 精选 agent 链覆盖（JSON map，整链替换；未知名告警忽略）。设置键：`delegateAgentChains`（设置 › Weir 模型路由 · 精选代理 卡片） |
| `delegateDisabledCategories` | 空 | 停用类别名单（设置 › Weir 模型路由 · 任务类别 卡片提供**逐类别勾选列表**，勾选结果合成 JSON 字符串数组；只能追加停用）；停用者不入模型可见清单、不可派发。设置键：`delegateDisabledCategories` |
| 模型族提示词变体表 | 内置 | 按模型族选择提示词变体（Claude/Kimi 式清单风格、GPT 式原则风格、其余中性），可覆盖 |
| `readOnlyBash.enabled` | `true` | 只读 bash 守卫开关；`false` 时只读代理工具面回落到 v0.1.0（无 bash）。设置页键：`robashEnabled` |
| `readOnlyBash.allow` | 初版白名单 | 命令级只读白名单（basename 匹配），可迭代补全。设置页键：`robashAllow`（JSON 字符串数组） |
| `readOnlyBash.gitAllow` | 11 个子命令 | Git 只读子命令白名单（`status log show diff blame grep ls-files ls-tree rev-parse describe shortlog`）；名单不扩大内置只读参数语法，未定义语法的子命令仍拒绝。设置页键：`robashGitAllow` |
| `readOnlyBash.deny` | 显式 deny 列表 | 优先于 allow 的整词 deny（`rm`、`sudo`、解释器、包管理器等）。设置页键：`robashDeny` |
| 五张表的合并顺序 | **有效默认值 + 显式追加** | 每张表独立合并：先取下文的有效默认值，再依次追加委派行 `readOnlyBash` / `readOnlyPwsh` 和设置页的条目，首次出现为准。键缺席、空串或 `[]` 均不追加，不能用空数组清除默认值。禁止优先于允许。设置页只呈现追加项；追加项 JSON 无效会导致设置激活失败 |
| `readOnlyPwsh.allow` / `readOnlyPwsh.deny` | 初版 pwsh 白名单 | pwsh 侧只读 cmdlet 白名单与逃逸向量 deny（大小写不敏感、deny 优先、内建别名表展开后查表）。设置页键：`robashPwshAllow` / `robashPwshDeny`（JSON 字符串数组，语义同上表）；git 子命令门控共享 `robashGitAllow` |
| 平台等待原语 | `sleep` / `Start-Sleep` | 两侧都放行：POSIX 侧 `sleep` 在 bash 白名单里，win32 侧 `Start-Sleep` 在 pwsh 白名单里，且 `sleep` 作为 pwsh 内建 ReadOnly 别名（→ `Start-Sleep`）登记在别名表。两侧必须同时在场，否则同一个“等待”操作会 macOS 放行、Windows 拒绝 |
| 名单来源不变式 | 行 config **不得**携带白名单表 | 五张表**不再**出现在 `cordis.patch.yml` 的 `weir-settings` 行里——patch 层的 `config` 是**整体替换**而非深合并，任何住在行里的默认值都可能被某个 profile 行整块丢弃（这正是"改过列表的用户永远收不到后续默认项"的成因）。该不变式由 `test/robash-whitelist-parity.test.js` 守护：行内出现任一白名单键即失败（已做变异验证）。`robashEnabled` 这类纯开关仍留在行里 |
| 默认值来源文件 | `whitelist-defaults.json`（bundle 根） | 五张表的**产品默认值**由插件在**运行时自己读取**该文件（`new URL('../../whitelist-defaults.json', import.meta.url)`），不经任何配置层，因此 profile 行替换不掉它。五张表的 canonical 常量 `DEFAULT_TABLES` 住在守卫核心模块 `src/delegate/robash-guard-core.js`（单一表示），`src/delegate/whitelist-defaults.js` 的 `FALLBACK_TABLES` 从核心**正向派生**并按表兜底：文件缺失/不可读、或某表畸形/非字符串数组 → 该表回退到常量并记一行英文告警，其余表仍取自文件，**绝不因坏文件放宽守卫、也不拒绝启动**。该文件默认不向用户开放、不在设置页出现 |
| 默认值接管与重读 | `robashDefaultsPath` / `robashDefaultsReload` | 路径指向自己的 JSON 副本时，每张有效表**替换**对应产品默认表，未列出的命令不会由内置列表补回。未声明或损坏的表仍逐表回退。切换路径或更改重读标记（包括首次设置）触发后台重读；只编辑文件不会自动刷新。两个键仅在配置文件可用，见[设置页](settings-page.md) |
| 旧的基线漂移报告 | 已退役 | `src/shared/whitelist-drift.js` 及其启动期告警随本变更移除：它的唯一职责是报告"行 config 遮蔽基线"，而默认值改由模块自己读文件交付后该类漂移在结构上不可能发生。其"运行时读随包文件"的范式被 `src/delegate/whitelist-defaults.js` 继承 |
| `supervision.maxRetries`（设置键 `supervisionMaxRetries`） | `5` | 受监督子代理续推连续上限（催促与供应商错误重试共用）；设置 › Weir 模型路由 · 监督与重试 卡片在线编辑 |
| `supervision.initialBackoffMs`（设置键 `supervisionInitialBackoffMs`） | `30000` | 供应商错误续推初始延迟，逐次翻倍；同一卡片在线编辑 |
| `supervision.maxBackoffMs`（设置键 `supervisionMaxBackoffMs`） | `300000` | 续推延迟封顶（5min）；同一卡片在线编辑 |

以上 `readOnlyBash.*` / `readOnlyPwsh.*` / `supervision.*` 均为 volatile config，**在同一进程内即提交即生效，无需重启应用、无需重建会话**。生效时机分两条路径，二者都实现，不能只靠一条：

- **读取时解析**——委派时同步取得已准备好的命令表和开关；协调器在创建时解析监督参数。配置提交先撤销旧命令授权，再通知订阅者。
- **提交时推送**——协调器是按父会话缓存的长生命周期对象，不会再随新委派重建；因此 `apply` 同时订阅设置服务的变更广播，把新的监督参数推入**已存在**的协调器（与 `src/lsp/index.js` 同一范式）。

### 只读命令表何时生效

- 设置服务激活即返回。两个预设共享这次挂载的准备结果，只有初始化、换路径或显式重读才读文件。同一版本合并并发触发；旧读取不能覆盖新版本。**准备期间**，Worktree 模式的主会话继续禁止写入，并暂拒所有 Shell 调用；此时派发的只读子代不获得 Shell，准备完成后需重新委派。普通对话无需等待。
- 固定只读辅助入口 `src/delegate/whitelist-entry.js` 使用共享后台探测容量，包含排队在内限时 5 秒，空闲 500 ms 回收。只接受普通文件（不跟随末级符号链接），严格 UTF-8，最多 256 KiB；读取前后核对文件身份和版本。每张源表最多 4096 项，每项最多 1024 个 UTF-16 单元。读取失败、特殊文件或超限按上述规则回退，告警只列受影响表名，不打印路径或内容。修复文件后请更改重读标记。
- 工作树主会话和子代只做内存判定。只读子代须同时通过派发时和当前的命令检查；仅限对应平台的命令上限 `shellCeiling` 随私有回执保存，不进入工作区审计。关闭只读 Shell 开关不会取消 Worktree 模式下主会话的只读限制。设置服务失效或卸载后，旧守卫不能沿用旧授权。

注：`intentGate`/`todoDriver`/`contextGuard`/`hashlineEdit` 四个插件仍在 `apply` 期做同类快照，**热更新语义未覆盖它们**，需重启才生效。设置页保存触达这些键并落地后，会在居中警告弹窗里点名提醒哪些改动需要重启，见 [settings-page.md](settings-page.md)。

## 设计细节

- `delegate/index.js` 装配设置、目标解析、子代组合和监督服务。`tool.js` 先检查委派深度，再由 `arguments.js` 的 `delegatePlan` 一次性判定单项或批量、解析继承与互斥。技能预检、标签、路由和派发共用有效任务，调度不回读原始 `tasks`。
- `spawn-adapter.js` 的 `spawnGuardedChild` 统一调用 `ctx.subagents.startActivation`，在激活规格顶层传递 `prompt`、`parent`、`agentOptions` 与 `maxDepth: 1`。一次性结果走 `delivery: 'caller'`；续聊和监督走 `delivery: 'parent'`。创建时捕获子代句柄并挂守卫；派发、升级、回滚及封组由 `tool.js` 编排。
- **普通前台调度与错误投影**：`tool.js` 在整批参数互斥、深度检查与 `load_skills` 预检之后，以 `items.map(...)` 启动逐项自包含的异步操作，再用 `Promise.all` 等待内部捕获过项目错误的 outcome；最终按原数组顺序分别投影 one-shot `results` 与 continuable `children`。单 prompt 在该映射之前走原直接路径，因此 start/settle 错误仍整次抛出。共享 caller `signal` 不变，普通业务错误不会转成兄弟取消；显式 group、background 与 `worktree + continuable` 均在此调度器之前提前返回。
- **continuable 派遣道**（`continuableLane()`，非车道 `mode: 'continuable'` 专用——车道绑定的 continuable item 在 execute 分发层改走受监督道，见「车道绑定 continuable 子代理以受监督运行」）：与受监督道同形地走 `startActivation` + `delivery: 'parent'`（预留 `childId` 使返回携带 `messageId`，与旧 `startContinuable` 返回形状对齐）；`toolFilterFor` 恒等（`send_message` 已在公共 `CHILD_DENY_TOOLS` 里，由装配点统一并入，子→父通道对所有道保持关闭）；只读 shell 守卫在 `agent/created` 串行创建窗口内挂载，失败即拒绝启动；结果送达、追问、打断、cold-resume 全部落在 DSH 内建通道上，Weir 零新增通知基建。
- **私有回执与继承**：一次性、后台、可续聊、受监督和升级重派共用 `spawnGuardedChild`。整批在预检前固定实际父对象、所属挂载和已接受选择，即使不加载技能也要验证。预留新 ID 后，在同一 5 秒准备期限内（含排队）异步写入并核对继承记录、经挂载共用的[异步端口](../../plugins/weir-harness/src/delegate/child-replay-io.js)独占保存并读回 v1 原角色、工具限制及有／无车道信息。可选偏好切片只有确认保存才引用。交付前复核继承版本和摘要；两个文件和宿主启动不是同一事务。后台 job 编号仅证明登记。首次入箱或成功返回激活句柄后才镜像 `weir/delegate/spawn`，不把准备结果当成运行事实。
- **自动升级**：从已准入且实际完成的 `deep` 句柄取得原角色及继承证据，核对私有回执和原子代记录，在同一父对象和挂载上为新 ID 固定新的已接受选择。按完整 Skill 身份及 MCP 注册化身取交集，不把先前载入的正文直接带入新提示词。原 `load_skills` 中仍获授权的相同身份重新预检、读取；撤回或同名换源的项不加载。Timeline、执行限制和写绑定移交仍按原约束裁决。
- **创建窗口**：新派发在 `agent/created` 内同步挂只读 shell 和车道守卫，应用 `deployment:persona-prefix` 与 `tools.restrict`。宿主串行等待创建监听完成后才投递初始消息；应用失败拒绝创建，派发方复核结果并拆除未正确配置的子代。一次性道另以 `cancelOnAbort` 在发布后通过 `dispose()` 中断子代；可续聊和受监督道不随派发工具结束而销毁。
- **既有子代的联系**：`send_message` 按宿主实际调用者解析地址，不能拿标签猜测子 ID。普通续聊和黑板释放不能代替监督；`blocked` 成员必须由主代理显式 `resume_agent`。监督催促和退避等原运行结束及组封口再发送。每次交付（含黑板重试）先核对直属目录的唯一性、真实父子与预设、原角色私有回执、所属能力生命周期中的原继承、当前通道、Timeline 和车道。活实例只接受与实际安装角色相符的消息，不重捕继承；冷联系用有界、只读的 `observeSession` 核实子代自身的已提交回合，不能仅凭准备文件或工作区审计唤醒。失效时不调用宿主发送，原回执和继承不重建。
- **恢复限制**：接管前先核原始证据；绑定须匹配现行路径、写范围和权限。写入者须领取原绑定，声明无车道的写入者须经独立账本确认没有绑定。接管和发送是分别核准的操作；后来的撤销不回滚已提交的接管。冷创建只在这次交付内同步消费已验的组合，切片只读派发时保存并确认的原文。只读 shell 仅允许派发上限与现行规则的交集；旧回执无命令上限、当前设置未就绪或守卫关闭时不提供 shell。非 Weir 预设不受影响。
- **同 ID 激活**：显式恢复（含原对象仍存活）及需要冷创建的联系在接管复核后，用刚核实的旧继承版本与摘要约束本次 CAS。取旧子代与现行父选择的交集，复核原运行、地址、回执及候选，再进入一次发送窗口；不改写原 v1 回执，也不从中推断继承摘要。同实例显式恢复在发送前直接同步消费；活实例普通消息及原生整理不重捕。先前已交付的接管或继承写入可能保留，即使后续发送失败也不声称回滚。
- 链解析规则：provider 已注册且（其 catalog 为空或包含该 model）即可解析；`reasoningEffort` 支持度经模型信息校验；适配器更新事件触发重解析。
- 精选 agent 与类别**共用同一条解析路径**：`resolveTargetRoute`（原 `resolveCategory`）对任何 `{ chain, gateModels, disabled }` 目标定义生效。agent 分支的基线注册表经 `overlay.agentsNow()` 取得（`CURATED_AGENTS` ∪ 行 config，再叠设置面的整链替换），与 `categoriesNow()` 同形；agent 整链不可解析时抛显式错误并点名 agent 与尝试过的档位，**不回退继承**。
- 兑现两处既有契约：`delegate(agent=…, model=…)` 的 `model` 覆盖生效为「否则会使用的那条路由」的 model id 覆盖（provider 取该路由的 provider；provider catalog 未列出不拒绝——DSH 契约里 catalog 是 advisory）；精选 agent 的 `reasoningEffort` 提示仅在所选路由确实声明该档位时应用，否则静默丢弃。
- 委托目标指引：delegate 插件注册 prompt section `orchestrator:delegate-targets`（order = doctrine + 10），文本是静态英文模板 + 变量 `{{weir_delegate_targets}}`；provider 在**每次提示词装配**时读 `categoriesNow()`/`agentsNow()` 求值，故设置提交即改变清单。清单渲染是纯模块 `src/delegate/targets.js`（启用过滤、注册表顺序、空集合兜底）。
- `quick` 的注册表 `guidance` 只描述“已决定委派之后”的机械单文件任务适用范围，明确可拆本身不是委派或 fan-out 理由；其 `description`、`promptAppend`、低推理档与空模型链不变，九个类别、三个精选只读代理及既有路由/continuable/group/worktree 语义均不变。
- 可见性三处收口：指引清单过滤 `disabled`；派发路径复用既有 unavailable 错误；`unknown_target` 的 available 名单只列启用目标。
- 后台道一律走 one-shot job（拉取语义），保证报告全文不自动入上下文。
- **`load_skills` 批量预检**（会话能力管理器）：所有 Skill 消费者（模型目录、`skill` 工具、slash、委派、意图门）共享预设层选择 provider 的同一份「已选 + 可用 + 调用权限」视图；委派在派发前把整批 `load_skills` 对父会话该视图一次性预检（单一快照 revision），只用父会话选中的候选身份读取正文，不按名称回退到全局目录。同批同名只读一次，正文按 UTF-8 每项最多 256 KiB，整批含重复插入最多 1 MiB，预检与读取合计等待上限 15 秒。任一未选、不可模型调用、正文不可用、超限或读取期间授权失效即**整批零 spawn**——监督组名在预检失败时根本不被注册，可立即重用；`maxDepth: 1` 与精选只读契约不变。
- 生效的类别与非空 `model` 互斥。空白 `name` 不会遮住可用的 `task_summary` 或默认标签。
- 多 Agent 协作全部自研，不依赖 DSH 官方 experimental Agent Team 插件。
- 只读 bash 守卫：派生只读子代理（精选代理或 `readOnly` 类别）时，在 `agent/created` 内将 `tools.guard` 注册到其作用域，逐命令校验——管道/序列/命令替换逐段解析（含 `$(...)`/反引号递归）、basename 归一、git 子命令门控（`-c alias.*` 注入显式拒绝）、写重定向仅放行 `/dev/null` 与 fd 复制、heredoc/进程替换/子 shell 分组 fail-closed；守卫挂载失败则销毁子代理并报错（只读代理绝不无守卫运行）。**参数维度的危险 flag 表**（`DANGEROUS_FLAGS`）：白名单只决定「哪个二进制可以跑」，而**参数**可能把一个只读命令变成写盘或任意执行原语，故逐命令声明危险参数——`find` 的 `-delete`/`-exec` 家族、`sort` 的 `-o`/`--output`（含 `-ofile` 粘连与 `--output=` 等号形式）、`rg` 的 `--pre`/`--pre-glob`/`--hostname-bin`（在每个文件上执行任意命令）与 `--sort`/`--sort-files`、`date` 的 `-s`/`--set`/`-f`/`--file`；另有 `positionalWrite` 规则用于**第二个位置参数即输出文件**的命令（`uniq in.txt out.txt`；守卫场景下 stdin 不可用，故单个文件参数是读、第二个必然是写）。新增二进制只需在表里加一行。
- 受监督分组（`src/delegate/group-coordinator.js`）：组内成员经 `startActivation` + `delivery: 'parent'` 派发（persona 附终态契约段，工具面强制 deny `send_message`）；协调器经 `session/event` 过滤子会话的 `assistant/message`（终态解析）与 `turn/end`（分类：completed+终态→定案 / completed 无终态→催促 / error→退避计时器 sendMessage / aborted(user)→记 blocked 不自动续推 / 其余 aborted→terminated）；成员终态感知由 DSH 内建结算通知承担（即时、携带终态全文），协调器不再生成逐成员通知；**父面唯一自产通知**是组全员终态后的一行 group-settled 信号，经 `deps.notifyParent` 效应器以 timer 延迟投递、**镜像 DSH 内建结算通道（`sendWaking`）语义**——父忙→`steer` 同轮紧随注入、父闲→`followup` 唤醒；步边界准入不打断流式响应；在线投递有顺序门控：协调器在父会话日志观察到组内全部成员的终态结算通知（`subagent-settled` 源、且到达于该成员终态之后）才放行；通知缺失时 1s 兜底。冷恢复使用同一组结算决策和信号队列，不把回放事实当作已观察到的成员通知，也不重新等待旧计时器。挂载层每条信号至多尝试 3 次，最终失败写审计 note，销毁时取消待投递项——此前的 outbox/busy 台账/turn-stopping 冲刷已全部退役（与 todo-driver 的边界竞争随之消除）；`resume_agent` 经 `sendMessage` 注入续推上下文并翻转 running（投递失败回退 blocked 并报错）；`terminate_agent` 运行中经 `interrupt`（ancestor 授权）真打断、非运行中仅簿记；催促/退避投递失败降级为 blocked 并审计；监督审计走冷安全通道（`src/shared/audit.js`）：每次状态迁移发出**结构化事实**——`weir/supervision/spawn`（成员登记）、`weir/supervision/seal`（组封口，含 memberIds）、`weir/supervision/settle`（终态定案，含 status/report）、`weir/supervision/resume`（续推）、`weir/supervision/terminate`（终止，含 reason）、`weir/supervision/group-settled`（组全员终态）、`weir/supervision/group-released`（失败批次释放组名）；另有一个兄弟事实 `weir/delegate/spawn`（创建窗口垫片的每次 spawn 记录，含派发通道等诊断信息）——监督重建的目录交叉检查以它的 lane 判定孤儿（DSH 0.2.1 起目录 mode 恒为 `continuable`，不再具判别力）：一次性/普通 continuable 子代不被误提升为受监督成员，无事实孤儿维持既有 promoted/recovered 语义。
- **监督注册表接缝**（`src/delegate/group-coordinator.js`）：协调器的注册表存储是实现细节，消费者只经状态机词汇的查询接口——`ownsChild(id)`（归属判定）、`memberOf(ref)`（记录浅拷贝、不含 `lastText`，供测试钉行为）、`snapshot()`（children/groups/meta 全拷贝，未 hydrate 时 meta 为 `null`）、`untrackedAgainstCatalog(entries)`（孤儿检测谓词）；成员/组记录形状由唯一构造函数 `createMemberRecord`/`createGroupRecord` 产生（registerMember/hydrate/rehydrate 三处收敛），终态判定与孤儿检测谓词各只有一份实现（`isTerminalStatus`/`untrackedCatalogEntries`）；一切查询返回拷贝——不存在任何能改写存储的导出通道（hydrate 是唯一 meta 写入点）。

### 根会话恢复与信号时序

- 新建、恢复或挂载已有根时先安装事件收集器，再启动恢复。创建监听器同步返回 `undefined`；普通对话无需等待审计目录。首次监督工具调用与同一父对象正在进行的恢复共享结果。卸载、根销毁或同 ID 更换对象时旧结果失效，子运行的结束不能替另一次运行证明可释放。
- 监督与工作树通过同一后台读者读取固定 `.weir/audit.jsonl` 的最后 256 KiB；从文件中段开始时跳过首行。损坏、非法 UTF-8 或缺末换行的行不作证据，保留其他完整行。缺失或窗口不全时，`supervised_status` 标出不确定，列出已知成员和未跟踪子代的目录活动，不推断没有成员、旧组从未发信或孤儿应当入组。旧批次不补发、不冷交接；新建组仍按正常流程运行。工作区审计不证明编辑权限，也不能替代 profile 私有回执和 Timeline 准入。
- 审计缺失、残缺、读取失败或被尾窗截断时，恢复仍会串行核对最多 32 个非活跃直属子代的日志（单次最多 600 ms，共用本轮 1600 ms 预算）。已知一次性或普通 continuable 派发不参与。只有目录唯一、子日志身份和父归属吻合、最新已提交回合正常完成且没有后续输入，`supervised_status` 才在复核目录活动后单列只读 `STATUS` 和 `REPORT` 摘要。它与监督登记可能不同，不改变登记状态，不据此续推、结算、补发信号或交接车道。活动冲突、超时或缺证时不展示未经核实的摘要。
- `group-settled` 信号除成员通知顺序门外，还必须确认同一批次已记录的关键监督事实均完成追加。失败时抑制这条信号并告警；1 秒通知兜底不能越过镜像确认。普通事件和工具结果不等待镜像，立即退出可能中断尚未结束的恢复。
- **终态与确认分开**：在线内存状态和 DSH 自带结算通知不等镜像；Weir 的结算通知、组唤醒和车道交接则复核当前父实例、成员运行及该批次追加回执。`supervised_status` 区分关键事实正在等待确认和确认失败；成员终态并不证明解绑或投递成功。未确认的写入不自动重做。
- **冷恢复复核**：即使已有 `settle`，也要核对唯一非活跃直接子代、已提交的最后回合、匹配的终态报告及后续输入。运行中、活性未知、目录冲突或有新激活时不凭旧报告唤醒或交接。目录和子日志订阅各限 600 ms，恢复读取共享 1600 ms 总截止。读取异常或超时时保留已知状态，后续查询可重试，迟到结果不生效。已记组信号不重发；交接仍需工作树在账本锁内独立验证。

## 边界与失败语义

- 回执保存冲突、失败、取消、权限失效或结果不明均不启动新子代，不从工作区审计补证，不同步重试。已经交给辅助进程的写入可能留下文件，不能视作回滚或启动成功。恢复证据缺失、损坏或矛盾时保留原会话和车道，按提示重新委派。

- **组结算事实不是送达回执**：事实在投递前记录。若写入后、送达前宿主中断，重启只要读到本批事实就不补发；看不到事实也不能证明之前从未送达（审计尾读有界、写入尽力而为）。因此不保证跨重启唤醒。组状态仍可用 `supervised_status` 查看；成员报告、终态和车道释放不以组信号是否被父会话接受为条件。
- DIRECT/SINGLE/FAN-OUT/PIPELINE 与 `quick` 的上述判据是模型提示词指导，不是运行时委派硬门；普通前台并发、逐项部分失败和子代抑制等硬行为仍由原有实现与测试保证。mock 场景不能证明真实模型质量或成本已经改善。
- `DELEGATE_INVALID_ARGUMENTS`：如 `tasks[1].agent` 与顶层 `category` 冲突，错误指出来源和修正动作。任何一项参数非法都在创建子代、Job、监督组与车道预约之前拒绝；只在这种情况下可安全地修正后重交整批。
- `resume_agent`、`terminate_agent` 都要求非空白的 `agent` 名称或 ID，恢复还需非空白 `context`。终止的可选 `reason` 必须是字符串，空白按省略处理，保留运行中断或仅记账各自的默认报告。
- 类别整链不可解析 → 显式 "category unavailable" 错误，点名类别与档位。
- **普通批量部分失败**：错误项含最佳可用 `label`（目标已解析则用解析标签，否则回退 `name`/`task_summary`/请求目标）、`status: 'error'` 与可读 `text`，不会丢弃成功兄弟。one-shot 错误只在错误携带真实已发布 id 时保留 `id`；continuable 错误同样只在已有真实发布身份时保留 `childId`，解析失败、spawn 前失败与容量拒绝绝不伪造 id。带 `childId` 的 continuable 错误在渲染中明确标记该子代可能残留且需要清理，即使 best-effort interrupt 失败也不会丢失这个身份。
- 只读代理的写/编辑调用 → 拒绝并注明只读原因；精选代理调 `delegate` → 深度限制错误。
- **保证**：子代理永不可再委派（拓扑深度恒为 1）。
- 一次委派内的工具面与命令上限来自同一份解析结果。已派发代理的工具目录不会被追溯拓宽；已撤销的命令从下一次判定起拒绝，不中断已发出的外部操作。已建立协调器的后续续推按最新设置判定。
- 精选 agent 整链不可解析 → 显式错误点名 agent 与尝试过的档位，**不回退**到继承路由；只有空链才继承。
- 停用目标不会出现在动态目标指引或错误的可用目标名单里；工具的静态示例不代表当前可用性。注册表级 `disabled` 不可被设置面解除（设置面只能追加停用）。
- `worktree` 参数：能力关闭 → `WORKTREE_DISABLED`；车道不存在 → `UNKNOWN_LANE`；车道不可派工 → `LANE_NOT_DISPATCHABLE`（附下一步）；已有写入者 → `LANE_BUSY`；spawn 失败时车道预留被回滚，不会卡在 `working`。
- **`mode` 互斥表**（均在 execute 入口、任何 preflight/spawn 之前拒绝，invalid-arguments 错误且零子代泄漏；`mode` 未知值同样拒绝）：

  | 组合 | 结果 |
  |---|---|
  | `mode: 'continuable'` × `run_in_background: true` | 拒绝（continuable 本身即异步，jobs 包装冗余） |
  | `mode`（任一值）× `group` | 拒绝（受监督组已隐含 continuable 成员） |
  | `group` × `run_in_background: true` 或子项提供 `group` | 拒绝（只允许在调用级设置监督组，不能后台派发） |
  | `mode: 'continuable'` × `worktree` | **允许**：隐式受监督派发（见「车道绑定 continuable 子代理以受监督运行」；此前因「车道假定恰好结算一次的 worker」而拒绝） |
  | `group` 名带保留前缀 `lane:`（无论是否带 `worktree`） | 拒绝（该前缀属于车道绑定 continuable 派发的隐式组名——换个名字） |

- **continuable 容量耗尽**（`ACTIVATION_LIMIT_REACHED`，池默认 8）→ 显式工具错误：点名容量上限、建议改用 one-shot 或等待在位子代结算；**不排队、不静默降级**，失败启动不留任何已发布子代理。
- **创建失败与已发布成员分开处理**：新派发的只读与车道守卫都在创建监听内同步安装，先于角色、工具限制和首条输入；安装失败由宿主拒绝创建，不把未发布子代登记为运行中的成员。已发布的同组成员仍走协调器的终止和回滚，车道提交若丢失预留则拆除已启动的一次性子代。
- **显式恢复取消**：`resume_agent` 把工具调用的取消信号与本次成员运行的取消信号合并，贯穿恢复消息的投递。在接收前取消并被投递端拒绝时，该次尝试恢复原 `blocked` 报告；如果期间已有终止等新裁决，旧尝试不能覆盖它。已被宿主接收的消息不承诺撤回。
- **黑板释放通知**：定时投递及每次重试都重新查找订阅者，不再向已替换的代理推送。等待父会话定位期间子代已经上线时，按实时忙闲状态送达，不再请求唤醒；本次挂载释放后，尚未发出的通知失效。

## 与编辑锁的关系

[编辑锁](edit-lock.md)随预设挂载，没有用户开关。父会话和它委派的子代理按同一根会话（`lineage`）共享租约归属，彼此不互斥。分派并行写入时仍要划分文件范围，不能靠编辑锁防止同组成员互相覆盖。

共享归属不增加权限。子代理仍受原有工具限制和车道写范围约束，不能自行调用 `edit_lock_acquire`、`edit_lock_release` 或 `edit_lock_watch`。不同谱系通过受管 `write`、`hash_edit` 或 `lsp_rename` 写同一文件时会争用租约；shell 和外部编辑器不受保护。

## 测试

- [私有回执准入](../../plugins/weir-harness/test/child-admission.test.js)经公开工具测试保存失败、原父不符、目录冲突、迟到观察释放、重定向、活角色变化、准备中换父或撤权、并发恢复与终止；[存储端口](../../plugins/weir-harness/test/child-replay-io.test.js)覆盖丢确认和关闭。安装版 `lane-resumable` 在原继承缺失、错父、损坏或普通消息试图唤醒 blocked 工人时，逐代比对完整子历史（包括 `session/end-seed`）、证据、绑定及 Git HEAD，再由原子代实际恢复和提交。另设 `WEIR_IT_LANE_NUDGE=1` 可验证真实催促后进入下一轮并给出阻塞报告。

- `test/delegate-arguments.test.js` 用冻结输入检查占位、单批差异、字段继承、互斥、声明示例及绑定次数。`test/supervision-tools.test.js` 检查非法参数不会请求协调器，以及终止的两种默认报告。
- [白名单守卫回归](../../plugins/weir-harness/test/whitelist-guards.test.js)通过真实设置服务和守卫验证接管、首次重载、并发更新、迟到回复、撤销、诊断及卸载。独立父进程限制无写者 FIFO 和读取挂起的测试时间；在真实辅助进程读取处暂停，核对其他设置仍可访问、超时回退与退出。子代冷恢复及同 ID 实例隔离见 `child-composition.test.js`。
- 单元测试：`test/` 覆盖参数校验、链解析（含死链报错）、变体选择、ESCALATE 重派、批量默认值；五个布局模块各有直测套件——`settings-overlay.test.js`（三层 append/去重语义与平台注入）、`target-resolver.test.js`（解析脊柱与「每次解析恰好一次覆盖层」）、`supervision-tools.test.js`（schema 形状与 depth 门）、`supervision-mount.test.js`（notifyParent 策略与 feed 路由，真实短定时器）、`audit-readers.test.js`（临时目录 JSONL 夹具），spawn 道轴由 `spawn-adapter.test.js`（装配形状/两种拆除语义/调用次序/禁用边角/CHILD_DENY_TOOLS 合并与 allow 不动/persona 契约装饰）钉住；子代提示词构成由 `test/child-scope.test.js`（`isDelegatedChild` 真值表、`childToolFilter` 合并与 restrictable 求交、`WORKER_CONTRACT` 逐字钉死）与各处「静态裸变量引用 + provider 抑制」的渲染断言（`core.test.js`/`delegate.test.js`/`worktree-surfaces.test.js`）及 `targets.test.js` 的 `renderDelegateTargetsSection` 组合一致性钉住；守卫采用「一个深核心 + 两个薄壳适配器」结构——`src/delegate/robash-guard-core.js` 收编全部跨壳共享策略（canonical 白名单 `DEFAULT_TABLES`、git 门控、`GIT_CONFIG_*` 拒绝、递归预算、重定向 sink 策略、`gateExecutable` 判定尾段、按壳键控的 `DANGEROUS_FLAGS` 与共享理由模板 `reasons`），`robash-guard.js`/`robash-guard-pwsh.js` 分别处理壳词法（Bash 将实际操作符与引号内字面参数分开；可证明为字面量的 Git pathspec 保留传入的字符，无法确定的参数形式拒绝；PowerShell 独立解析及展开别名）并各导出同一签名 `check(command, lists)`；`test/robash-guard.test.js` 与 `test/robash-guard-pwsh.test.js` 的语料覆盖放行、拒绝、字面参数语法和自定义列表；`test/robash-whitelist-parity.test.js` 缩为「`whitelist-defaults.json` ↔ `DEFAULT_TABLES`」单组比对 + 行内不得出现白名单键的既有不变式；`test/group-coordinator.test.js` 覆盖协调器全分支（组登记/禁插入/终态解析/催促/退避/耗尽/打断分类/resume/terminate/group-settled 信号渲染/失败批次释放组名/各投递失败降级）与挂载层（组派发、两阶段解析、回滚与组名复用、只读成员守卫、延迟 followup 投递）；**volatile 热更新**由 `test/delegate.test.js` 的四条 `hot reload:` 用例（提交后新委派的守卫行为与服务面立即改变、提交后新委派 fail-closed、提交不回溯收改已派发代理、dispose 退订）与两条挂载层用例（提交抵达**已建立**协调器、提交改变下一次受监督派发的只读面）覆盖；`test/group-coordinator.test.js` 另有 `setSupervision` 三条用例（收紧上限、重调退避而不动登记状态、忽略三个调参键之外的键）。
- 新增 `test/targets.test.js`：指引渲染（启用过滤 / 注册表顺序 / 空集合与全停用兜底 / 模板只引用已注册变量）；`target-resolver.test.js` 补 agent 链解析、`model` 覆盖、effort 支持度、报错 available 名单过滤；`settings-overlay.test.js` 补 `agentsNow()` 与 `disabledCategories` 合并；`settings.test.js` 补两个新键的解析与坏 JSON 报错。
- `test/worktree-surfaces.test.js`：`worktree` 参数的绑定、标签、契约、结算附带、spawn 失败回滚、`WORKTREE_REQUIRED`/`WORKTREE_DISABLED`/`LANE_BUSY` 透传，以及 spawn 道车道守卫在一次性与受监督两条通道上的挂载与 fail-closed 拆除。
- continuable 形态由三层钉住：`test/delegate.test.js` 的 `delegate continuable mode` 套件（保留互斥零泄漏（continuable×background、mode×group、保留 `lane:` 前缀组名拒绝）、未知 mode 值、立即返回 childId、混合批量、item 级双向覆盖、`ACTIVATION_LIMIT_REACHED` 显式文案、守卫失败后 catch 侧尽力 interrupt、工具面 object-rooted enum 与描述段）、`test/spawn-adapter.test.js` 的 continuable 道套件（start 形状/persona 双契约且无 SUPERVISION_CONTRACT/toolFilter 恒等与公共 deny 合并/守卫经 `agents.get(childId)`/缺 handle 逐字报错/守卫失败原样上抛附 childId/禁用快照边角）、`test/child-scope.test.js` 的 `CONTINUABLE_CONTRACT` 逐字钉死与三要点断言、`test/core.test.js` 的 doctrine 形态选择指引渲染断言；车道绑定 continuable 的隐式受监督派发由 `test/worktree-surfaces.test.js` 钉住（隐式组 `lane:<laneId>` 派发与成员登记、SUPERVISION_CONTRACT persona 与 `send_message` deny、车道契约与绑定提交、结果渲染点名隐式组与车道、显式 `lane:` 组名/mode×group 拒绝零车道动作、group×worktree 合法、混合批量顺序语义、活组再派拒绝、组终态后隐式名复用），端到端由集成场景 `lane-resumable` 钉住（见 [git-worktree.md](git-worktree.md)）。
- **公开工具缝的并发契约**：`test/delegate.test.js` 只经 `createDelegateTool().execute` 与 `output.render` 覆盖手动 deferred 的三项并发启动、3→2→1 逆序完成仍按输入返回、mixed one-shot/continuable 并发与两个有序投影、resolve/spawn/容量逐项失败、未发布项零伪造 id、guard 失败且 interrupt 失败时保留真实残留 `childId`、caller abort 后全部子代结算/拆除，以及单 prompt start/settle 整次错误；`consumer-gates.test.js` 继续钉住整批预检零 spawn，监督组/后台/车道隐式组由既有套件与 `worktree-surfaces.test.js` 回归。
- **上下文门槛文本回归**：`core.test.js` 钉住 DIRECT 主循环默认、四类委派收益、FAN-OUT 的实际并行收益与 PIPELINE 前置验证，并拒绝旧的默认 fan-out 文案；`delegate.test.js` 在公共 `DEFAULT_CATEGORIES` seam 钉住 quick 的适用前提，`targets.test.js` 验证该指引经公开渲染 seam 到达模型可见清单。
- **监督组通知回归**：`test/group-coordinator.test.js` 覆盖成员通知门控、1s 兜底与同名批次顺序；`test/rehydrate.test.js` 用确定性内存夹具在记录组事实后、安排通知前中断，对照事实保留与缺失，连续重建并验证补发去重（不是安装版崩溃实测）。`test/supervision-mount.test.js` 覆盖忙闲分流、有界重试、同名 FIFO、销毁和独立车道交接。
- **真实并发集成**：`delegate-parallel` 场景启动两个真实 one-shot 子会话；双方分别落盘到达标记并等待对方，形成任意进入顺序都成立的对称 rendezvous，串行首项则必然有界失败。断言检查两个 depth-1 子会话、双方握手输出、父面输入有序报告与干净退出，不比较墙钟耗时；绿色 trace/run 作为 replay fixture 入库。
- 集成测试：`delegate` 场景（父委派、子会话、结果回传，以及 quick 不再默认推销拆分）；`robash` 场景——只读子代理的受守卫 bash：放行命令执行、写命令拒绝、目标文件零损伤；`grouped` 场景——受监督分组端到端：批量派发、供应商错误成员退避续推恢复、成员正文经 DSH 内建结算通知（`subagent-settled` 源）送达父会话、一行 group-settled 信号到达、父 agent 观察到信号；`continuable` 场景——`mode: 'continuable'` 端到端：立即返回 childId、首轮结果经内建结算通知送达父会话、父 agent `send_message` 追问、子代带着既有上下文作答、第二次结算通知到达、父 agent 观察到两轮结果；`escalate` 场景（ESCALATE 重派与发现传递）；`background` 场景（后台委派：紧凑通知到达、报告全文不入父上下文、父 agent 观察到通知）；`terminate` 场景（运行中成员真打断（turn aborted）、组 settle 信号到达）；`rehydrate` 场景（两阶段重启：blocked 报告经内建结算通知送达、send_message 工具面契约、审计事实链含 resume 与 group-settled、重建后 resume_agent 复工、历史 group-settled 信号及结算事实不重复）；`child-prompt` 场景——子代首请求系统提示词无 `Orchestration Doctrine`/`Delegation targets`/`Worktree lanes` 段落、tools 载荷不含任何 `CHILD_DENY_TOOLS` 成员、persona 携带 `WORKER_CONTRACT` 关键句，且父面三者俱在（抑制只作用于子代）。
- **委派与编辑锁**：`filelease-lineage` 场景验证父会话持有租约时，有写权限的子代理可以写同一文件，其他谱系的写入被拒绝。见 [编辑锁测试](edit-lock.md)。
- `delegate` 场景断言父系统提示词含委托目标指引（含启用类别名与精选 agent 名）；新增停用场景：被停用类别既不在小节里，派发它又得到显式 disabled 错误且不出现于 available 名单。
- `preset-delegation-surface` 场景额外直接挂载两个生产预设声明，在禁用宿主原生委派工具的独立 profile 中检查真实请求目录，断言新 DIRECT/委派收益/disjoint-scope 判据与既有真实并发、部分失败提示均在场，并验证一次性委派及 continuable → `send_message` → 带原上下文的第二轮结果；`core.test.js` 保证指引不再推荐已移除工具。
