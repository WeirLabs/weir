# Observation Masking：安装版验收

## DSH Desktop `0.2.2-rc.5`：按后缀成本选批

安装版 CLI 在隔离的 `weir-it` 运行根中通过 `weir-it-weir` 挂载生产 `weir` 预设，对 `ed616399` 的实现运行 `observation-masking` 与 `observation-masking-high`，**17/17** 检查通过。只脚本化模型选工具、模型用量和切换开关的时机；`read`、shell、`hash_edit`、`configEditor.edit`、TokenMeter 和 Session 均由安装版运行时执行。测试只将回收下限改为 `2500`；未预置开关，其余相关设置保持默认。场景局部的只读 `llm/stream` 监听器从冻结的模型请求记录工具结果的内容哈希，不组装或改写请求。

### 同一候选布局，两档暖缓存压力

两场景使用不同 Session；候选依模型可见顺序为早期只读 shell、已被真实编辑取代的 `read`、较晚的只读 shell，分别距最新步 13、10、8 步。两边窗口均为 `W=1,000,000`，同路由已完成响应明确给出 `cacheReadTokens=20,000`、`cacheWriteTokens=0`、`outputTokens=60`；低压的 `inputTokens=29,000`，高压为 `429,000`。这证明产品/宿主处理了明确的暖缓存用量样本，不是对真实供应商命中率或账单的实测。

用原生 TokenMeter 的位置对齐节点与指针报价，从前往后穷举三个切点；不调用生产规划器。用整次请求用量 `C` 判定压力，`D` 是净回收估计，`S` 是改写后仍留在后缀的 token 数；两边 `K=30`、惩罚 `α=25`。

| 后缀开始位置 | 低压 `(D, S, K×D − α×S)` | 高压暖缓存 `(D, S, K×D − α×S)` |
|---|---:|---:|
| 早期 shell（#22） | `(3959, 6447, −42405)` | `(3960, 6481, −43225)` |
| 旧 `read`（#37） | `(3516, 2672, 38680)` | `(3517, 2701, 37985)` |
| 较晚 shell（#49） | `(1835, 2297, −2375)` | `(1835, 2320, −2950)` |

| 验收项 | 安装版观测 |
|---|---|
| 默认关闭 | 已超过 `32,000` 起点；开启前的模型请求仍含早期原文、不提供 `reread_observation`，也没有 Weir 替换或成功审计。 |
| 低压原子发布 | `C=49,496`（节点总计 `15,814`）：从 #37 开始的后缀胜出。`read` #37 → #96，shell #49 → #98；#95–98 是两对相邻的原生 `compaction/prune` / 指针 `tool/result`，每个发布回调都看到 `tail=99` 和完整的新可见序列。首个回调计量已降至 `45,980`；发布后只有一条成功审计，与独立报价的六个字段精确一致。 |
| 低压真实模型请求 | 只有两个获选结果换成指针。早期 #22 符合候选条件且回收量达标，但其切点为负收益，所以原文保留。活动 `read` #54、最新失败 #61、近期 shell #93 与用于核价的其他受保护读取均保持原文。随后用 #54 的原锚点成功执行 `hash_edit`，未重新读取。 |
| 高压暖缓存反例 | `C=449,496`（节点总计 `15,850`）：候选和收益仍成立，却因暖缓存超过 `200,000` 让路线而不改写。下一次冻结请求仍含所有原结果；Session 版本与计量不变，无 Weir 指针、批次或成功审计。Weir 的剪枝以相邻原生剪枝与 `[Weir masked observation]` 替换配对认定，不把其他原生剪枝算成遮蔽。 |
| 原文回查 | 模型从实际可见指针取出 `seq:49`；开启时、热关闭后均用真实 `reread_observation` 回读，关闭后不再写新指针。任意未遮蔽的 `seq:0` 返回错误且不披露原文。源命令只执行一次，之后输入文件已改；两次返回的 UTF-8 `message.content` 序列化 SHA-256 与原结果相同：`11f42d4aa44f7467941488fe66a6ef8de28b761f2e3701dbba47712fe560ac0c`。 |
| 新进程重开同一 Session | 首个 CLI 退出后，新进程用 `SessionQuery.observeSession` 确认 `source: prepared`、`wasLive: false`，并核对 125 条 canonical events、当前可见序列和 `49,060` token。再用 `agents.resume` 的 setup 挂载持久记录中的 `weir` 预设；遮蔽仍关闭，首个模型请求保留指针并调用真实回查工具，返回与上述相同的内容哈希，没有新遮蔽。这里的冷读指从磁盘恢复 Session，不是供应商疑似冷缓存；安装版单次运行入口的 `--session-id` 不接管带预设的会话。 |

