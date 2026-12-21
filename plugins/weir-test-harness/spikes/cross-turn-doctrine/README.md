# 跨轮系统段验收（DSH 0.3.0-rc.4）

在仓库根运行，Node 24、POSIX，使用装置的 launcher 发现规则。`OLD` 指向未修复的 `336a2fb6` 导出的 `plugins/weir-harness` 包目录，不是仓库根或 npm tarball。只使用可信本地代码。

```sh
export WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
probe=plugins/weir-test-harness/spikes/cross-turn-doctrine/run.mjs
node "$probe" --baseline "$OLD"          # 仅证明旧版复现，不是验收通过
node "$probe" plugins/weir-harness "$OLD" # 候选、旧包目录分别指定
```

正常验收强制两个预设执行独立自定义指令的设置、替换、清除对照。`--baseline` 默认跳过此对照（`skipped`）；对已支持自定义指令的基线，加 `REQUIRE_CUSTOM=1` 强制执行。未设置的可选键不出现在表单值中，清除后设置读回 `undefined`，系统段文本为空串。

基线要求两个真实主预设均发生 Timeline 6068→5544→6068、Todo 5728→5544→5728，正常验收对旧版应非零退出。正文摘要固定为上述基线去掉动态后缀后的宿主文本。

每次生成本目录 `.weir/run-*`，打印路径。仅使用其下临时 HOME、工作区和 headless profile，链接指定生产组合；只注册本地 mock 模型。不要发布整个目录（含宿主原生会话、链接和临时 ID）。脱敏证据仅为各模式下的阶段 JSON，按预设和模型请求顺序记录原生 step 序号、当前任务交接来源、段长度、历史条数、增量、运行时快照摘要、系统串长度与摘要。系统串按模型请求中所有 system 文本块用两个换行拼接，不代表缓存命中或计费。

- `timeline` / `todo`：工具接手并完成，普通追问和无 owner 追问各两步。核对模型声明、请求、提交事件及当前投影。Timeline 通过前台委派验证子代隔离、交付快照出现，追问时清除且更新计划快照。
  另在同一根会话对已完成叶子执行四次 `timeline_read`，核对实际参数、`tools/result`、下一请求中的结果和读前读后投影。混用任务、状态、上限及空 `report` / `annotation` 先报单独读取讨论或报告；仅混用任务与上限则报任务与状态查询冲突。保留原 `TimelineError`、`TIMELINE_INVALID_ARGUMENT` 和 `isError`；`native` 是原生错误前缀，`hint` 仅记录追加提示，不把提示当作宿主契约。随后分别用 `tree + task` 和 `tree + status + limit` 验证详情及叶子列表。
- `dual`：开启官方 allowTodo，当前指引由 Timeline 切到 Todo 再切回；另验用户取消和非 Weir 请求。
- `migration`：旧版写入后冷启候选；在 `agent/pre-step` 拒绝首次装配（不等同显式用户停止），重试只收敛一次。再冷启检查无重发，执行原生压缩并查 checkpoint、重建及后续静默。基线模式只在旧版重开，不证明升级。

比较 3.2.0 与新版时，两次都用正常验收命令，只换第一个包路径，保持脚本路径、旧包和宿主相同。按模式和预设比对首个主请求的 `cost`：`system` 为上述系统串，`tools` 为整个工具声明数组的 JSON，`toolCount` 为工具数，`delegateSchema` 为其中 `delegate.parameters` 的 JSON（不重复计入总量）。`chars` 按 JS 字符串长度，`estimatedTokens` 粗估为长度除以 4 向上取整，不是供应商用量。
