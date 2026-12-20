# 旧会话升级探针（DSH 0.3.0-rc.4）

在仓库根运行，传入从公开 npm 获取的 `weir-harness@3.1.2` 原包；脚本固定校验 SHA-256。第二参数可传 `--seed` 仅生成对照，或指定已解包的候选 bundle 目录；默认取当前 checkout 的 `plugins/weir-harness`。需 Node 24、tar 和 DSH CLI。

```sh
WEIR_IT_DSH_EXEC='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' \
  node plugins/weir-test-harness/spikes/preset-upgrade/run.mjs /path/to/weir-harness-3.1.2.tgz
```

每次在本目录新建 `.run-*`，保留私有 HOME、profile、工作区及 `seed.json`、`upgrade.json`、`restart.json` 以便核查。使用生产组合、mock 模型及真实 Session Controller；不需要安装插件。替换包时保持相同的绝对目录，以免改变已选 Skill 的身份。不是 npm 安装器测试。

- 旧进程通过旧版命令和远程接口建立普通、文件、固定 Skill（创造预设）、手动修改选择、已退出、待切换六组。最后一组在模型调用期间切换，验证 pending 并 flush 后故意退出 76，避免 `step/end` 提升目标。无需编辑日志。
- 新进程在恢复源会话和四个原生分叉的首请求核对最后的段正文、撤回通知、宿主投影与独立选择。文件组额外取消一次未提交的装配、重试、再请求和原生压缩；复查个人及项目文件字节。主请求共 12 次，八次需撤回。再起新进程重新恢复和分叉，10 次主请求均不应新增撤回。
- 反例：在只删旧模块及挂载、不加撤回的候选副本上，文件组首次分叉请求后报 `file: stale instructions`。不得把旧正文仍留在历史与旧来源仍然生效混为一谈。