### 复验（从仓库根目录）

```sh
# 不启动宿主，复验已提交的两段场景录制及负对照
node --test plugins/weir-test-harness/test/observation-masking-replay.test.js

# 安装版 macOS CLI；只写隔离运行根和录制目录，不需要模型凭据
out="$PWD/.weir/masking-evidence"
WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' \
  WEIR_IT_RECORD="$out/record" node plugins/weir-test-harness/run.mjs \
  observation-masking observation-masking-high

# 用 DSH 随附的工具链做包级检查（工具链位置按本机安装替换）
toolchain="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies"
export PATH="$toolchain/node/bin:$PATH"
node "$toolchain/pnpm/bin/pnpm.mjs" --filter weir-test-harness test
node "$toolchain/pnpm/bin/pnpm.mjs" --filter weir-harness test
node "$toolchain/pnpm/bin/pnpm.mjs" --filter weir-harness run check
```

[低压 run/trace/trace2](../../test/fixtures/traces/observation-masking) 保存一次 Session 的在线与重开证据；[高压 run/trace](../../test/fixtures/traces/observation-masking-high) 保存不同 Session 的对照。五个文件共 85,669 字节。刷新录制时先写到上述临时目录，不直接覆盖 git fixture：仅保留受测 Session 的预设选中、原生事件/计量、必要审计和模型请求观测，工具目录仅保留回查工具是否存在，正文保留有界前缀与原始内容哈希，不提交 workspace、完整历史或 profile。重跑的 Session ID、路径和时间可变；验收比较事件关系、用量、核价及同次运行的内容哈希，不要求新的记录逐字复现。

[回放测试](../../test/observation-masking-replay.test.js) **15/15** 通过：一次双场景回放加十四个独立负对照，每次只触发预期断言。对照覆盖默认关闭工具泄漏、早期切点误判、部分批次、审计成本错误、错误改写早期原文、缺暖缓存证据、高压误改写或误审计、开启/关闭后的内容损坏、重复执行源命令、活动锚点编辑未落盘、冷读还原出错误可见序列或读错内容。装置包测试 **425/425**；产品包测试 **3697 通过、8 跳过、0 失败**，静态检查通过。本记录不代表完整集成套件或 GUI 已重跑。

## 历史证据：已安装 Web 渲染器的 Chrome 回放

以下截图和浏览器记录来自较早的原生遮蔽验收，不是本次后缀成本场景的录制。在 Chrome `158.0.8127.108` 中，用安装版 Web bootstrap、`ConversationNodeAssembler` 与 Chat/Tool bundle 读取当时 CLI 捕获的原生事件。适配器通过 `file://` 挂载 stock 卡片并接入插槽、翻译和展开状态，不替换事件筛选或卡片正文。增量应用替换事件、从冷窗口构造卡片均保留原结果 #20/#37；移除原结果、只留替换的负对照没有正文。点击展开后仍显示原始文件行和 `MASKING_ORIGINAL_ONLY: café 試験`，不显示模型指针。[折叠截图](collapsed.png) · [展开截图](expanded.png) · [DOM、序号及安装产物哈希](browser.json)。

[浏览器采集脚本](capture-browser.mjs) 需要 CLI 当场导出的原生事件 JSON（不是压缩后的 replay trace）、同一安装的 `DSH_INSTALL_DIR` 和 Electron `DSH_NODE_EXECUTABLE`（`ELECTRON_RUN_AS_NODE=1`），以及尚不存在的输出目录。历史证据验证的是 Chat 卡片和事件组装，不是完整 Desktop 壳或已认证 Web 会话；当时现有 GUI 返回 HTTP 401，未启动替代服务或修改正式 profile。浏览器冷窗口与 CLI 冷读分别验证渲染和持久化，不能互相替代。
