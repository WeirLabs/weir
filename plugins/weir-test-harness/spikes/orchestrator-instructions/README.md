# 主代理自定义指令：安装版生命周期回归

从仓库根目录运行（Node 24，DSH 0.3.0-rc.4）：

```sh
export WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
node plugins/weir-test-harness/spikes/orchestrator-instructions/run.mjs
```

可追加一个受信任的 `weir-harness` 包目录作为候选，默认使用同树正式包。这里需要两个 CLI 进程共用同一隔离 profile，不在常规单进程场景列表中。只用本地 mock，启动器输出 `.run-*` 目录；仅分享 `live.json`、`cold.json` 摘要，不分享 profile 或会话历史。每步数字是该来源新提交次数/通知数，不是累计历史命中次数。

- `live`：关闭学习，Host 设置提交并回读。空 → A → A；另一工作区的 `weir-creative` 首请求与普通委派、空插件 `standard` 预设对照；原 `weir` 会话改 B，装配后取消再重试，清空、重复、重设 A 并落盘。
- `cold`：回读 A，在恢复前改为 B，原生分叉和原会话各替换一次。原生压缩后改回 A，首次重建仅有 A，再清空。两阶段检查旧项目及个人模式样本未变、标记未混入请求。
- 反例：传入 `336a2fb6` 的正式包目录，空请求通过，首次写入被 Host 以字段不是 volatile 拒绝，进程非零。`node --test plugins/weir-test-harness/test/orchestrator-instructions.test.js` 另覆盖缺请求、插值、重复、残留与子代泄漏。
