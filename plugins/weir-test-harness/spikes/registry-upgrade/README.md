# macOS Desktop 原生安装与更新回归

常规打版不运行本探针。升级事故复验、维护者指定的专项及历史 `2.7.5`、`2.7.6 → 3.0.0` 才要求桌面证据。发布负责人保留各轮原始目录，按[发布指南](../../../../docs/contributing/releasing.md)在预演和正式打版时用 `WEIR_UPGRADE_EVIDENCE` 指向同一份 `matrix.json`（绝对路径）。设置后即强制校验，缺失或失败时停止发布，不得清空变量绕过。

**`3.2.4 → 3.2.5` 是指定专项。** 在 DSH Desktop **0.3.0-rc.5** 上分别运行 `mounted` 和 `idle`，两次都从公开的 `3.2.4` 升级到同一个 `3.2.5` 候选包。预演和正式打版都须设置 `WEIR_UPGRADE_EVIDENCE`，指向这两条回执组成的同一份 `matrix.json` 的绝对路径。不能以宿主更新准入结果代替。

专项要求：macOS 图形会话、Node 24、`/Applications/DeepSeek Harness.app`。按 Weir 目标版本精确匹配 Desktop：`3.1.0`、`3.1.1` 和 `3.1.2` 的 `mounted` 和 `idle` 均使用 **0.3.0-rc.4**，`3.0.x` 使用 **0.3.0-rc.1**，历史 `2.x` 回归使用 **0.2.2-rc.5**。这是独立测试窗口，不替换用户的 Desktop。不要在测试窗口手动操作；各轮顺序执行。

## 3.0.0 全新安装（仅 2.7.6 → 3.0.0）

按[发布流程](../../../../docs/contributing/releasing.md)准备候选包、只读 loopback registry、版本、SRI 和 `WEIR_QA_ROOT`，运行 `node plugins/weir-test-harness/spikes/registry-upgrade/run.mjs fresh --candidate-probe`。该模式拒绝指定源包或预期结果，在全新隔离 profile 用原生 `dsh plugin --profile desktop add weir-harness@3.0.0` 安装后首次启动 Desktop，不点击更新、不复用旧会话。`before.json` 此时是已安装目标版的启动检查点。`rpc-bundles.json`、`rpc-created.json`、`rpc-receipt.json` 和 `rpc-listing.json` 记录真实 Host 与新 Weir 会话；沿用下述能力、交互面板、资源字节和清理检查。仅成功后生成 `matrix.json`（单条 `run.json`），输出 `fresh: fresh-verified`。完整保留原目录，其他升级专项须提供升级矩阵。

## 历史 2.7.3 → 2.7.4 更新回归（OpenSpec 1.1）

从仓库或车道根目录运行：

```sh
node "$PWD/plugins/weir-test-harness/spikes/registry-upgrade/run.mjs" mounted
node "$PWD/plugins/weir-test-harness/spikes/registry-upgrade/run.mjs" idle
```

每轮用已安装 Desktop 自带的 `dsh plugin --profile desktop add weir-harness@2.7.3` 初始化 registry 基线。单独创建 `HOME`、`DSH_HOME`、Electron `userData`、workspace、pnpm store 和 Edit Lock socket；不拷贝个人数据，不安装开发 bundle，不登录或填写 API Key。只连接 `lsof` 和进程树确认为本轮启动的 loopback CDP；关闭时以本轮启动的 Desktop 身份、其进程组与存活子孙为唯一归属来源（重新挂父后沿用已记录身份），逐个复核 PID 身份后才发信号；命令行提及本轮 profile 路径不算归属，不使用应用名、进程组或个人 Desktop 端口发信号。`idle` 是没有挂载 **Weir** 会话、没有运行轮次的对照；Desktop 自己可以创建空白 `standard` 会话。`mounted` 通过本轮渲染器已认证的 `session/create` 创建旧 Weir 会话，用 `session/list` 和 capability receipt 证明已挂载，不调用模型。

