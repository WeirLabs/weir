# 自定义模式已移除

此页保留给从旧版更新日志进入的读者。Weir 和 Weir 创造模式不再提供自定义模式、`/mode` 命令、模式编辑器或将技能固定为模式的操作。仍可在[会话能力管理器](session-capability-manager.md)中选择并应用技能，再按需调用。

**继续旧会话前，请检查 DSH 的会话权限。** 以前使用 Ask、Review 或 Architect 的会话不再受这些模式的只读限制。可以在会话权限选择器中查看当前权限，或用 `/permission` 查询。原生 `/plan` 用于计划评审，不能替代文件权限。

历史消息和命令记录仍可查阅。新版不会重新激活旧模式、执行待切换操作，也不会替你回滚已生效的模型、权限或技能与 MCP 选择。

项目中的 `.weir/modes/` 和个人目录 `<DSH_HOME>/weir/profiles/<profile>/modes/` 保持原样，Weir 不再读取其中的模式文件。若你曾手动在自建预设中引用 `weir-harness/modes` 或 `weir-harness/modes-remote`，请移除这些引用。
