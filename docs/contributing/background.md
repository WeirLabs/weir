# 有界后台操作

[入口](../../plugins/weir-harness/src/background/index.js) 是插件内部 API，不是工具、远程服务或用户文件写入入口。挂载时只创建内存句柄；按挂载持有，不要按请求、文件或会话另起一套。预设卸载时调用 `close()`，它同步封门、撤销订阅并启动清理，返回同一 Promise；最多等 500 ms，不证明内核中任务已终止。

```js
import { createBackground } from '../background/index.js'

const tasks = createBackground({ profileContext, ownsWorkspace: root => roots.has(root) })
const isCurrent = () => live && session === currentSession && generation === registry.generation
const result = await tasks.run('workspaceRealpath', { root }, {
  generation, preheat: true, timeoutMs: 500, signal, isCurrent,
})
if (result.ok && isCurrent()) publish(result.value)
```

`profileContext` 使用来自宿主的稳定 `{ home, name }`，不能转发外部请求中的同名字段。`home` 和工作区根必须是规范的非卷根绝对路径，profile 名只允许 1–128 个 ASCII 字母、数字、`_` 与 `-`。`ownsWorkspace`、`isCurrent` 必须同步、只读内存、严格返回 `true`，不能把仅相同的 ID 当作同一挂载或会话。参数传普通数据，不传宿主对象。`isCurrent` 负责复核现行对象、代次、配置、授权；写必填，读按需提供。`await` 后发布、下次副作用之前仍须重验。后台工作不改变 `ctx.fs` 的沙箱、租约、审批或版本约束。

## 固定操作

所有调用返回 `Promise<{ok:true,value} | {ok:false,code}>`。失败没有异常原文、路径、凭据或正文。成功值可能是私有数据，不把它写入诊断。

| `run` 的操作名 | 输入 → 成功值 | 双端契约 / 子进程实现 |
| --- | --- | --- |
| `workspaceRealpath` | `{root}` → 已确认目录的真实路径；必须经 `ownsWorkspace(root)`。不是其他读写的授权 | `probe-contract.js` / `probe.js` |
| `workspaceGit` | `{root}` → `match`（附 `hint`）、`none` 或 `unknown`；检查当前目录与 Git 指向的元数据，不传原始远端。`unknown` 或探测失败均不能据以自动绑定 | `probe-contract.js` / `probe.js` |
| `boardInspect` | `{sessionId}` → 会话头投影、规范日志名与身份，或明确的问题分类；不读取完整历史 | `board-contract.js` / `board.js` |
| `boardCount` | `{sessionId}` → 同一身份及已核对的旁置条目数；只读，不创建、迁移或取得写权 | 同上 |
| `intentMatch` | `{text,matchers,suppressedMatchers}` → `{matched,suppressed}`；一条意图复用现有引文和抑制规则，文本最多 131072 个 UTF-16 单元，每个列表最多 32 项，每项 1–1024 单元 | `cpu-contract.js` / `cpu.js` |
| `sqliteReady` | `{}` → `true`；只检查内存 SQLite/FTS5，**不**表示真实库已就绪 | `taste-contract.js` / `store.js` |
| `tasteTier` | `{entryId,ownerId}` → `{revision,tier}`，读回现行状态 | 同上 |
| `tasteSetTier` | `{entryId,ownerId,expectedRevision,tier}` → `{revision,tier}`，仅限明确的当前权限；`ownerId:null` 表示全局 | 同上 |
| 偏好领域操作 | 通过 `TasteStorage` 调用固定的开库、查询、修改、捕获、代答、切片和传输操作；`tasteBatch` 仅限同一读取的内部续帧 | `taste-contract.js` / `taste-store.js` |

[偏好服务](../features/preferences-and-taste.md)在创建后台句柄时由已确认的配置指定可选 `tasteDirectory`，缺少已有库的被动预热不建库。领域操作由唯一存储进程执行，列表和快照在同一读事务内生成，每批行数据最多 1 MiB、合计最多 32 MiB，续帧绑定原任务、进程和截止，超限不能交付半份结果。原有独立 `tasteTier`、`tasteSetTier` 操作限已有、当前 schema 的默认 profile 私有库，不接收自定义目录。**不得用默认库替代自定义目录或未确认的根。**