驱动向原生插件面板的指定版本 Update 按钮及确认按钮发送 CDP 鼠标输入；记录浏览器 `isTrusted` 的点击。更新请求没有被注入、模拟或重放；CDP Network 只读取面板实际提交的请求和原始响应。可选参数：`WEIR_QA_FROM`、`WEIR_QA_TO`（确切版本）、`WEIR_QA_REGISTRY`（默认公共 npm，或 `http://127.0.0.1:<port>/` 私有 origin）、`WEIR_QA_EXPECT`（`rollback` 或 `applied`）。本次只验收默认公共版本；loopback 选项不启动或发布 registry，本次未运行。

## 预期结果

| 场景 | UI 和原生结果 | 已安装版本 |
| --- | --- | --- |
| `mounted` | 显示恢复旧版；pnpm 退出 `0`，`stage=enable` 因缺少 `renderTasteDelta` 失败；`restore` 将 `2.7.3` 装回，旧 Weir Agent 仍在线 | `2.7.3 → 2.7.3` |
| `idle` | 显示新版已运行；pnpm 退出 `0`，`stage=enable` / `application=applied`，没有 restore 或 restart | `2.7.3 → 2.7.4` |

只有上述断言和隔离进程清理均通过才退出 `0`。`product-rollback-reproduced` 是真实产品红灯，不是测试脚本报错；setup、意外结果及证据不全归为 `fixture-or-unexpected-result`，退出 `2`（无效参数/平台在创建证据目录前即拒绝）。两轮均校验原 Host 和原 Electron 窗口的 target、根 frame/loader 与文档 time origin 未变。

## 证据

脚本输出本轮绝对目录，默认位于本目录下的 `.qa/`（不入库）；`WEIR_QA_ROOT` 可指定独立的绝对父目录。2026-12-10 实测：`.qa/mounted-Hj16zK/` 与 `.qa/idle-Sppyx0/`。

- `before.png`、`confirm.png`、`outcome.png`、`after.png`：原生面板及结果；对应 JSON 记录界面原文。`before.json`、`after.json` 同时包含插件列表、磁盘 manifest 和 Host/窗口身份。
- `clicks.json`：定位、鼠标移动/按下/释放的数据包、DOM 的 trusted 点击收据。`session.json`：活跃 Agent / 预设和轮次状态。
- `native-rpc.json`：原生确认点击后的完整请求/响应（不记录认证头）。`update-result.json`：包括 pnpm exit code、阶段与诊断、`restore` 和适用时的 `restartReason`。`baseline-cli.json`：基线 CLI 的命令和退出结果。
- `cleanup.json`：进程身份、发送信号的 PID、退出状态、CDP / Host 端口与 lease socket 清理结果。

## 候选升级探针（显式启用，以 2.7.5 双源矩阵为例）

请先启动仅提供测试 tarball 的只读 loopback registry；下列命令从车道根执行。不要打开第二个测试 Desktop，也不要在窗口里手动点击。`WEIR_QA_EXPECT` 只用于以上诊断，不用于候选验收。

```sh
fixture="$PWD/plugins/weir-test-harness/spikes/registry-upgrade"
node --test "$fixture/candidate.test.mjs"

# 替换为实际 registry、确切版本，以及从发行打包产物独立计算的完整 SHA-512 SRI。
export WEIR_QA_REGISTRY='http://127.0.0.1:<port>/'
export WEIR_QA_TO='<candidate-version>'
export WEIR_QA_TO_INTEGRITY='<sha512-...>'
WEIR_QA_FROM=2.7.3 node "$fixture/run.mjs" mounted --candidate-probe
WEIR_QA_FROM=2.7.4 node "$fixture/run.mjs" mounted --candidate-probe
# 空闲对照（无旧 Weir 会话，不可替代 mounted）：
WEIR_QA_FROM=2.7.3 node "$fixture/run.mjs" idle --candidate-probe
```

