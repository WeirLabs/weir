# Worktree 车道

> 在一个会话里把改动放进隔离的 git worktree 车道：宿主管状态、管检查、管合并前的一切判断，合并与清理遵循你选定的授权档位。

## 概述

多个子代理并行改同一个仓库时，最大的风险是互相踩写、把主工作区（可能带着你没提交的改动）弄乱，以及"改完了能不能合"全凭模型自觉。Worktree 车道把这条工作流做成**由宿主状态机驱动、严格由工具执行的管线**：每条车道是仓库内 `.weir/worktrees/<lane-id>` 的一个 git worktree，挂在自己的分支 `weir/<lane-id>` 上；车道的状态只由宿主工具改变，不合法的操作一律返回稳定的错误码；每个结果都带一个 `next` 字段告诉模型下一步，模型照做即可。

模型只提供意图（车道标题、可选的写范围、子代理任务），分支名、路径、base、依赖安装、合并前检查、合并方式全部由规则决定。新会话的授权档位默认是 **`auto-clean`**：模型调用合并或放弃工具时，宿主跳过确认卡，按检查结果执行并尝试清理 worktree 和删除分支。放弃时可能丢失未合并的提交。若要逐次确认，请先执行 `/worktree approve manual`。

## 用户可见行为

- **开车道**：主代理调用 `worktree_open({ title, scope? })`。首次使用时宿主向 `.git/info/exclude` 追加 `/.weir/`（带 Weir 标记注释，不改 `.gitignore`、不影响远端）。`.weir/` 是 Weir 的运行时目录（车道、账本、审计日志、笔记），从不需要版本控制，因此整体本地忽略；车道根若配置在 `.weir/` 之外，再追加该根目录一条，然后建分支与 worktree；仓库有 lockfile 时在后台安装依赖（车道处于 `preparing`，完成后通知主代理）。
- **路径预约**：省略 `scope` 与 `scope: []` 都允许车道内的任意路径，不预约任何路径，不允许写到车道外。要限制范围，就在创建时明确给出非空的仓库相对 glob。`worktree_scope.add` 不能为空，也不能把无限制车道改为受限车道。
- **派工**：`delegate({ ..., worktree: <lane> })` 把子代理绑定到车道。子代理提示词末尾自动附上车道契约（车道绝对路径、`workdir` 规则、写范围、"结束前提交"），子代理标签显示为 `<类别> · lane:<id>`。同一车道同时只允许一个写入子代理（`LANE_BUSY`）；只读精选代理可以绑定车道做调查，不改变车道状态。绑定车道的 continuable 子代理（`mode: 'continuable'` × `worktree`）以**隐式受监督组** `lane:<laneId>` 运行——终态契约、`resume_agent`/`terminate_agent`/`supervised_status` 全套可用（见 [category-delegation.md](category-delegation.md)）；`lane:` 是保留组名前缀，显式 `group` 使用即报错。
- **批量分派**：只有非空白的 `tasks[i].worktree` 才覆盖顶层车道，省略、空串或纯空白都会继承。混用有车道和无车道任务时，不设顶层车道，逐项指定。绑定失败不会退回无车道执行。显式监督组可跨多个车道；组和后台批量均先预约全部写入车道，再启动成员或 Job。
- **冷恢复与绑定交接**：重启后 `resume_agent` 只续推 blocked 的原工人。宿主核对 profile 私有回执和实时账本，重挂原车道的路径及写范围守卫后才允许执行。证据不全时提示重新委派，但不会释放原绑定、删除 worktree 或改变已有提交；应先保留现场，再按监督裁决与车道恢复流程处理。一次性可写 `deep` 升级到 `deep-plus` 时，只在账本仍为 `working` 且 `boundChild` 仍是旧工人的条件下原子换绑，写审计；最终仅按当前绑定工人的结算触发宿主检查。
- **评审与返工**：`landable` 表示前置检查已通过，不代表变更已验收；仓库验证只有配置且运行后才算通过。主代理评审通过后再 `worktree_land`；有问题直接 `delegate({ ..., worktree: <lane> })` 回原车道，无需请求合并再拒绝。写绑定进入 `working` 并清掉旧的 `landableTree`，主仓不动；返工工人结算后重新检查。失败的派发回滚原预约；合并卡片打开时拒绝再派写入者。`working` 指引点名绑定工人：运行中等待结算，`blocked` 时用 `supervised_status`，再 `resume_agent` 或 `terminate_agent`，不要轮询；`dirty` 时先检查并保留继承的未提交改动再提交。
- **追加写范围**：`worktree_scope({ lane, add: ["test/snapshot.test.js"] })` 只允许车道属主的主代理在车道空闲且可派工时调用。它只追加规范化、去重后的新条目，不改变车道状态及已检查的树，也不改动现有子代理守卫。与其他活跃车道有重叠则整批拒绝；原来未限范围（`[]`）的车道仍不限范围。
- **自动检查**：绑定车道的写入子代理到达**终态**时（前台、后台 job、受监督成员三条路径都覆盖；受监督成员的终态指 `completed`/`terminated`——`blocked` 不是终态，它是"待命"：车道保持 `working`、绑定保留，其他写入者仍被 `LANE_BUSY` 拒绝，`resume_agent` 就地续推后成员的终态报告才触发检查），宿主自动检查车道：有未提交改动 → `dirty`；HEAD 不在车道分支 → `branch-moved`；相对 base 没有新提交 → `no-commits`；都通过 → `landable`（启用验证时先跑验证）。结论以一条紧凑通知送达主代理，正文就是下一步，例如 `[worktree] lane fix-login-001 landable@3fa2c1 → next: worktree_land({"lane":"fix-login-001"})`。前台与后台委派把这条结论直接附在委派结果里。
- **可选验证**：仓库本地配置 `.weir/worktrees/.config.json` 声明了 `check` 时，宿主在车道里按顺序执行这些命令（首个失败即停、每条有超时、日志落盘），验证命令改动了已跟踪文件也算失败；未声明 `check` 是正常状态，不提醒、不报警。
  `worktree_check.verification_only` 省略或 `false` 时执行普通检查；`true` 要求已配置验证，否则返回 `VERIFICATION_DISABLED`。字符串（包括 `"false"`）不启动检查。
