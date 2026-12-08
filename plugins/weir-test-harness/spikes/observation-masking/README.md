# Observation Masking：OpenSpec 2.4 验收

## 安装版 CLI

通过 DSH `0.2.2-rc.5` 的安装版 CLI、隔离 `weir-it` profile 和生产 `weir` 预设执行 `observation-masking`，**11/11** 检查通过。只固定 mock 模型的选工具脚本和 `configEditor.edit` 的切换时机；工具调用、设置生效、TokenMeter、Session 事件及持久化都由安装版运行时执行。触发阈值和回收下限仅在测试中压低；默认开关未预置。

| 验收项 | 本次观测 |
|---|---|
| 默认关闭 | 开启前上下文用量为 `0.365359375`，两个候选保守估计可回收 `1920` token；无替换，预设和模型请求均未暴露 `reread_observation`。 |
| 原子替换、即时减压 | 原始 `read` #20 和 `bash` #37 分别被 #79 和 #81 替换。#78–#81 是同一批次的两对原生 `compaction/prune` / `tool/result`；所有发布回调都看到 `tail=82` 及完整的新 surface。TokenMeter 从 `23447` 降到 `21381`，投递第一条事件时已下降。之后只发出一条不含内容的审计。 |
| 编辑锚点 | 旧但仍有效的 `read` #30 留在 surface。替换后直接使用它的原 `hash_edit` 锚点，成功编辑文件，没有重新读取；最近的 shell 输出及最新失败输出也没有被替换。 |
| 原文回查 | mock 模型从实际 model surface 解析指针，开启时、热关闭后各调用一次 `reread_observation({seq:37})`。两次 `message.content` 的 UTF-8 序列化 SHA-256 均与原始 shell 记录相同（`83228c8d…`）；原命令只执行一次，且其输入文件已改为另一份内容。未被遮蔽的序号 `0` 返回错误，不披露原文。关闭后无新增替换。 |
| 冷读 | 首个 CLI 退出后，另一个 CLI 进程以 SessionQuery `source: prepared` 打开原会话，未将其加载成活跃 Agent。108 条 canonical events、当前 surface、原始输出哈希与 `23934` token 均一致。 |

[锁定的 run/trace/trace2](../../test/fixtures/traces/observation-masking) 是同一安装版运行的两段记录。[负对照](../../test/observation-masking-replay.test.js) 分别注入 reader 泄漏、部分批次、关闭后回查内容损坏、重复 shell 执行、活动锚点编辑未落盘、冷 surface 恢复原输出；每个只触发预期的单项失败。装置测试 **412/412** 通过（含 replay、自包含和 trace schema 检查）；原生遮蔽、tracker、guard 和 Settings 相关产品测试 **192/192** 通过。

## 已安装 Web 渲染器：Chrome 回放

在真实 Chrome `158.0.8127.108` 中，使用安装版 Web bootstrap、`ConversationNodeAssembler` 与 Chat/Tool bundle，把同一 CLI 会话的原生事件送进 Chat。适配器通过 `file://` 挂载 stock 卡片，接入插槽、翻译和展开状态，不替换事件筛选或卡片正文。增量应用替换事件及从冷窗口构造卡片都保留 canonical #20/#37；移除原始结果，仅保留替换的负对照没有正文。Chrome 实际点击展开两张卡片，原始文件行和 `MASKING_ORIGINAL_ONLY: café 試験` 仍可见，不显示模型指针。[折叠截图](collapsed.png) · [展开截图](expanded.png) · [DOM、序号及安装产物哈希](browser.json)

因此中英 Settings 文案说明：遮蔽发生在**模型上下文**；Chat 卡片仍显示原始记录；助手可以回查而无需重跑工具；批处理减少前缀缓存失效；关闭只停止新改写，已有指针仍可回查。这里验证的是安装版 Chat 卡片和事件组装，不是完整 Desktop 壳或已认证 Web 会话；现有 GUI 返回 HTTP 401，未启动替代服务，未修改正式 profile。CLI 冷读与浏览器冷窗口分别验证持久化与渲染，不能互相替代。

## 复验（从仓库根目录）

```sh
node --test plugins/weir-test-harness/test/*.test.js

# 安装版 macOS CLI；产物仅落在隔离运行根、无需真实模型凭据
out="$PWD/.weir/masking-evidence"
mkdir -p "$out"
WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' \
  WEIR_IT_RECORD="$out/record" node plugins/weir-test-harness/run.mjs observation-masking

# 使用指向同一安装的 DSH_INSTALL_DIR、DSH_NODE_EXECUTABLE；截图目录必须尚不存在。
# WEIR_MASK_CHROME 可覆盖本机 Chrome 可执行文件。
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  plugins/weir-test-harness/spikes/observation-masking/capture-browser.mjs \
  "${WEIR_IT_ROOT:-$PWD/.weir/it-root}/observation-masking-native.json" "$out/browser-repro"

ELECTRON_RUN_AS_NODE=1 WEIR_MASK_NATIVE_PACKAGES="${DSH_INSTALL_DIR%/*}" \
  "$DSH_NODE_EXECUTABLE" --test \
  plugins/weir-harness/test/{observation-masking,context-guard,context-tracker,settings,settings-fields,client-settings-page}.test.js
```

原生浏览器输入由 CLI 当场捕获，不提交整个原始 Session（含测试 profile 的运行时上下文）；[浏览器记录](browser.json) 固定了本次输入的 SHA-256。重跑的 Session ID、路径和时间可变，断言使用事件关系，不要求捕获文件按字节复现。
