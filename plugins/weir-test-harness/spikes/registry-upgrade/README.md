# macOS Desktop 原生更新回归（OpenSpec 1.1）

要求：macOS 图形会话、Node 24、网络可访问 npm，以及 `/Applications/DeepSeek Harness.app` **0.2.2-rc.5**。这是独立测试窗口，不替换用户的 Desktop。不要在测试窗口手动操作；两轮顺序执行。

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

脚本输出本轮绝对目录，位于本目录下的 `.qa/`（不入库）。2026-12-10 实测：`.qa/mounted-Hj16zK/` 与 `.qa/idle-Sppyx0/`。

- `before.png`、`confirm.png`、`outcome.png`、`after.png`：原生面板及结果；对应 JSON 记录界面原文。`before.json`、`after.json` 同时包含插件列表、磁盘 manifest 和 Host/窗口身份。
- `clicks.json`：定位、鼠标移动/按下/释放的数据包、DOM 的 trusted 点击收据。`session.json`：活跃 Agent / 预设和轮次状态。
- `native-rpc.json`：原生确认点击后的完整请求/响应（不记录认证头）。`update-result.json`：包括 pnpm exit code、阶段与诊断、`restore` 和适用时的 `restartReason`。`baseline-cli.json`：基线 CLI 的命令和退出结果。
- `cleanup.json`：进程身份、发送信号的 PID、退出状态、CDP / Host 端口与 lease socket 清理结果。