- **合并**：`worktree_land({ lane })` 依次做新鲜度校验、`git merge-tree` 无副作用冲突预检、主仓前置检查，手动档在输入框位置弹出批准卡片（分支、提交列表、diffstat、预检结论、验证结果）。只有选中 **Merge into \<base\> (--no-ff)** 才合并；"Not now"、自由文本、关闭卡片、取消、无应答方一律不合并（车道变为 `declined`，自由文本作为反馈回传）。预检期间若已有新工人绑定，或批准期间主仓或车道的 HEAD 已变化，宿主以 `STALE_LANDABLE` 拒绝合并并给出下一步；别的车道更新、当前空闲车道仅追加后续写范围，不会单独使合并结论失效。
- **收尾**：手动档合并成功后弹出第二张卡片，由你三选一：保留 worktree / 清理 worktree（保留分支）/ 清理 worktree 和分支。清理前先把车道里的 `.weir/` scratch 复制到主仓 `.weir/lanes/<lane-id>/`。移除**绝不静默 `--force`**：车道 worktree 有未提交内容时，卡片披露修改/未跟踪计数并明示破坏选项将永久删除它们——选中破坏选项即你的知情显式放行（按 `--force` 移除）；删除被阻止时以简洁原因报告（不裸显 git `fatal:` 原文），并给出确切的 `--force` 重试命令作为下一步。
- **放弃**：手动档下 `worktree_abandon({ lane })` 弹出确认卡片，同时选择清理方式；卡片写明"N 个未合并提交将永久丢失"，只有你选中"清理 worktree 和分支"才会强删分支。车道有未提交内容时卡片同样披露计数与永久销毁警示，破坏选项据此以 `--force` 移除 worktree（知情显式放行）；键入模式路径与自动档不强制移除有未提交改动的 worktree（显式键入 `--force` 除外）；`auto-clean` 按已授权档位删除未合并的车道分支。
- **自动授权**：`/worktree approve <manual|auto-keep|auto-clean>` 逐会话切换自动授权模式。`manual` 为手动档（合并/收尾/放弃三张决策卡片照常）；`auto-keep` 自动批准合并与放弃，收尾时清理 worktree 但保留分支；`auto-clean` 自动批准合并与放弃，收尾时清理 worktree 并删除分支。自动模式下模型仍显式调用 `worktree_land`/`worktree_abandon`，只是跳过卡片——动作与审计照常留痕；尝试清理 worktree，受阻时如实报告，不强制移除；档位决定是否保留分支。新会话的初始模式由全局设置 `worktreeAutoApprove` 决定（默认 `auto-clean`），会话命令覆盖之（投影折叠，重启回放恢复）。失效绑定的 force-reclaim 永不自动——对账未放行时一律回退手动确认卡。
- **Worktree 模式**：`/worktree on|off` 切换会话级模式。开启后主代理的写类工具一律被拒、shell 只允许只读命令（与只读子代理同一份白名单），写类委派必须带 `worktree`，否则 `WORKTREE_REQUIRED`。关闭只解除守卫，不影响已有车道。模式为可选纪律，车道能力不依赖模式开启。
- **车道看板**：根会话创建、恢复和每步开始时，宿主在后台发现仓库、核对账本。同一工作目录和车道根的在途预热合并，普通请求不等 Git。每次组装提示词只读当前会话已确认的内存快照。冷恢复首个请求可能看到 `pending or unavailable`，这不表示没有车道，也不授予操作权限；Worktree 模式的限制仍有效。确认后的下一次请求显示生效 `approve` 档位（`manual` 会询问、`auto-keep` 跳过卡片并保留分支、`auto-clean` 跳过卡片并删除分支）及每条活跃车道的 `id · state · next`，有订阅时追加 `· N watching`。仅在确认无活跃车道且模式关闭时隐藏。**看板 `weir:worktree-board` 和提示词段落 `orchestrator:worktree-lanes` 仅编排者可见**；绑定车道的子代理从[委派提示词](category-delegation.md)获得车道契约。
- **车道订阅**：主代理调用 `worktree_watch({ lane, states })` 订阅同仓库任意车道（包括别的会话开的车道）的一组**结论态**（过渡态 `preparing`/`working`/`checking`/`awaiting-approval` 不可订阅，报 `UNWATCHABLE_STATE`）。车道进入其中任一状态时，订阅者会话收到恰好一条通知并被续推（跨会话投递给订阅者，不是车道属主）；超时未到达也收到恰好一条过期通知——订阅是一次性的，命中或超时即自动解除，同一会话对同一车道重复订阅时旧订阅被替换。建立订阅时车道已在目标状态的立即命中；订阅随账本持久化，重启后未过期的继续有效。
  `states` 必须是非空数组，允许值见工具的结论态枚举。重复状态会去重，非法状态或空列表不会覆盖旧订阅。
- **用户命令**：`/worktree` 命令族让你不经过模型直接操作（见下表），GUI 按钮也都执行这些命令；你发起的 `/worktree land` 本身就是批准，不再弹卡片。

| 命令 | 作用 |
|---|---|
| `/worktree` | 车道看板（文本）；`--json` 输出结构化视图 |
| `/worktree on` / `off` | 会话 Worktree 模式 |
| `/worktree approve <manual\|auto-keep\|auto-clean>` | 逐会话自动授权模式 |
| `/worktree init` | 输出当前仓库配置与探测到的 setup/验证命令**建议**（不写入） |
| `/worktree init write <json>` | 写入你确认后的仓库配置 |
| `/worktree setup <lane> [--skip]` | 重试或跳过失败的 setup |
| `/worktree check <lane>` | 重新检查 |
| `/worktree land <lane>` | 你亲自合并（即批准） |
| `/worktree clean <lane> keep\|worktree\|all [--force]` | 收尾；尾部 `--force` 是你显式键入的强制移除（被脏内容阻断车道的唯一重试通道） |
| `/worktree abandon <lane> [keep\|worktree\|all] [--force]` | 放弃；不带模式时遵循当前授权档位；尾部 `--force` 同上 |
| `/worktree reconcile [--rebuild]` | 与 git 对账；`--rebuild` 从 git 现场重建损坏的账本 |

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `worktreeEnabled` | `true` | 总开关；关闭后不注册任何车道工具、命令、提示词段落与守卫，`delegate` 的 `worktree` 参数报 `WORKTREE_DISABLED` |
| `worktreeRoot` | `.weir/worktrees` | 仓库内存放车道的相对目录；越出仓库或指向 `.git` 报 `ROOT_OUTSIDE_REPO` |
| `worktreeMaxActive` | `4` | 每个仓库同时活跃的车道上限（`MAX_ACTIVE`） |
| `worktreeAutoSetup` | `true` | 开车道时自动安装依赖 |
| `worktreeWatchTimeoutMinutes` | `360` | 车道订阅的有效期（分钟，最小 1）；建立订阅时固化为该订阅的截止时刻，在线修改只影响之后的新订阅 |
| `worktreeAutoApprove` | `auto-clean` | 新会话的初始自动授权模式（`manual`/`auto-keep`/`auto-clean`）；会话内 `/worktree approve` 覆盖，在线修改对已切换会话无效 |

以上均为 volatile 配置，在线编辑对下一次操作生效。仓库本地配置（不入库，位于被 exclude 的车道根下）：

```json
{
  "setup": "pnpm install --frozen-lockfile",
  "check": [
    { "name": "typecheck", "run": "pnpm -r run check", "timeoutSec": 600 },
    { "name": "test", "run": "pnpm -r test", "timeoutSec": 1200 }
  ]
}
```

`setup` 与 `check` 都可选。未声明 `setup` 时按 lockfile 推导包管理器（`pnpm-lock.yaml` → pnpm、`bun.lock` → bun、`yarn.lock` → yarn、`package-lock.json` → npm）。命令只来自这个**本地、不入库**的文件，绝不从入库文件读取（避免"克隆陌生仓库即执行命令"）；`/worktree init` 探测到的建议必须经你确认才写入。

**推导命令的可执行方式**（仅针对推导；你显式配置的 `setup` 永远原样执行、绝不改写）：DSH 桌面宿主的 PATH 是最小化的（S21），裸 `pnpm` 很可能不存在，因此宿主在运行前解析调用方式——
1. **系统环境优先**：先在 PATH 与常见安装位置找该包管理器，尊重你自行安装的版本；
2. **DSH 捆绑运行时回退**：在 `<DSH_HOME>/dsh-runtimes/*/dependencies/` 中查找（pnpm 以捆绑 Node 的绝对路径执行 `pnpm.mjs`；npm 仅当捆绑 Node 目录内存在 `npm` 时；yarn/bun 无捆绑提供）；
3. **Node 注入**：执行时把解析到的 Node/bin 目录注入命令内 PATH 前缀，保证安装期生命周期脚本能找到 node；
4. **明确诊断**：两层都找不到时，车道进入 `setup-failed`，原因里直接给出三条出路（自行安装该工具 / 在仓库本地配置 `setup` / `/worktree setup <lane> --skip`），而不是只报 exit 127。

`--frozen-lockfile` 语义与 `--skip` 行为不变。

派生命令的文本按宿主 shell 生成（平台取自 `process.platform`，解析接缝可注入覆盖）：