扩展通道只用静态枚举、固定相对导入、受限输入与结果；不得透传 SQL、方法名、模块、命令或任意文件。写入需两阶段确认及对应的权威读回，不在 Host 留同步回退。依赖私有目录不被外部进程恶意换向，不提供通用路径防竞态沙箱。

[黑板](../features/blackboard.md)与工作区 Git 探测共用 `probe` 容量，协议独立。黑板操作在 `board-contract.js` 校验输入和结果，在 `board.js` 按固定操作按需加载读者。双端只接受 `{sessionId}`，辅助进程从挂载的 `profile.home` 推导 `sessions` 根。日志按 4 KiB 分块，首行须在 256 KiB 内结束，压缩输入最多 512 KiB。Host 只接收必要字段，仍须复验 ID、cwd、日志和目录身份。计数只对已就绪的根开放，探测限时 1 秒。失败不代表空板；不要从 Host 契约直接导入解压读者。

## 审计与监督恢复

[审计队列](../../plugins/weir-harness/src/background/audit-pool.js)独立于偏好单写进程，只允许向指定根的 `.weir/audit.jsonl` 追加一条事实或读取最多 256 KiB 的尾窗。每个 JS 全局环境最多两个辅助进程，同根串行。连续的等长尾读可共享一次读取（最多 32 个订阅），中间有追加时不能跨过它。单项从入队起限 900 ms，空闲 500 ms 回收。已要求退出却未确认退出的进程仍占名额和目标。

