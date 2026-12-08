# Structured handoff：安装版 headless 取证

运行时：安装版 DSH `0.2.2-rc.5`；独立测试 profile `weir-it-weir` 加载真实 `weir` preset，不加载测试装置的 host 层 Weir 镜像。两个场景的 `run.json` 和 `trace.jsonl` 均从修复后的通过运行原样复制。两次 DSH CLI 都退出 `0`、输出 `HANDOFF_BOARD_CONSUMED`，stderr 为空。

在车道根目录运行（runner 会重建运行根；未指定时使用车道内 `.weir/it-root`）：

```sh
export WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
WEIR_IT_RECORD="$PWD/.weir/it-handoff-record" \
  node plugins/weir-test-harness/run.mjs planned-compaction-handoff native-auto-handoff
WEIR_IT_ROOT="$PWD/.weir/it-handoff-control" WEIR_IT_WITHHOLD_HANDOFF=1 \
  node plugins/weir-test-harness/run.mjs planned-compaction-handoff native-auto-handoff
node --test --test-name-pattern='handoff:' plugins/weir-test-harness/test/assert-replay.test.js
node --test plugins/weir-test-harness/test/*.test.js
```

| 路径 | 修复前（`b6a19a00`） | 修复后实跑 / 夹具重放 | 遮蔽对照（修复后） |
|---|---|---|---|
| `planned-compaction-handoff` | 14/15 | 15/15；匹配 request id，仅一次续推；`compaction/end` seq 47 → 交接卡 seq 52 → `blackboard_read` seq 58 | 7/15；原生压缩完成，模型报 `HANDOFF_NOT_PRESENT`，未调用 `blackboard_read` |
| `native-auto-handoff` | 13/14 | 14/14；无 pending Weir 请求，同一 pre-step 注入、无额外 wake；`compaction/end` seq 61 → 交接卡 seq 65 → `blackboard_read` seq 69 | 6/14；原生压缩完成，模型报 `HANDOFF_NOT_PRESENT`，未调用 `blackboard_read` |

修复后 runner 退出 `0`（29/29）；修复前和遮蔽对照均退出 `1`。两份通过的 trace 分别有 114 和 126 行；卡片分别为 1,997 和 717 字符，首个压缩后主模型请求看到同一个原生 checkpoint 和一张卡，均没有自定义 Session 事件。

修复前两场景唯一失败项都是 `card carries both active and pending todos from the settled session`。`handoff-session-event` 的 `compaction/end.projectedTodos` 保留了宿主的原始值：`[{"content":"Finish the migration","status":"in_progress"},{"content":"Compare the checkpoint","status":"pending"}]`。安装版 `dsh-tool-todo/lib/index.js:63–95` 的 wire 直接返回 `TodoItem[] | null`；生产读取改用数组本身，未注册、未写入或新回合清空时不补造 todos。不改 todo-driver，不改场景断言。

重放对照在内存中逐一删除 Todos、复制一条已提交的卡片、引入自定义事件或改错黑板读取的 key；每个变异仅触发对应的原有断言。聚焦重放 12/12（含 8/8 变异对照），装置全套 404/404。产品聚焦单测 91/91，全套 3,566 通过、3 跳过、0 失败；`checkJs` 退出 `0`。安装版 DSH 的 `planned-compaction` 和 `pressure` 另通过 9/9。