公开 `2.7.3` / `2.7.4` 使用固定的已发布 integrity；用其它版本作为源时还须传 `WEIR_QA_FROM_INTEGRITY`。探针核对 registry 的精确版本元数据和 tarball 的 SHA-512，并逐个比对安装包文件 SHA-256 和总数。`pinned-packages.json` 保存两份文件清单；`before.json`、`after.json` 和适用时的 `restarted.json` 记录 native 来源及安装/选用状态，并报告已核验的 integrity 与文件数。

- **`restart-verified`，退出 `0`**：只有原生 RPC 和 UI 都明确告知目标版已安装、需重启，pnpm 成功且无 restore，磁盘才允许进入重启分支。探针按 PID 向已证明归属的隔离 Desktop 发出正常 macOS 退出请求；等到进程正常退出、监听器释放和旧 Edit Lock broker 自行结束（约一分钟），再用同一启动参数和同一 HOME、DSH profile、Electron userData 启动 stock Desktop。不重跑 `prepare()`、不重装、不刷新。无凭证环境的 Welcome 在每次启动出现时只走原生 Later。保留 `restart-quit.json`、`restarted-desktop.log`、`restarted.json` 和截图；核对新 Desktop/Host PID、窗口及同一目录身份。只要求旧会话记录仍可读，不要求旧进程或 fiber 延续，也不在待重启阶段创建新会话或做跨代写入。
- **`applied`，退出 `0`**：原生 UI 明确显示目标已运行，无 restore 或 restart；继续在原 Host、原窗口、原隔离 profile 验证。旧 mounted 会话必须仍在，不准用重启掩盖能力读取或面板失败。
- **`fixture-or-unexpected-result`，退出 `2`**：原生失败、恢复旧版（包括恢复本身要求重启）、目标未在磁盘、或任一后续断言不成立。`verdict.json` 保留原生 `native` / `restartReason`；完整结果/restore 与 UI 在 `native-rpc.json`、`update-result.json`、`outcome.json` 和 `outcome.png`。

两种通过都要求同一个用户显式覆盖（`notifyEnabled=false`、默认预设 `minimal`）仍有效。mounted 在更新前对旧会话执行一次离线 `/capabilities receipt`，再用 `session/rename` 写入唯一标题；在更新前及目标版生效后，对同一会话用只读 `session/events` 读取以 rename 序号为上界的同一页，比较 `session/title` 和配对的 `command/run`、`command/done` 完整记录。仅保留列表中的标题不足以通过；更新后不重跑命令、不重命名、不恢复旧 Agent。

- `candidate-seed.json` 的 `history` 和 `candidate-history.json` 保留原字段，新增 `events: { cursor, renameSeq, commandId, commandRunSeq, commandDoneSeq }`；`cursor` 与 `renameSeq` 相同。idle 不产生这些会话历史证据。
- `rpc-history-command.json`、`rpc-history-rename.json` 和 `rpc-history-{before,after}.json` 保存原生请求与响应（无认证头）及请求起始时间 `at`（Unix 毫秒，与 `native-rpc.json` 对照）。可按 `request.payload.args` 确认会话、读取上界及操作，再从 `response.body.result.value.records` 核对三条记录；命令完成记录的 `data.text` 必须与初次命令响应的 `result.text` 一致。

新建 Weir 必须读出非空、无降级的实际 capability receipt，并列出隔离用户 Skill marker。首次 trusted 点击「偏好与品味」才请求 `client.taste-page.js`；CDP 被动验证 HTTP `200`、未使用缓存、目标 revision 及与安装 chunk 匹配的响应字节。再打开可编辑的新建偏好表单，不保存。详见 `candidate-checks.json`、`candidate-*.json`、`rpc-*.json`、`candidate-panel.png` 和 `cleanup.json`。

探针不覆盖跨版本会话写入、模型对话、其它功能面、连续升级或独立的服务端模块归属。只有打包产物对应的完整真机矩阵才可作为升级专项证据，scratch 候选和单次 idle 对照不能代替。