- 普通记录最多占 128 项、2 MiB、单根 64 项。派发、监督和尾读可使用保留容量；总上限为 256 项、4 MiB 记录、单根 128 项。不要依赖队列永不拒绝，或在超时后从 Host 补写。
- `createAudit(ctx)` 返回的函数立即发送事件。普通工具不等文件；依赖某条事实的调用方应等待该次调用并核对 `result.ok`。成功表示同一文件的追加内容和行界已经读回、文件已关闭，不等于 `fsync` 或跨进程事务。测试中的 `flushAudit(root)` 只覆盖调用当时在途的追加，不能证明先前已完成或被拒绝的单条操作。
- [监督恢复](../features/category-delegation.md#根会话恢复与信号时序)先收集事件，再在后台读尾窗和核对直属子代。缺失、截断、损坏或超时不等于空记录。只读观察不能补造监督关系或授权；旧批次不得仅凭缺证补发、解绑或交接。审计故障只更新本地计数，不递归写日志。

## 命令路径探测

[路径探测入口](../../plugins/weir-harness/src/process/path-entry.js)只接受 nvm 版本、捆绑运行时、可执行文件候选和 Windows 包装脚本四种读取。它不接收待执行的参数、Shell 文本或命令环境。按同一输入合并，单次至多 5 秒，最多两个进程，空闲 1 秒回收；退出确认与请求停止分开。不要把真实命令转移到这个只读入口。Git 和语言服务仍走宿主的进程服务，安装与检查沿用各自的执行时限。

## 预算与失败

- 每个 JS 全局环境共享上限：探测 2、计算 1、存储 1 个进程；包重载共享容量但不跨入口复用。各池最多 24 个任务、4 MiB 序列化请求，预热仅在队列少于 16 项时新增；同任务最多 32 个订阅。挂载间轮转，连续 3 次前台后优先预热。同一 profile、挂载、目标与非负整数 `generation`（默认 0）的相同读合并，运行中变化只留一次最新刷新。不同输入的独立 CPU 任务不互相替代。取消单订阅不取消其他订阅；后来的订阅不延长原始截止。
- `timeoutMs` 为 (0,5000]，默认 5000，从提交起计，含排队和启动。跨多次调用的整轮预算由调用者按单调时钟传剩余值。工作区探测执行超时后同目标冷却 60 s（最多 128 个近期目标）。没有自动重做。`INVALID`、`DENIED`、`STALE`、`CANCELLED`、`CLOSED`、`TIMEOUT`、`BUSY`、`BACKOFF`、`START_FAILED`、`UNAVAILABLE`、`CONFLICT` 均不可解释为确认不存在、授权或成功。
- 单写提交：辅助进程先 `BEGIN IMMEDIATE`，在锁内核对现行条目归属、存活及修订；向 Host 要求最终确认。Host 核对挂载、截止和 `isCurrent` 后才交付提交信号。交付前的撤销不发布；交付后只有匹配请求和预期修订的回执能证明成功。超时、取消、关停、断连或异常导致结果不明时返回 `UNKNOWN`，拒绝同条目已排队与新写入（`PENDING`）。以 `tasteTier` 读回当前版本和层级，确认后再接受**新的**意图；未确认前不盲重试、不声称回滚。这个读回证明现况，不声称已识别历史提交者。待核对集合跨同一环境挂载保留，满 128 个时拒绝更多写入，不淘汰未决项；不作为跨进程持久凭据。跨进程竞争由 SQLite 写锁与事务内修订比对裁决，重启后必须重新读权威版本。
- [进程边界](../../plugins/weir-harness/src/background/process.js) 只用 `process.execPath`、固定包入口与类别，环境仅显式给 `ELECTRON_RUN_AS_NODE=1`。stdin/stdout 为私有单在途、严格 UTF-8 JSON 行协议，单帧含换行至多 2 MiB，stderr 丢弃。不发布监听端点。任务被取消时主动终止；未确认退出的实例仍占容量。另有子进程内独立线程监听 fd 3：同步计算卡死时仅监听 stdin EOF 无法回收。入口、系统管道、运行时或 SQLite 不可用时按失败码降级，不退回宿主执行。

## 复验

macOS 从仓库根运行（`D` 换成 `load_workspace_dependencies` 返回的捆绑依赖目录）。全量测试的临时根用仓库外短路径，避免测试夹具向上发现开发仓库或触发 Unix socket 长度限制。每轮使用新目录。

```sh
D="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies"
T=$(mktemp -d /private/tmp/bg.XXXXXX) || exit 1
export HOME="$T" TMPDIR="$T" DSH_HOME="$T/dsh" DSH_PROFILE_DIR="$T/dsh/profiles/test"
export DSH_AGENTS_HOME="$T/agents" WEIR_EDITLOCKD_SOCKET="$T/lease.sock" PATH="$D/node/bin:$PATH"
node plugins/weir-harness/scripts/verify-background.js "$D/pnpm/bin/pnpm.mjs"
node --test --test-timeout=6000 plugins/weir-harness/test/background-*.test.js
node "$D/pnpm/bin/pnpm.mjs" --config.verify-deps-before-run=false --filter weir-harness run check
node "$D/pnpm/bin/pnpm.mjs" --config.verify-deps-before-run=false --filter weir-harness test
node_modules/.bin/tsc --noEmit --ignoreConfig --checkJs --module nodenext --target es2023 --lib es2023,dom,dom.iterable,esnext.disposable --skipLibCheck --strict --noImplicitAny false plugins/weir-harness/src/background/index.js plugins/weir-harness/src/blackboard/index.js plugins/weir-harness/src/capabilities/store/checked-contract.d.ts plugins/weir-harness/src/{file-lease,lease-broker}/node-contracts.d.ts plugins/weir-harness/types/*.d.ts
```

- 安装版 macOS DSH `0.3.0-rc.5`、Node `24.22.3`、pnpm `11.7.0`：[验证脚本](../../plugins/weir-harness/scripts/verify-background.js) 使用含空格的临时 profile 和工作目录；分别以 link 和临时副本 `pnpm pack` 解包的候选，在捆绑 Node、安装版 Electron Node 模式、Electron 父端突然断连及真实 headless 下跑 SQLite/FTS5，8/8 通过。每个组合核对 PID 消失；断连组合同时发起阻塞正则。仅靠 stdin 时断连后 2 秒仍能观察到进程，增加辅助进程本地生命周期管道后通过。
- 脚本只用信号 0 检查标记中的 PID，只有 `ESRCH` 确认消失。2 秒仍可见则报告退出未确认，不能凭可能复用的 PID 杀进程。末条 `tsc` 另核验后台 Host 入口与黑板组合的类型，不覆盖辅助进程内部。
- 入口验证使用隔离 headless 行、mock 模型和 `weir-harness/package.json` 解析锚点；临时打包跳过生命周期脚本，不是发布前 `prepack` 或正式预设验收。未测试 GUI、Windows、Linux、内核不可中断 I/O、用户安装升级、真实 profile 或后续模块接线。`check` 仅覆盖原有 `jsconfig` 配置图，新增入口另跑 `node --check` 和实际进程测试。
