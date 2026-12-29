# Weir · weir-harness

Weir 是 DeepSeek Harness（DSH）的编程智能体预设。你说清想改什么，Weir 负责排查问题、按需分工、跟进改动并核对结果。重要的决定仍由你来做。

[看个例子](https://weirlabs.github.io/weir/?lang=zh#conductor) · [使用指南](https://github.com/WeirLabs/weir#readme) · [特性与配置](https://github.com/WeirLabs/weir/blob/main/docs/features/README.md)

## 安装 Weir 4.0.0（DSH 0.4）

安装范围为 `>=0.4.0-rc.1 <0.5.0-0`，已在 macOS arm64 的 DSH `0.4.0-rc.1` CLI 上通过无界面集成测试。从 0.3 升级前，请先看[备份与回退说明](https://github.com/WeirLabs/weir/blob/v4.0.0/docs/compatibility.md#从-dsh-03-升级到-04)。

1. 在 DSH 桌面应用的**插件管理 → 添加插件**中输入 `weir-harness@4.0.0`，点击**安装**。
2. 如提示重启，完全退出并重新打开 DSH。选择 **Weir** 预设，新建会话。
3. 打开自己的项目，说说你遇到的问题。比如，做平台跳跃游戏时可以这样问：

   > 这游戏跳起来有点吞键，尤其是跑到平台边上、还有快落地的时候。帮我调顺一点。

   [看 Weir 的示例回复和验证过程 →](https://weirlabs.github.io/weir/?lang=zh#conductor)

也可用终端安装。先将 `<profile>` 换成实际使用的 DSH 配置名称：

```sh
dsh plugin --profile <profile> add weir-harness@4.0.0
```

**仍在用旧版 DSH？** 请指定对应的最后兼容版，不要直接安装最新版：

- DSH 0.3：`weir-harness@3.2.5`（实测至 `0.3.0-rc.5`）。
- DSH 0.2.2：`weir-harness@2.7.6`（实测至 `0.2.2-rc.5`）。更早版本见[兼容矩阵](https://github.com/WeirLabs/weir/blob/main/docs/compatibility.md)。

## 已安装 Weir？

**从 DSH 0.3 升级到 0.4：** 先在 0.3 上更新至 Weir 3.2.5，完全退出并重新打开应用，让「安装并重启」的修复生效。确认其他必需插件也支持 0.4，再停机备份。先升级 DSH，再切换到 Weir 4.0.0。不要用旧版直接打开新版改写的数据。

在插件管理的 `weir-harness` 版本列表选择与当前 DSH 匹配的版本，点**更新**并确认，无需先卸载。提示重启表示已安装，重开同一配置后生效；若提示已恢复旧版，说明更新未成功。

**从 3.2.0 之前的版本升级？** 请完全退出并重启 DSH，继续旧会话前先检查权限。[自定义模式](https://github.com/WeirLabs/weir/blob/main/docs/features/custom-modes.md)已移除，Ask、Review、Architect 不再保证只读。需要只读时，在会话权限选择器中选择 **Read Only**。

[4.0.0 发行说明](https://github.com/WeirLabs/weir/releases/tag/v4.0.0) · [更新记录](https://github.com/WeirLabs/weir/blob/main/CHANGELOG.md) · [问题反馈](https://github.com/WeirLabs/weir/issues) · [MIT 许可](https://github.com/WeirLabs/weir/blob/main/LICENSE)
