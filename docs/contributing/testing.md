# 测试

> 本文件是 Weir 测试矩阵与测试纪律的唯一权威：跑哪一层、什么时候跑、命令怎么写、装置为什么这样设计。

## 1. 测试矩阵

| 层 | 命令 | 期望 | 何时跑 |
|---|---|---|---|
| 静态检查 | `pnpm --filter weir-harness run check` | tsc checkJs 零错误 | 改 `src/**` 后 |
| 单元测试 | `pnpm --filter weir-harness test` | 全部通过（node:test + 自研 expect 门面） | 改 `src/**`、`test/**` 后；每次提交前 |
| 集成测试 | `pnpm --filter weir-test-harness run test:integration` | 全部通过（写入 `WEIR_IT_ROOT`，默认 `<仓库根>/.weir/it-root`，lane 内自动解析为 lane 内路径；headless launcher 失效时用 `WEIR_IT_DSH_EXEC` 走安装版 CLI） | 改预设组合、工具表面、续推/压缩/委派行为后；打版前必跑 |
| 装置单测 | `pnpm --filter weir-test-harness test` | 全部通过（`src/shell.js` 的平台 shell 契约） | 改 `plugins/weir-test-harness/**` 后 |
| 脚本单测 | `node --test scripts/*.test.mjs` | 全部通过（根目录 `scripts/release.mjs` 的纯逻辑契约） | 改 `scripts/` 后（CI 已跑） |

## 2. 测试纪律

1. **不要安装 vitest**——捆绑 Node 因 TeamID 签名无法 dlopen 原生插件；单测只用 `node:test`。
2. 新特性必须有对应层级的测试：纯逻辑 → 单测；涉及运行时行为（注入/续推/压缩/委派/编辑）→ 集成测试场景。
3. mock adapter 即严格供应商：会校验工具 schema 为 object-rooted；新工具 schema 不合规时 headless 测试直接失败，这是防线不是麻烦。
4. 测试装置镜像了预设的 realm 隔离结构，改动 cordis 分组时必须同步镜像到测试 patch。

5. **正式全量单测绝不能把 `TMPDIR` 放在仓库或车道内**：`skill-inventory`、`preset-package` 夹具会向上找到仓库 `.git`，把 `.agents/skills/shared` 和 `.dsh/skills` 写进项目。每次用仓库外新建的短路径隔离 HOME、DSH_HOME、DSH_AGENTS_HOME、TMPDIR、profile 和租约端点。仅集成装置的 `WEIR_IT_ROOT` 自身可按规定使用仓库内新目录。依赖预先装好，捆绑 pnpm 加 `--config.verify-deps-before-run=false`，避免切换 HOME 触发重装。

## 3. 命令速查

```sh
# 日常
pnpm --filter weir-harness run check     # 静态检查
pnpm --filter weir-harness test          # 单元测试
pnpm --filter weir-test-harness run test:integration   # 集成测试
pnpm --filter weir-test-harness test     # 装置单测
node --test scripts/*.test.mjs           # 根目录脚本单测
```

`pnpm` 与 Node 的执行方式见 [development.md](development.md) §1（捆绑工具链不在 PATH）。

长跑测试：逐套件分开跑，输出落盘再 tail（勿把串行测试链塞进单个后台 job）。在 `plugins/weir-harness/` 下：

```sh
node --test --test-reporter=spec "test/**/*.test.js" > /tmp/unit.log 2>&1 && tail -5 /tmp/unit.log
```

### 宿主防阻塞守卫

仓库根执行，先按开发说明取得捆绑 Node 所在目录和 pnpm 脚本绝对路径（下例 `NODE_BIN` 和 `PNPM_MJS`），再在独立 shell 设置隔离环境：

```sh
t=$(mktemp -d /tmp/weir.XXXXXX) || exit 1
export HOME="$t" TMPDIR="$t" DSH_HOME="$t/d" DSH_AGENTS_HOME="$t/a" DSH_PROFILE_DIR="$t/p"
export WEIR_EDITLOCKD_SOCKET="$t/l" PATH="$NODE_BIN:$PATH"
run() { node "$PNPM_MJS" --config.verify-deps-before-run=false --filter weir-harness "$@"; }
run exec node --test test/host-blocking.test.js
run run check
run test
run exec node scripts/check-host-blocking.js --strict
```

`test` 自动包含正反例与默认 CLI；`check` 仍只做类型检查。默认 CLI 对错组、新增和 `stale`（未消费的旧项）均退出 1；`--strict` 不读基线，逐条打印文件、当前行和行为键，有命中就退出 1。严格模式在迁移期预计非零，不等于每项都已证实阻塞。

