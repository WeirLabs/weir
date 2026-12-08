# Structured handoff：安装版 headless 取证

运行时：安装版 DSH `0.2.2-rc.5`；产品基线 `dbd74f7`；独立测试 profile `weir-it-weir` 加载真实 `weir` preset，不加载测试装置的 host 层 Weir 镜像。两个场景的 `run.json` 与 `trace.jsonl` 都来自未遮蔽交接卡的运行。CLI 退出 `0`、两个应用场景都输出 `HANDOFF_BOARD_CONSUMED`、stderr 为空；**装置断言仍因 Todos 回归失败**。

在仓库根运行（两个测试根必须是专用目录，runner 会重建它们）：

```sh
export WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
WEIR_IT_ROOT="$PWD/.weir/it-handoff-control" WEIR_IT_WITHHOLD_HANDOFF=1 \
  node plugins/weir-test-harness/run.mjs planned-compaction-handoff native-auto-handoff
WEIR_IT_ROOT="$PWD/.weir/it-handoff-green" \
  node plugins/weir-test-harness/run.mjs planned-compaction-handoff native-auto-handoff
```

| 路径 | 遮蔽对照（真实原生压缩照常完成） | 未遮蔽生产代码 |
|---|---|---|
| `planned-compaction-handoff` | 7/15；模型报 `HANDOFF_NOT_PRESENT`，无 `blackboard_read` | 14/15；匹配 request id，一次续推、同一主会话读到正文 |
| `native-auto-handoff` | 6/14；模型报 `HANDOFF_NOT_PRESENT`，无 `blackboard_read` | 13/14；无 pending Weir 请求，同一 pre-step 注入、无额外 wake |

对照和未遮蔽运行的 runner 均退出 `1`。未遮蔽运行唯一失败项（两场景各一次）：`card carries both active and pending todos from the settled session`。查看 `handoff-session-event` 的 `compaction/end.projectedTodos`：实际 wire 是 `[{"content":"Finish the migration","status":"in_progress"},{"content":"Compare the checkpoint","status":"pending"}]`。`finishHandoffEvidence` 读取 `values.todos.todos`，而安装版 `dsh-tool-todo` 的 wire view 直接返回 `TodoItem[] | null`。装置没有改写这个值，也没有把缺失的卡片字段当作通过。修复生产读取后，用 `WEIR_IT_RECORD` 重新录制两个场景（只保留回放消耗的 `run.json` 和 `trace.jsonl`），再跑装置单测与回放。