- **POSIX**（darwin/linux 等）：`export PATH=<目录1>:<目录2>:"$PATH"; exec <argv...>`——逐字不变；
- **win32**（宿主 shell 为 PowerShell）：`$env:PATH = '<目录1;目录2;>' + $env:PATH; & '<argv0>' '<argv1>' ...; exit $LASTEXITCODE`——注入目录先在 JS 侧以 `;` 连成单串再整体单引号引用，argv 逐元素单引号引用（内部 `'` 双写），`&` 调用与 `exit $LASTEXITCODE` 承担 POSIX `exec` 的退出码透传。路径 dirname 同时识别 `/` 与 `\`（驱动器根 `C:\` 保持原样），bundled 回退在 win32 探测 `node.exe`（display 仍缩写为 `node`）。

## 设计细节

- **模块划分**（`plugins/weir-harness/src/worktree/`）：`state.js` 是纯函数状态机；`rules.js` 推导规则并解析 Git 输出；`reconcile.js` 决定账本与 Git 如何对账；`ledger.js` 管理锁与原子写回；`watches.js` 管理订阅。`git.js` 是唯一发起 Git 操作的模块，使用 argv 而非 shell，`dirtyCounts` 失败会拒绝，不推断为干净。`pkgmgr.js` 解析 setup；`runner.js` 对接宿主进程服务及会话沙箱。`lanes.js` 装配 `lane-core.js`（账本应用与检查管线，状态转移与命中订阅摘除共用一次原子写）、`lane-workflows.js`（决策与执行）和 `lane-views.js`（视图）。`guard.js` 执行守卫；`tools.js`、`command.js`、`projection.js`、`prompts.js` 适配各入口，`index.js` 负责组合。委派与车道共用 `../shared/terminal-evidence.js` 的子代理终态证据，`blocked` 不是终态。
- **状态机**：17 个状态（`preparing`、`setup-failed`、`ready`、`working`、`dirty`、`no-commits`、`branch-moved`、`checking`、`check-failed`、`landable`、`conflicted`、`awaiting-approval`、`declined`、`landed`、`kept`、`cleaned`、`abandoned`）。`landable` 记录 `HEAD^{tree}`；每次工具调用与面板刷新都会比对，车道内容一变即退回 `working`（与是否启用验证无关），保证你批准的就是实际要合并的那份内容。主仓离开 base 分支时，活跃车道叠加 `base-moved` 标记，`worktree_land` 拒绝，切回后自动解除。
- **迟到结论**：检查、普通对账、合并及放弃等待 Git 或卡片后，在原有账本锁内复核同一车道的状态、绑定、检查与批准记录以及完整状态历史，而不是比较全仓更新时间、历史条数或看板上的截断历史。手工检查发现新工人时返回 `LANE_BUSY`，`next` 点名当前绑定；普通对账跳过已过时的状态变更。普通放弃卡片的答复不能回收后来绑定的工人，也不能移除其 worktree 或分支；争议绑定仍需用户显式 force-reclaim。放弃先获准时，同一把锁覆盖 scratch 归档、worktree 移除、分支删除及结果写回；不在锁内等待用户。显式 `reconcile --rebuild` 也在取得这把锁后才读取 Git 拓扑，不会根据删除前的快照重新登记已经移除的车道。作废的结论不写入账本、不触发订阅；账本 v1 无需迁移，绑定 commit 的 nonce 条件更新不变。
- **异步证据**：`ledger.read()` 异步返回账本，`snapshot()` 只供展示，不能代替工具、绑定或恢复时的核验。宿主管理事务与 Git 调用，账本与锁、真实路径、配置、排除规则和检查日志的文件操作由 [io-entry.js](../../plugins/weir-harness/src/worktree/io-entry.js) 在独立进程执行。车道路径证明绑定本次执行、参数与会话；执行前异步准备，同步守卫在缺少证明时拒绝，批准后实际调用前再次异步核验，不回退到字符串前缀放行。
- **仓库查询失效**：检查被取消、会话被替换或本次授权被撤销时，丢弃本次查询结果，不清除其他会话仍在使用的仓库证明。仍有效的检查若遇到 Git 错误、目录不再是仓库或原路径换了仓库，旧证明即失效，目录恢复后也须重新核验。写入仅限指定工作树和获准范围。
- **scratch 归档**：同一 I/O 辅助进程通道先检查来源与归档，再请求提交许可。每棵目录树最多 1024 项（含根）、深度 32、普通文件合计 8 MiB，单次归档含排队限 5 秒。核对规范路径和目录身份，拒绝软链接、硬链接文件、FIFO、设备及不可读对象。逐文件原子替换并读回，比对完整来源及归档内容；不保证整棵目录一次性提交。失败时源保留，目标可能已有部分文件，先核对两侧再决定下一步。
- **逐动作授权**：工具和命令核对当前 Agent、Session、设置和投影提供者，以及会话模式、审批档位及来源。投影不可用不是默认同意。手动卡片只接受单一明确选项；自动收尾、显式收尾与放弃均在核对车道结论和绑定的账本锁内执行，不在锁内等待用户。合并、复制、移除、删分支是独立动作；准备 Git 路径和环境后，派发前再次核对锁、账本版本和对应证据。移除前复验分支、HEAD、脏计数与归档摘要；删分支前复验原分支尖端，不额外运行全仓 `worktree prune`。撤权不追溯撤销已经交付的动作，也不授权下一步。
- **移除范围**：自动收尾、显式收尾和放弃只移除获准车道的工作树。即使其他工作树也位于车道根目录下，或因磁盘暂时离线而不可访问，Weir 仍保留它们的 Git 登记、分支和内容。
- **并发边界**：锁约束遵守同一账本协议的写入者。路径和内容检查不是对任意外部写入者的系统级隔离；请勿在清理时另行改写车道、归档或仓库引用。卡片披露的是 Git 状态计数，并非未提交内容的快照。
- **范围语言**：仓库相对 glob 与写路径守卫共用匹配语义。`*` 匹配段内零或多个字符，`?` 匹配段内一个字符，仅占据整段的 `**` 匹配零或更多段（例如 `src/**/test.js` 也匹配 `src/test.js`）。无通配符的路径覆盖自身和子树。输入裁剪首尾空白，统一分隔符，去除 `.` 与重复分隔符；拒绝绝对路径、`..` 和空范围条目。已声明的范围用段级/字符级记忆化交集判断，不扫描磁盘：`store*.test.js` 与 `client-taste*.test.js` 可在同一目录并行，共同匹配一个尚不存在的文件也报冲突。未声明范围的车道没有写范围预约，仍沿用原有策略。
- **车道守卫**：`delegate(worktree)` 在子代理的同步创建窗口内紧随只读守卫安装车道守卫，不等首条消息入箱或激活返回。`tools.guard` 只能拒绝，拒绝文本给出正确的绝对路径：shell 必须带车道内的 `workdir`；写类工具（`write`/`edit`/`hash_edit`/`str_replace_editor`）的 `file_path` 必须在车道内、且在 `scope` 内；`lsp_rename` 对写入者一律拒绝（会改写引用文件，无法事前界定）；命令位置上的 `git checkout`/`switch`/`worktree`/`push`/`update-ref`/`symbolic-ref`、带重命名/删除标志的 `branch`、指向非 HEAD 相对引用的 `reset`、以及 `-C`/`--git-dir`/`--work-tree` 被拒。允许在车道里合并或变基 base 以解决冲突。守卫安装失败即拒绝创建，不登记未发布成员。已发布的同组成员仍由监督协调器回滚；车道绑定仍须在账本锁内提交预留。
- **服务与 realm**：worktree 模块 provide 预设服务 `weirWorktreeLanes`（`prepareBind`、`childSettled`、`modeOf`、`resolveArgPath`），按 S24 在 `delegation` 组 `isolate` 中列出，消费者 `delegate` 同组；`userQuestions`、`commands`、`connection`、`subprocess`、`shell` 等均为 host 层服务（S26 S-A）。
- **人机交互**：三类卡片都用 `ctx.userQuestions.ask` 的通用卡片 + Markdown `detail`，不声明 intent，也不挂工具调用 id（否则关闭卡片会把等待挂起）。卡片随发起它的工具调用而存在；重启或崩溃后，宿主在下一次对账时把仍处于 `awaiting-approval` 且发起进程已不在的车道转为 `declined`。
- **自动授权路径**：`approveModeOf(session)` 单点解析生效档位（投影 `approve` ?? `worktreeAutoApprove` 设置 ?? 模块默认 `auto-clean`），合并、放弃、面板 `view()` 和运行时看板共用。自动模式只旁路卡片、复用既有执行体：`land()` 不进 `awaiting-approval`（与 `/worktree land` 用户直批同路径），全部前置检查与冲突预检不变；最终结论复核、固定提交的 git 合并和写回使用和派工相同的账本锁（不在锁内等待用户），防止合并抢跑返工。合并成功后直接调既有 `cleanup()`（`auto-keep → worktree`、`auto-clean → all`）；`abandon()` 跳过确认卡按同映射执行，删未合并分支时结果摘要写明丢弃提交数；force-reclaim 对账未放行时无条件回退手动卡。审计复用 `land`/`cleanup`/`abandon` kind 加 `{ auto, approveMode }` 载荷；自动路径不经 `createAsk`，`worktree/question` 不发。
- **卡片通知**：ask 漏斗（`index.js` 的 `createAsk`）在调用 `userQuestions.ask` 之前，对白名单内的卡片 id（`merge` 合并批准、`abandon` 放弃确认）side-emit cordis 事件 `worktree/question`，载荷 `(session, { question })`——这是给系统通知特性（见 [notify.md](notify.md)）的**纯通知信号**：不写会话日志（冷读红线），监听器异常只记 `warn` 且绝不打断 ask；缺少 `userQuestions` 服务（`NO_PROVIDER`）时不 emit。白名单就是决策点：新卡片 id 默认**不**通知；`cleanup` 被刻意排除——它总是紧跟在用户刚答复的合并批准、或用户亲手输入的 `/worktree land` 之后。
- **通知**：宿主自动推进的结论经 `steer`（主代理忙）或 `followup`（空闲）送达，定时器延迟投递、有限重试，失败写审计；从不在会话事件监听器内同步续推（AGENTS.md §3.4）。
- **审计**：每次状态转移经 `src/shared/audit.js` 写 `weir/worktree/<kind>`（`open`/`setup`/`bind`/`checked`/`check`/`invalidate`/`ask`/`decline`/`conflict`/`land`/`cleanup`/`abandon`/`reconcile`/`watch`；实际追加写范围另记 `scope`），JSONL 锚定在**主仓根**的 `.weir/audit.jsonl`，不写进车道；从不 `session.append`。
- **绑定 commit 审计补充**：绑定 commit 的成功与拒绝同样写 `bind` kind（载荷 `{ lane, nonce, child, outcome: 'committed' | 'refused' }`，拒绝时附 `state` 与 `reservationHeld`），补上原 `patchLane` commit 的审计盲区。
- **车道订阅**：订阅记录 `{ id, laneId, sessionId, states, createdAt, expiresAt }` 存于账本顶层 `watches` 数组（可选字段，旧账本读入补空，**不 bump schemaVersion**——旧版插件对同一账本读写时未知字段随深拷贝原样往返，平滑共存）。可订阅集合 `WATCHABLE = STATES \ TRANSIENT` 在 `state.js` 单源导出，工具参数校验与 spec 共用。命中判定挂在账本写回路径（`lanes.js` 的 `apply`）上：状态转移与命中订阅的摘除在**同一次原子写**内完成，写盘后统一投递，天然保证一次性——并发两个服务实例扫描同一账本时，锁后写保证只有一份摘除生效。过期采用“账本懒清理 + 每实例定时器”：建立订阅与每次刷新（`refresh`，即宿主加载路径）时为每条活跃订阅设 `expiresAt` 定时器（`unref`），触发时在账本锁内摘除，**摘除成功的一方投递过期通知**，另一方看到订阅已消失即罢手；重启加载时已过期的订阅直接摘除 + 写审计（`outcome: 'pruned'`），不投递、不触发命中。投递复用 `deliver()`（timer 延迟、steer/followup 分流、有限重试、失败审计），目标是**订阅者会话**（跨会话）；命中通知含车道 id、达成状态与 `nextFor` 建议，过期通知含车道与目标状态集合，均为英文模板。超时由 `worktreeWatchTimeoutMinutes` 统一配置，建立订阅时读一次固化为 `expiresAt`，模型无法经工具参数指定；订阅生命周期写 `weir/worktree/watch` 审计（`subscribed`/`hit-immediate`/`expired`/`pruned`）。
- **会话投影** `weirWorktree`：只折叠已有事件——`/worktree on|off` 与 `/worktree approve <档位>` 的 `command/run` 与配对的成功 `command/done`（失败的切换不翻转标记/档位）、`worktree_open` 成功结果的 `tool/result.meta`——冷读安全；投影形态 `{ mode, approve }`，`approve` 为会话自动授权覆盖（无覆盖为 `null`，解析时回退全局设置）。
- **面板数据**：`POST /api/weir-worktree/view` 查看仓库，`POST /api/weir-worktree/diff` 查看指定车道的差异。先找活跃 agent，再找已挂接的 Session，否则用 `sessionQuery.observeSession` 冷读，不激活 agent。冷观察限 1 秒，同挂载同会话的并发观察共享读取，只取会话目录、模式与批准档位；即使迟到也释放租约。无法确认会话时，查看返回 `SESSION_NOT_LIVE` 降级视图，差异返回 `400`。查看仍按原流程对账并保留审计，端点不写会话日志；显式操作走 `/worktree` 命令。
- **请求边界**：从进入插件起，正文最多 64 KiB、256 块，收包限 1 秒，含收包、冷观察和 Git 在内总计限 5 秒。每路最多 16 个在途处理；坏包、超量、超时、取消或卸载、繁忙分别返回 `400`、`413`、`408`、`409`、`503`。换会话实例或取消后不再发起后续 Git 命令，也不发布旧结果。不限制宿主预缓冲，不能抢占同步文件操作，也不会回滚或自动重做已提交的对账。与此不同，[会话状态](session-status.md)只在已有仓库证据时读取有界账本计数，不触发面板刷新。
- **历史车道展示**：超过两条车道时，面板一次列出本地分支及提交，枚举失败或输出不完整时报告不可用。保留全部车道行（新到旧），仍逐条核实路径。基线与车道分支均在本次枚举中时，按提交对复用领先、落后及变更统计；同一提交两侧均为零。其他基线仍交给 Git 解析。比较按活跃车道、`kept` 或仍有目录的车道、只保留分支的历史依次安排，同级新到旧，不按组数截断。
- **面板统计预算**：请求总限时仍为 5 秒。为请求体预留最多 1 秒、回包预留 200 毫秒，从读完请求体起算，冷观察、对账和读取车道后，只用 3.8 秒内的剩余时间补统计。每次最多并行比较 3 组；到期不再派发，并请求终止本次未完成的统计命令。已确认的字段保留，失败或来不及确认的字段为 `null`。单独查看 diff、文本看板和 `/worktree --json` 不受这项统计预算限制。展示结果不作为变更授权。必要的仓库探测或文件读取过慢时，请求仍可能超时。

## 界面（Web GUI）

| 位置 | 内容 |
|---|---|
| 会话列表行 `sidebar.session.row.leading` | 分支标记沿用 `weirWorktree` 投影；已开过的车道不等于当前活跃数 |
| [会话面板 › Weir](session-status.md) | Worktree 行显示已确认的模式、本会话未结束车道数、待批准数与基线变化。多项时分行显示，空闲时省略零值。点整行打开或聚焦本会话的仓库看板，不执行命令；右栏目标不匹配时只读。基线变化时，输入框下方显示临时提示（交互卡接管时移至顶栏），批准仍在原卡片处理 |
| 右侧栏页签 `weir-worktrees` | 车道看板，自上而下：仓库信息卡（基线分支 chip、git 版本、验证状态——启用时为 ✓ + 命令数，未启用或读取失败时附「验证配置…」入口——本地忽略状态 ✓/⚠）、工具条（刷新、验证配置、历史折叠、Worktree 模式开关）、逐车道卡片、历史分组（分隔线 + 可折叠「历史（n）」，卡片略降不透明度）、未托管 worktree 脚注。页签在向导胶囊与标签 chip 两层都显示专属分支分叉图标（16×16 stroke glyph，`currentColor`），chip 为「图标 + 标题」 |
| 车道面板工具条 | Worktree 模式开关：常驻；关闭为描边 chip，开启为实心主题色徽标，点击执行 `/worktree on|off`；车道不可用时不隐藏、置灰，悬停提示说明原因。自动授权三档切换（`manual`/`auto-keep`/`auto-clean`）与之并列：显示会话生效档位（会话覆盖或全局默认），点击执行 `/worktree approve <档位>`，车道不可用时同样置灰并说明原因 |
| 决策卡片 | 合并批准、收尾三选一、放弃确认（见上）；卡片 detail 以 GFM 列表排版——每条事实一个列表项、提交列表为两空格缩进的子列表、完整 diff 指引为斜体行（修复早期单行 `\n` 被 GFM 软换行合并为一段的排版问题） |
| 工具卡片 `tool.call.toolview` | 车道工具各有专属视图：头部为工具图标 + 本地化名称 + 车道链接 + 状态徽标 + 展开 chevron；正文为结构化行——状态迁移 from→to 徽标对、验证逐条 ✓/✗（失败附退出码 chip）、合并提交 mono chip + diffstat、冲突错误 callout、下一步 callout；diff 可展开。无持久化 meta 的旧调用回退为平铺输入/输出（同款卡片容器） |
| 设置页「Worktree 车道」组 | `worktree*` 六个设置键（含 `worktreeAutoApprove` 全局默认档位）；仓库本地 setup/验证配置的编辑入口在车道看板（「验证配置…」，读自 `/worktree init`，写回 `/worktree init write <json>`） |

- **车道卡片**：状态徽标 v2（圆点 + 状态色 12% 淡底、纯色描边兜底）、标题、基线移动警告徽标、相对时间；分支行（分支 → 基线、`↑n ↓n` 领先/落后 chip、`+x −y` diffstat 与文件数、车道 id 等宽缩写）；`reason` 与 `next` 分别是警示色 / 主题色的 2px 左边条 callout；验证逐条 ✓/✗ + 耗时秒数，失败附退出码 chip。操作按层级排布：主按钮至多一个（可合并时「合并…」、安装失败时「重试安装」）、次要描边按钮（重新检查、收尾选项）、危险按钮（放弃，二次点击转为实心确认）、幽灵按钮（改动、复制路径、跳过安装）；不可用操作置灰并附原因。合并与放弃保留二次点击确认。
- **刷新范围**：分区、临时提示与右栏看板共用 `/api/weir-worktree/view` 的在途读取。摘要只看 `ownedBySession`，空数组就是没有自有车道，归属缺失或矛盾时不借用全仓数据；右栏仍看全仓。挂载、聚焦、相关投影变化、手动刷新及操作成功后重新读取。仅观察范围内存在准备、工作、检查或待批准的车道时，每 5 秒刷新一次。读取失败后保留旧值并标过期，可从看板刷新。
- **等待或过期**：会话面板可先显示已核实的车道数；仅看摘要不会为历史会话枚举实时命令。看板首次读取失败可点「刷新」，再读失败时旧视图不能用于发起变更，先刷新核对。刷新不会重发合并、放弃或清理命令。
- **订阅呈现**：`worktree_watch` 调用与其他车道工具一样渲染为结构化工具卡片：订阅成功时正文列出所订阅状态的徽标与绝对到期时间（悬停显示 ISO 时间戳），立即命中时只显示「已立即命中」与命中状态徽标；`worktree_scope` 列出为后续工人追加的路径，去重后无新增时显示「写范围未变更」。车道存在活跃订阅时，车道卡片头部在相对时间前显示一个弱化的「眼睛 + {n} 个订阅」标记，悬停列出本地化后的订阅状态。
- **diff 展示**：行级底色（新增 10% 成功色淡底、删除 10% 错误色淡底、hunk/文件头 interactive-bg-solid）、等宽字体、radius-md 边框容器、最高约 280px 滚动。
- **数据通道**：会话标记读 `weirWorktree` 投影；车道详情读只读端点 `POST /api/weir-worktree/view`（diff 读 `/api/weir-worktree/diff`），不进会话日志；所有变更动作走 `/worktree` 命令。刷新时机：挂载、投影变化、手动刷新、以及存在过渡态车道时每 5 秒一次。
- **状态覆盖**：加载中（居中弱化）、能力关闭、不可用（callout 附原因）、空车道（居中大图标 + 标题 + 引导文案）、历史折叠、托管之外的 worktree 提示、读取失败保留上次数据并标注、配置读取失败、配置编辑内联错误（标签在上、输入框主题化）。
- **降级形态不崩溃**：端点的降级返回（`WORKTREE_DISABLED`、`SESSION_NOT_LIVE`）与完整视图同构（同样携带 `lanes`/`ownedBySession`/`unmanaged`/`repo` 字段）；端点数据在进入组件前经 `narrowView` 收窄（收窄失败按读取失败呈现），`summaryOf`/`needsPolling` 对缺失或非数组字段容错返回中性结果——任何畸形/降级负载都不会在渲染期抛错（曾因渲染期 TypeError 被壳层错误边界吞掉表现为面板空白）。
- **隔离**：每个界面注册在各自的 `ctx.effect` 中；视图代码经 `require.async` 到达（到达前渲染占位/平铺体）；右侧栏页签通过可选 `ctx.inject(["sidebarRightTabs"])` 注册，没有该包的组合其余界面照常工作。文案中英双语，仅使用主题 token（淡色底用 `color-mix` 并保留描边兜底）。

## 失效绑定回收

车道的 `boundChild` 正常由绑定工人的结算清零（宿主检查随之触发）。当属主会话死亡/失联、或宿主重启导致结算 fact 无人送达时，绑定可能残留为「僵尸」——车道卡 `working`，abandon/check/再绑定均被 `LANE_BUSY` 拒绝。三层防护：

1. **对账放行（自动，保守）**：`worktree_abandon`、`worktree_check`、再绑定因 `LANE_BUSY` 拒绝之前，宿主对绑定做只读活性对账。双方均无在线证据且审计读取完整时，核对同一属主和工人最后一条相关事实：terminate 或 `completed`/`terminated` 的 settle 才是终态，较新的 resume、spawn 或 blocked 不放行。无对应事实时，只接受身份匹配、最新回合已提交且没有后续输入的子日志 `STATUS: completed`。仅有旧助手文本、审计读取失败、文件替换或 256 KiB 尾窗不完整均不放行。子日志订阅最多等待 600 ms。放行走正常结算检查，并写 `worktree/reconcile-binding`。
2. **重启后的终态交接**：监督重建独立于结算审计去重。有可信 profile 记录且与当前 `working` 绑定、车道属主、路径和范围完全匹配时，宿主还须确认该子代是目录中唯一匹配的非活动直接子代、本进程没有活的子代化身、绑定记录中的旧宿主进程已确认退出，并读到与终态一致的已提交回合。仅有 `STATUS` 文本或审计、blocked、在线或未知活性、争议绑定均不放行。若最新匹配的已提交子代回合明确为 `aborted{parent}`，即使无 `STATUS` 或 terminate fact，确证原宿主退出并匹配属主与绑定后也可补记一次终止并运行检查；用户取消或未知取消原因不能替代此证据。恢复写入者会在同一账本锁内先声明当前宿主持有，避免与回收竞态；旧账本没有宿主证明时保守保留绑定。回收成功走普通宿主检查，重复启动不会重复交接；手工故障处理仍见第 1、3 层。
3. **强制回收（用户兜底）**：对账未放行时，abandon 确认卡展示对账结论（哪方被判存活、缺什么证据）并提供 force-reclaim 选项；用户显式确认后才结清绑定，审计记录 `forced: true`。check/再绑定不提供强制面——放弃车道是唯一逃生门。

在线受监督交接需同一运行已结束且关键追加得到确认；写回账本前在锁内复查属主、唯一绑定、宿主 PID、当前运行和车道配置。冷恢复补记父中断时，锁内等待终止事实的明确回执，复核宿主退出、冷状态和当前配置再清绑定。恢复出的 completed 同样需先确认；已存在的终态不重复追加。丢回执不等于回滚，不盲目重写，也不凭审计授权子代执行。

恢复写入者领取原绑定时，挂载的 `claimChildBinding` 除了核对账本，还把本次取消信号、父代理对象及委派方的同步复核带进同一操作。等锁期间父代理换成同 ID 的另一实例、操作取消或委派授权撤销，都不能更新 `boundHostPid`。最后复核在辅助进程获得写入许可前；已交付的写入不承诺撤回。`delegate-lane-commit.test.js` 用临时 Git 仓库、已退出的旧进程和真实账本锁对照正常接管与这三种拒绝。

**绑定 commit 权威化（与上面三层正交）**：上述回收路径清掉预留时，`delegate` 侧可能正握着一个尚未 commit 的旧预留（子代理 spawn 途中）。绑定 commit 在账本锁内做 CAS——`boundChild` 仍等于预留 nonce **且**车道仍是 `working` 才把 nonce 换成真实 childId；任一不满足即以 `LANE_RESERVATION_LOST` 拒绝，绝不让旧预留静默空转。拒绝时 `delegate` 先拆除刚 spawn 的子代理（一次性 `dispose`、受监督成员走既有组回滚的 `terminate`）再上浮错误——未授权的子代理绝不运行。commit 的成功与拒绝都写 `worktree/bind` 审计（载荷含车道、nonce、childId 与 `outcome: committed/refused`）。预留的两个合法清除者（force-reclaim 卡、`/worktree reconcile --rebuild`）语义不变；对账 `missing` 把车道转 `abandoned` 时即使 nonce 未清，commit 也因状态非 `working` 而拒绝。

## 边界与失败语义

- 前置条件不满足时 `worktree_open` 不创建任何东西：`NOT_A_REPO`、`GIT_TOO_OLD`（需要 git ≥ 2.38，`merge-tree --write-tree` 的门槛；低于它整个能力不可用而不是降级跳过预检）、`DETACHED_HEAD`、`MAX_ACTIVE`、`SCOPE_OVERLAP`、`BRANCH_EXISTS`、`ROOT_OUTSIDE_REPO`、`WORKTREE_DISABLED`。
- **区分非仓库与探测失败**：有工作目录时，只有 Git 明确报告找不到仓库才返回 `NOT_A_REPO`。Git 无法启动、配置无效、拒绝访问、所有权检查失败、超时或关键路径不完整会返回 `GIT_FAILED`；无法取得工作树列表时不猜测主仓位置，不创建车道。`GIT_TOO_OLD` 仅表示已读到不支持的版本。解决对应问题后可以重试。
- DSH 会过滤名称含 `KEY` 的环境变量，可能仅留下 `GIT_CONFIG_COUNT` 和 `GIT_CONFIG_VALUE_n`。Weir 仅在车道自己启动的 Git 子进程设置 `GIT_CONFIG_COUNT=0` 和 `LC_ALL=C`，忽略这组编号的临时覆盖并稳定解析诊断，不恢复被过滤的环境变量，不修改 Git 配置文件、宿主环境或用户终端。普通 Shell、setup 和验证命令不经过此 Git 执行器。
- 并发查找 Git 共享首次请求的单调时钟截止（最多 5 秒），后来者不会延长它。定时器提前唤醒时按剩余时间继续等待；共享查找超时后，即使结果迟到也不启动命令。单独取消一名订阅者不影响仍在期限内的其他订阅者。
- 查找 Git、解析 Windows 命令包装和准备 PATH 均计入命令总限时。读取 nvm 目录、常见安装位置和 DSH 捆绑工具的工作在独立只读进程完成，单次探测不超过 5 秒。工作树的 Git 命令仍由宿主进程服务启动，stdout 与 stderr 合计最多 2 MiB、4096 块。退出码、两路输出结束和可用的进程退出证明都要核对；输出超限、格式残缺或状态警告不证明文件干净、分支不存在或可以继续清理。合并超时后先核对仓库，不盲目执行 `merge --abort`。
- 绑定 commit 拒绝（`LANE_RESERVATION_LOST`）：预留在子代理 spawn 期间被回收（force-reclaim / `reconcile --rebuild`），或车道在对账中离开 `working`（如外部 `git worktree remove` 后转 `abandoned`）时，`delegate` 的绑定 commit 以该码拒绝——结构化 `{ code, message, lane, next }`，`next` 指向恢复方向（车道仍在可派发状态时是重新 `delegate`，车道消失/放弃时提示用户开新车道）；已被 spawn 的子代理在错误上浮前拆除（一次性 `dispose` / 受监督 `terminate`），账本绝不写入该 childId；拒绝与成功均写 `worktree/bind` 审计。
- `worktree_open` 与 `worktree_scope` 的输入与预约拒绝保留结构化错误 `{ code, message, lane?, next?, data? }`：
  - `MAX_ACTIVE`：`message` 逐条列出活跃车道的 `id · state · 建议`；`data.lanes` 为 `{ id, state, hint }[]`。`next` 为 `{ waitFor: 'user', hint }`，优先点名一条 `landable` 车道并建议 `worktree_land`；没有可合并车道时点名一条活跃车道，建议等待或 `worktree_abandon`。每条非 `landable` 车道的 `hint` 也提供等待/放弃方向。
  - `SCOPE_OVERLAP`：`lane` 为冲突车道 id，`data.overlapping` 为 `{ scope: string[], laneScope: string[] }`，分别只列新范围与已有车道范围中参与重叠的 glob（只列存在共同匹配路径的 glob）。`message` 与 `next.hint` 建议收窄新范围以避开冲突 glob，或等待该车道结束再开车道或追加范围；`next.waitFor` 为 `user`。
  - `INVALID_SCOPE`：提供的 `worktree_open.scope` 或 `worktree_scope.add` 不是合法的仓库相对 glob 数组，或 `add` 为空数组。`next` 指明应修正的参数与合法路径格式，不给出未经修正的重试调用；拒绝不修改账本、不创建 worktree，也不写 scope 审计。
- `worktree_scope`：委派子代理报 `MAIN_AGENT_ONLY`，非车道属主报 `NOT_LANE_OWNER`，有写入绑定报 `LANE_BUSY`，非空闲可派工状态报 `ILLEGAL_TRANSITION`。追加与开车道在同一账本锁内检查活跃预约；拒绝或无变化均不写入账本、不写 scope 审计。
- `worktree_land` 的拒绝：`NOT_LANDABLE`、`STALE_LANDABLE`、`BASE_MOVED`、`MAIN_STAGED`、`MAIN_DIRTY_OVERLAP`。预检冲突不弹卡片，车道转 `conflicted` 并列出冲突路径；仅在 Git 确认合并冲突且仍有权限时尝试 `merge --abort`，中断不代表已经回滚。
- **结果待核对**：合并、移除、删分支已交付但超时、输出不完整或未确认退出时，报告 `GIT_FAILED` 和 `outcome unknown`，保留账本锁阻止冲突写入。已确认合并或移除的事实单独写回；不把分支删除失败写成删除成功。检查 Git 当前分支、提交、工作树列表、归档及账本，确认原写入者已经退出，再由用户决定后续动作，不自动重试。
- 移除契约（`REMOVE_BLOCKED`）：`git worktree remove` 被拒绝时，收尾不改变车道状态，放弃记录为 `abandoned` 并保留 worktree；两者都记录 `cleanup.blocked`，返回简洁原因（含脏内容计数，绝不裸显 git `fatal:` 原文）及确切的 `/worktree clean <lane> <mode> --force` 重试指引。若放弃已移除 worktree、但 Git 拒绝删除分支，则仍返回 `GIT_FAILED`，账本只记录已完成的 worktree 移除，不声称已删除分支。`--force` 只来自两处：披露脏计数后的卡片破坏选项，或用户显式键入 `--force`；自动授权与模型工具路径（工具无 force 参数）永不自行强制移除。
- 自动授权模式下失败语义不变：合并前置检查/冲突预检照原错误码拒绝；自动收尾/放弃删除受阻时**不强删**（收尾仍为 `landed`，放弃记录 `abandoned` + `keep` + blocked），可按重试指引手动收尾；`auto-clean` 放弃删除未合并分支时结果摘要写明丢弃的提交数；force-reclaim 永不自动批准。
- setup 被沙箱拒绝（如包管理器要写全局缓存）时车道进入 `setup-failed`，原因写明 "sandbox denied" 与 `/worktree setup <lane>` / `--skip`；不在插件里另造提权流程。无 shell 执行器的组合（win32 无 bash 行）报 `SHELL_UNAVAILABLE`。
- 对账：账本里有、git 里没有的车道转 `abandoned`（原因 `missing`）；车道根下 git 里有、账本里没有的 worktree 只报告，绝不删除。
- **账本写锁**：申请 `.lock` 使用单调时钟，预算 10 秒、最多 400 次尝试。只有竞争、检查时锁已消失或成功清理陈旧锁才让出事件循环，等最多 25 ms 再试。重试预算耗尽返回 `LOCK_TIMEOUT`，不进入写操作；该预算不是持锁期间 Git 操作的截止时间。
- 锁超过 30 秒不等于可删除。只有有效 PID 明确不存在（`ESRCH`）且文件身份和内容复验一致才清理。检查、删除遭拒，陈旧锁记录损坏、活性未知或身份变更时返回 `LOCK_FAILED`，不以超时推定授权。写回前和释放时复核本次锁；释放失败可能发生在写回之后，应核对仓库与账本现状及权限，不要直接删锁或重做操作。
- **账本容量**：单份 v1 原件最多 2 MiB，补齐缺省订阅后的紧凑 JSON 最多 1920 KiB，为 2 MiB 管道帧预留空间。读取兼容格式化旧文件，不因格式改写；有变更才发布紧凑 JSON。超过任一限制报 `LEDGER_TOO_LARGE`，不视为版本冲突或损坏，不据此备份或重建，需保留原件。[会话状态](session-status.md)仍只读 1 MiB，超量时计数未知，不清除动态看板的权威快照。
- **开车道容量预检**：在账本锁内按比 `preparing` 更大的无命令 `ready` 记录（含首次状态历史）试算，覆盖关闭自动安装和默认未找到安装命令两种情况。容量不足则在 `worktree add` 前拒绝，不追加车道或创建分支。预检不锁定后续可用空间；实际配置、安装输出或并发写入仍可能使后续写回超限，应核对 Git 和账本，不假定已回滚。
- 锁记录限 4 KiB。写入前复核锁和原文件版本，临时文件原子替换后读回核对。`CONFLICT` 表示版本不符；`PUBLICATION_UNKNOWN` 表示无法确认写入结果，保留锁阻止后续写入。先核对账本和 Git 现场，不要假定回滚或盲目重试。
- 账本内容损坏时保留原件，备份名为 `lanes.json.corrupt-<时间戳>-<摘要>`，普通操作报 `LEDGER_CORRUPT`；只有 `/worktree reconcile --rebuild` 会重建。
- 订阅的目标状态集合为空或含过渡态/未知态时报 `UNWATCHABLE_STATE`，不创建订阅（`data.watchable` 给出可订阅集合）；车道不存在报 `UNKNOWN_LANE`。
- **订阅命中时订阅者会话不在线**：命中即摘除，不持久排队重投。重新打开后，等看板确认再核对车道当前状态；需要立即核实时可用 `/worktree`。
- `/worktree reconcile --rebuild` 从 git 现场重建账本时**订阅随之丢失**——这是你显式发起的灾难恢复路径，在此声明；普通对账（不带 `--rebuild`）保留订阅。
- **已知限制**：守卫解析的是命令文本，不是进程级隔离——子代理仍可能用非 git 手段（如 `cd` 后用相对路径、或任意程序）写到车道外的仓库内路径；沙箱保证不写出仓库。车道必须位于仓库内（沙箱约束），跨盘隔离不在范围内。Edit Lock 采用"路径即身份"，不同车道是不同文件，跨车道冲突由合并预检和 `scope` 重叠拦截覆盖。

## 测试

- [收尾与实际派发边界](../../plugins/weir-harness/test/worktree-effects.test.js)：隔离 Git 仓库上的直接服务、真实挂载工具与命令；覆盖来源及目的地链接、FIFO、超量、审批和实例变更、合并后及移除后撤权、锁替换、未知回执与迟到的命令准备。

- `worktree-runner.test.js`、`process-path-lifetime.test.js` 和 `worktree-core.test.js` 覆盖慢查找、路径探测进程断连、先退出后收完输出、跨块字符和不完整 Git 证据。编辑锁转交集成 `filelease-wake` 另从目标真实出现时计时；已运行的仲裁器完成握手不代表文件已写入。

- [账本故障回归](../../plugins/weir-harness/test/worktree-ledger-faults.test.js)：[独立进程保护](../contributing/testing.md#宿主故障探针)下验证拒绝访问、反复消失、时钟停滞、竞争、锁身份变化、初始化失败释放句柄及损坏原件保护。
- [历史面板回归](../../plugins/weir-harness/test/worktree-endpoints.test.js)用临时 Git 仓库区分 539 条小记录与少量大记录，验证活会话和冷打开、保留分支及未托管工作树、新增后读回、超量拒绝、枚举期间换会话；[状态详情回归](../../plugins/weir-harness/test/worktree-status-detail.test.js)核实大账本的看板不受轻量计数失败影响。
- **同仓查询隔离**：`worktree-discovery-isolation.test.js` 在同一仓库给两个根会话分别分配车道，覆盖检查期间更换会话、取消、Git 失败、目录失去仓库身份、原位更换仓库，以及批准后禁用或卸载。只检查写入是否获准，不执行写入。
- [Git 探测回归](../../plugins/weir-harness/test/worktree-git-probe.test.js)：在临时仓库中模拟 Git 环境变量缺失，执行 `worktree_open`，检查分支、关联工作树、主仓身份、配置和面板；通过错误注入核对失败分类、脱敏与重试。macOS 从仓库根另跑安装版子进程服务，使用独立的临时 HOME 和 DSH_HOME，不挂载用户的 profile：

  ```sh
  APP='/Applications/DeepSeek Harness.app/Contents'
  T=$(mktemp -d) || exit 1
  HOME="$T" DSH_HOME="$T" TMPDIR="$T" ELECTRON_RUN_AS_NODE=1 \
    WEIR_WORKTREE_HOST_INSTALL="$APP/Resources/app.asar/dsh" \
    "$APP/MacOS/DeepSeek Harness" --expose-internals plugins/weir-harness/test/worktree-git-probe.test.js
  ```

- 单元测试：`test/worktree-core.test.js`（状态机全转移与非法转移、规则推导、对账、账本原子写/并发/陈旧锁/损坏、账本 `watches` 字段——无 watches 旧账本读入补空、条目形态非法判损坏、exclude 幂等、git 封装移除默认不带 `--force`、仅显式 `force: true` 追加（argv 对拍）、`dirtyCounts` 修改/未跟踪/忽略文件/缺失目录四象限、真仓库 add/precheck/merge/remove 与冲突不动主仓）；`test/worktree-watches.test.js`（订阅注册表纯逻辑：`WATCHABLE` 集合、非法/空状态集合拒绝、超时解析与 `expiresAt` 固化、替换插入、命中扫描、过期摘除、看板计数，及命中/过期英文模板文本）；`test/worktree-pkgmgr.test.js`（推导 setup 解析：系统命中与 Node 目录注入、系统有管理器但无 Node 时落到捆绑、捆绑 pnpm 经捆绑 node 执行 pnpm.mjs、npm 仅在捆绑 bin 含 npm 时、yarn/bun 无捆绑、双缺诊断、含空格路径引号、frozen-lockfile 语义，以及对本机捆绑运行时的真实执行校验）；`test/worktree-lanes.test.js`（真 git 仓库上的服务：开车道与各前置拒绝、后台 setup 成功/失败/沙箱拒绝/关闭、单写入者绑定与回滚、结算到 `dirty`/`no-commits`/`landable`、新提交使结论失效、验证顺序执行/首败即停/改写即败/`VERIFICATION_DISABLED`、批准合并与模板消息、四种不合并路径、冲突不询问、`BASE_MOVED`/`MAIN_STAGED`/`MAIN_DIRTY_OVERLAP`、卡片期间主仓变化不合并、孤儿卡片转 `declined`、用户命令合并免卡片、收尾三模式与 scratch 同步、删除受阻不强删但记录简洁原因 + `--force` 重试指引、键入 `--force` 重试清除脏车道、卡片披露脏内容后破坏选项知情强删（收尾卡/放弃卡对拍干净车道）、键入模式遇脏阻断且不 force、自动放弃遇脏只记录+报告（abandoned+keep+blocked → `clean --force` 清除，it-lane-087 形态）、放弃的未合并提交提示与取消、手删车道转 missing、未托管 worktree 不动、视图与合法操作、损坏账本显式重建、验证建议只建议不写入；订阅——命中一次后不再通知、跨会话投递给订阅者、已在目标态立即命中、过渡态/空集合/未知车道拒绝、重复订阅替换、超时摘除并投递过期通知、双实例过期竞态只投递一次、重启后已过期订阅静默清理 + 审计、看板 `· N watching` 与 view `watchCount`/`watchStates`）；`test/worktree-surfaces.test.js`（车道守卫判定表含命令位置与包装命令、Worktree 模式判定、投影折叠与引用稳定、工具 schema/meta/主代理限定/错误渲染（含 `worktree_watch` 无超时字段的 schema、`meta.worktree.watch`、`UNWATCHABLE_STATE` 渲染）、命令映射、spawn-adapter 车道守卫挂载与两条通道的失败拆除、delegate 绑定/标签/契约/结算/回滚/`WORKTREE_REQUIRED`/`WORKTREE_DISABLED`、主代理模式守卫只作用于主代理自身调用）；`test/worktree-endpoints.test.js`（面板端点会话解析：冷观察路径以冷 cwd 与冷折叠 mode 驱动视图并恰好释放一次租约、live 路径不触碰 sessionQuery、会话彻底缺失回 `SESSION_NOT_LIVE`、diff 冷路径与 400 形态）；`test/worktree-ask-notify.test.js`（ask 漏斗的通知 side-emit：`merge`/`abandon` 白名单 emit 携带会话与问题、`cleanup` 与未知 id 静默、缺服务拒 `NO_PROVIDER` 且不 emit、监听器异常只告警）；`test/audit.test.js`（审计根目录锚定）；`test/settings-fields.test.js` 与 `test/client-settings-page.test.js`（五个设置键的 FIELDS ↔ patch 行 ↔ 设置页对齐）。
- 绑定 commit 权威化：`test/worktree-commit.test.js`（stale-nonce（force-reclaim）/ `reconcile --rebuild` / 外部删除转 `abandoned` 三种拒绝与账本不变式、成功与拒绝的 `bind` 审计载荷）；`test/delegate-lane-commit.test.js`（delegate 层：一次性 `spawnBound` 在 commit 拒绝时先 `dispose` 已 spawn 子代理再上浮带 `LANE_RESERVATION_LOST` 与 `next` 的错误；受监督组 commit 拒绝触发既有组回滚——全部已 spawn 成员被 `terminate`、组名释放，车道恢复后重试可正常绑定 commit）。
- 派生 setup 的 win32 平台化：`test/worktree-pkgmgr.test.js` 的 `resolveDerivedSetup on win32` 组（PowerShell 命令形态、`;` 分隔 PATH 前缀、空格与单引号路径引用、反斜杠 dirname 与驱动器根保留、bundled `node.exe` 命中/缺失双向钉死）与真实执行用例（win32 宿主上解析真实 bundled pnpm 并把生成的 command 经 `pwsh -NoProfile -Command` 真实执行为 `--version` 探针断言 exit 0，管道 stdio 遇 EPERM 降级 `stdio:'inherit'`；非 win32 跳过）。既有 POSIX 命令断言全部显式钉 `platform: 'darwin'`（含 `test/worktree-lanes.test.js` 的派生 setup 用例——其 resolveSetup 走真实解析器）。
- 失效绑定回收：`plugins/weir-test-harness/test/worktree-binding-reconcile.test.js`（对账四象限——铁证+双亡放行 / 属主在线拒 / 子代理在线拒 / 无铁证拒，审计事件字段、childSettled 幂等；blocked 证据规则——blocked-only 铁证 + 双亡维持拒绝、blocked→completed 放行；终态结算语义——blocked 成员车道保持 `working`/绑定保留/再绑定 `LANE_BUSY`、resume→completed 走正常 childSettled 结算并触发宿主检查、blocked 成员 terminate 放行车道、重启重建 blocked 成员零补发且可续推）与集成场景 `zombie-lane`（属主死亡 + 铁证 → abandon 放行全链路）。
- 冷态交接：安装版 `zombie-lane` 从真实绑定快照与已提交子代日志重建两个崩溃切点（结算审计写入前、写入后），另用独立宿主进程实际提交 `aborted{parent}` 并在缺少终止事实时退出。恢复不启动子代、不依赖新的 child-end，均只检查一次。争议绑定仍保留，后续显式操作遵循原有对账及用户强制回收流程。
- 残留警示：`test/worktree-authority.test.js`（只读探针：真实权威上的 unknown 发布 + 留存锁、prepared 操作 + 活跃锁均报残留且读后字节不变；干净/缺失/损坏权威与坏参数一律静默）；`test/worktree-cards.test.js`（警示段双语对拍：收尾/放弃 detail 有残留时追加独立警示段并点名结算路径、无残留不渲染、按存在的种类组合计数）；`test/worktree-lanes.test.js` 的 `authority-residue warning` 组（收尾卡警示与静默、放弃卡 + 摘要警示且不阻断迁移、直接 cleanup 摘要警示、探针抛错绝不阻断、无注入时默认探针读取主仓真实权威且不改动字节）。
- 评审与范围：`test/worktree-lanes.test.js`（真实隔离 Git 仓库：`landable` 直接派工、失败回滚、旧提交不合并、手动卡片排他、新旧范围守卫、同目录不相交 glob、整批冲突拒绝与审计）；`test/worktree-core.test.js`（路径匹配与交集见证）；`test/worktree-lane-views.test.js`（逐次渲染生效审批档位）。
- 迟到结论与发布互斥：`test/worktree-lanes.test.js` 在真实 Git 仓库以两个车道服务实例控制探测返回、卡片答复和绑定顺序，验证旧检查和对账不覆盖新绑定、同长度历史不会误认成旧结论、放弃卡片不能移除新工人的提交、审批期间主仓 HEAD 变化不合并；反向验证合并发布持锁时新绑定不能插入、放弃完成 worktree 和分支删除前重建不能读取拓扑，以及分支删除失败时账本如实记录已完成的移除。另验证其他车道更新与本车道追加写范围不妨碍合并、过时检查不消费订阅、正确结算只送达一次。
- 自动授权：`test/worktree-lanes.test.js`（auto-clean 一键合并+清理、auto-keep 保留分支、自动模式冲突预检/删除受阻、两档自动放弃与丢弃提交计数、force-reclaim 回退弹卡、手动模式回归、审计 `auto`/`approveMode` 载荷）；`test/worktree-surfaces.test.js`（`/worktree approve` 命令映射、投影折叠 `{ mode, approve }` 含失败不翻转与重启回放）；`test/worktree-ask-notify.test.js`（自动模式不发 `worktree/question`）；`test/settings-fields.test.js` 与 `test/client-settings-page.test.js`（`worktreeAutoApprove` 三向对齐）。
- 契约指引回归：`src/worktree/contract-guidance.test.js`（受 lane 写范围约束就近放置；显式运行 `node --test plugins/weir-harness/src/worktree/contract-guidance.test.js`）：两类开启拒绝的结构化载荷、全部活跃车道及无 `landable` 回退、拒绝不改变账本或创建 worktree、写入契约三句指引与只读契约逐字不变。
- 集成测试：见 `plugins/weir-test-harness` 的 `worktree` 场景（端到端：开车道 → 委派 → 自动检查 → 批准合并 → 收尾，以及 Worktree 模式写入被拒）、`lane-resumable` 场景（车道绑定 continuable 子代理全链路：隐式受监督组派发 → blocked 待命期间无宿主检查（审计序证明）→ resume_agent 就地续推 → 车道内提交 → 终态结算至 `landable`）、`worktree-watch` 场景（订阅 → 车道到达目标态 → 订阅者被续推一次 → 手动再检查进入同一目标态不重复通知，账本订阅清空）与 `notify-worktree` 场景（合并批准卡片的系统通知全链路：真实 `worktree_land` → ask 漏斗 `worktree/question` 事件 → 真实挂载的 notify 模块投递到 PATH-stub 的平台命令；收尾卡片不通知）。
