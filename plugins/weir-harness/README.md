# Weir · weir-harness

Weir 是 DeepSeek Harness（DSH）的编程智能体预设。你说清想改什么，Weir 负责排查问题、按需分工、跟进改动并核对结果。重要的决定仍由你来做。

[看个例子](https://weirlabs.github.io/weir/?lang=zh#conductor) · [使用指南](https://github.com/WeirLabs/weir#readme) · [特性与配置](https://github.com/WeirLabs/weir/blob/main/docs/features/README.md)

## 安装已发布版（DSH 0.3）

**使用 DSH 0.4？** 当前源码是未发布的适配候选，要求 `>=0.4.0-rc.1 <0.5.0-0`，不是下面的 npm 包。先让 0.3 上的 Weir 修复生效，停机备份后再升级宿主并切换到匹配的插件。新版写过的会话不保证能在旧版打开。

1. 在 DSH 桌面应用的**插件管理 → 添加插件**中输入 `weir-harness@3.2.5`，点击**安装**。
2. 如提示重启，完全退出并重新打开 DSH。选择 **Weir** 预设，新建会话。
3. 打开自己的项目，说说你遇到的问题。比如，做平台跳跃游戏时可以这样问：

   > 这游戏跳起来有点吞键，尤其是跑到平台边上、还有快落地的时候。帮我调顺一点。

   [看 Weir 的示例回复和验证过程 →](https://weirlabs.github.io/weir/?lang=zh#conductor)

也可用终端安装。先将 `<profile>` 换成实际使用的 DSH 配置名称：

```sh
dsh plugin --profile <profile> add weir-harness@3.2.5
```

**Weir 3.2.5 是最后一个支持 DSH 0.3 的版本。** 安装范围为 `>=0.3.0-rc.1 <0.4.0-0`，已在 macOS arm64 的 DSH `0.3.0-rc.5` CLI 上通过无界面集成测试。DSH 0.4 及其预发布版不能使用此包。

DSH 0.2.2 线最后兼容 `weir-harness@2.7.6`（实测至 RC 5）。更早版本见[兼容矩阵](https://github.com/WeirLabs/weir/blob/main/docs/compatibility.md)。

## 已安装 Weir？

在插件管理的 `weir-harness` 版本列表选择新版，点**更新**并确认，无需先卸载。提示重启表示已安装，重开同一配置后生效；若提示已恢复旧版，说明更新未成功。

如果 DSH 已下载更新，但点击「安装并重启」后又提示重试，请先在 DSH 0.3 中把 Weir 更新至 3.2.5，完全退出并重新打开应用，让修复生效。升级到 DSH 0.4 前，请先确认有匹配的 Weir 版本，否则新宿主会跳过旧版插件。

**从 3.2.0 之前的版本升级？** 请完全退出并重启 DSH，继续旧会话前先检查权限。[自定义模式](https://github.com/WeirLabs/weir/blob/main/docs/features/custom-modes.md)已移除，Ask、Review、Architect 不再保证只读。需要只读时，在会话权限选择器中选择 **Read Only**。

[3.2.5 发行说明](https://github.com/WeirLabs/weir/releases/tag/v3.2.5) · [更新记录](https://github.com/WeirLabs/weir/blob/main/CHANGELOG.md) · [问题反馈](https://github.com/WeirLabs/weir/issues) · [MIT 许可](https://github.com/WeirLabs/weir/blob/main/LICENSE)