收紧间接调用规则时，用 `scanHost` 扫描模拟模块，核对每处调用或回调传参的操作名和次数；仅绑定、无关对象的 `native` 和 `fs/promises` 回退不应命中。再跑完整守卫测试，逐项核对默认 CLI 新发现的生产调用，不用新增基线换取通过。

按[开发说明 §3.12](development.md#312-宿主防阻塞边界)从注册入口核实调用者和执行进程。默认 CLI 只加载 `test/fixtures/host-blocking/*.json`，每个文件是行为键数组。修复 `src/taste/` 下的调用时，只从 `taste.json` 删除对应旧项并重跑；跨模块调用按命中位置归组，例如共享助手在 `shared.json` 收紧。禁止整表刷新或仅移动目录消警。必要的保留项变动须附边界证据及复验用例。

### 宿主故障探针

从仓库根执行（捆绑工具链同上）：

```sh
pnpm --filter weir-harness exec node --test test/host-fault-probe.test.js test/worktree-ledger-faults.test.js
```

`test/helpers/fault-probe.js` 的 `await runFaultProbe(fixtureURL, { input, timeoutMs })` 只用于可信的独立 Node 夹具。传小型、非敏感 JSON；夹具导出 `default(input)` 和可选的 `second(input)`。子进程从私有临时目录运行，HOME、DSH_HOME、DSH_PROFILE_DIR 和临时目录均指向那里，不继承用户环境。不要挂载真实 profile 或派生独立守护进程。

父进程负责总截止（默认 3 秒），超时强制终止子进程并报 `PROBE_TIMEOUT`；收到结果后仍等正常退出，提前退出或未处理拒绝报 `PROBE_EXIT`，关闭后删除本次目录。子进程每 5 ms 发送心跳；对持续等待的操作同时断言 `heartbeats > 0`、`secondBeforeResult` 和第二请求的实际 `second` 返回值，再检查主请求 `result`。同步阻塞自测应由父进程截断；不能用同线程超时替代，也不能据此推断安装版宿主已通过验证。

## 4. 集成装置要点

- **运行根**：默认 `<仓库根>/.weir/it-root`，从包位置解析而非 cwd，因此 lane 内运行自动落在 lane 内；产物不入库。显式设置 `WEIR_IT_ROOT` 会绕过并发咨询锁——调用方自负隔离。
- **安装版的写入拒绝检查**：运行器会清空测试根，只能指向本轮新建并确认真实路径、内容为空的目录。完整集成或 `hashline`、`editlock-hashline-negatives` 需让根目录位于工作区、`/tmp` 和 `TMPDIR` 之外，且没有 Git 祖先。macOS 可用 `R=$(mktemp -d /private/var/tmp/it-XX.XXXXXX)`，检查后设 `WEIR_IT_ROOT="$R"`、`DSH_PROFILE_DIR="$R/home/profiles/weir-it"`；另用 `/private/tmp` 下新建的短目录隔离 HOME、TMPDIR 和其余测试环境，取消 `WEIR_IT_RECORD`。把测试根也放进 `/private/tmp`（即 `/tmp`），本应被拒绝的测试文件就可能处于宿主允许写入的范围，后续版本冲突检查也会失真。请同时核对拒绝、原文件未变与过期版本三项，不要为此更改系统权限。
- **运行时覆盖**：`WEIR_IT_DSH_EXEC` 指定自包含 CLI launcher（如安装版桌面 CLI）；另有 `WEIR_IT_NODE`/`WEIR_IT_DSH`/`WEIR_IT_PNPM` 用于验证非安装版的 DSH 树。都不设时由 `src/launcher.js` 自动发现。
- **场景**：权威来源是 `src/scenarios/index.js` 的有序 `SCENARIOS`；新增场景 = 新增场景模块 + 索引登记一处。未知场景 id 是响亮失败，不是静默跳过。
- **镜像**：装置生成的 profile 名为 `weir-it`，只存在于测试根目录；它镜像生产预设的组合与 realm 结构，生产 `cordis.patch.yml` 与测试 patch 必须同步演进。
- 完整机制、场景清单与断言口径见 [integration-test-harness](../features/integration-test-harness.md)。
- **Decision 产品驱动（export leg 需显式开启）**：`plugins/weir-test-harness/spikes/decision/gui-product.mjs` 默认**跳过**导出验收；必须设置 `WEIR_DECISION_PRODUCT_EXPORT=1`，跨工作区矩阵另需 `WEIR_DECISION_PRODUCT_CROSS_WORKSPACE=1`，并显式指定 `WEIR_DECISION_PRODUCT_PORT=<空闲端口>` 与 `WEIR_DECISION_PRODUCT_EVIDENCE_ROOT=<新目录>`。未设 flag 的 PASS 不代表导出被覆盖；`exportFileCarriesNoForeignWorkspaceAlias`、真实文件校验和/权限与失败路径检查只在 export leg 内执行。
