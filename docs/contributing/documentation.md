# 文档

> 本文件是 Weir 文档体系的唯一权威：文档分层与职责、什么时候必须更新、特性文档怎么写、语言纪律。

文档是产品的一部分，与代码同等级对待。**任何 feat/fix 的完成定义（DoD）都包含文档更新**（清单见 [development.md](development.md) §5）。

## 1. 分层与职责

| 文档 | 受众 | 职责 | 口吻 |
|---|---|---|---|
| `README.md` | **客户/潜在用户** | 产品门面：是什么、价值、怎么用、去哪里看细节 | 白话、克制术语，不出现 cordis/钩子/事件名等实现词汇 |
| `CHANGELOG.md` | 客户 + 开发者 | 每个版本的增删改、修复、破坏性变更 | 简洁事实，Keep a Changelog 1.1.0 格式 |
| `docs/features/*.md` | 高级用户 + 维护者 | 每个特性的细节：行为、配置、设计、失败语义、测试 | 精确技术语言，可引用机制与契约 |
| `docs/contributing/*.md` | 维护者 / Agent | 开发、测试、文档、发布纪律的操作细节 | 精确、可执行；命令、路径、模板原样给出 |
| `AGENTS.md` | 开发者 / Agent | 入口：项目导航、按任务读什么、红线、完成与提交入口 | 命令式、无歧义 |

**入口与细节分层**：每次任务都进上下文的文件只放目的、导航、红线与触发条件；操作步骤、命令与模板细节落在 `docs/contributing/`，按触发条件按需读取。节省上下文的代价不能是反复搜索或遗漏红线——红线一律留在入口文件，一份延迟文档必须从入口文件可检索到。

## 2. 更新时机（强制）

- **新增/变更特性**：同一批次内完成 ① `docs/features/<feature>.md` 新建或修订 ② `CHANGELOG.md` Unreleased 段落条目 ③ 若影响用户可见表面，`README.md` 同步。三者缺一不算完成。
- **修复**：`CHANGELOG.md` Unreleased 的 `Fixed` 段加条目；若修复改变了文档化的行为，同步修订对应 feat 文档。
- **打版**：CHANGELOG Unreleased 固化 + README 版本相关信息核对 + tag（完整要求见 [releasing.md](releasing.md)）。
- **README 克制原则**：实现细节只放 `docs/features/`，README 只做链接；README 中每个特性一句话说清「用户得到什么」，不说「内部怎么实现」。

### 官网同步清单

打版时按[发布核对项](releasing.md#4-打版必须同步的两处)走查；安装、升级或权限说明变化时也要复查。官网在独立的 [gh-pages 分支](https://github.com/WeirLabs/weir/tree/gh-pages)维护，单独预览和交付，不与 `main` 合并，打版不会自动更新官网。

1. **仓库与 npm**：对照正式包清单、CHANGELOG、tag 和 npm `latest`，核对[根 README](../../README.md) 的版本徽标、[包内 README](../../plugins/weir-harness/README.md) 和两处安装示例。头图不印版本。官网只推荐已发布版本；按[兼容矩阵](../compatibility.md)区分 DSH 安装区间、实测范围和旧宿主最后支持版本。
2. **静态 HTML**：检查 `index.html` 的 `#install` 包名、固定版本 CLI（`<profile>` 换成实际名称）、兼容范围与升级提示。对照[旧模式迁移说明](../features/custom-modes.md)，确认提醒用户完全退出并重启、继续旧会话前检查权限，需要只读时选 Read Only。
3. **双语与复制**：在 `/weir/` 下分别打开 `?lang=zh`、`?lang=en`，再页内切换。核对 `i18n.js` 和 `site.js` 生效后的安装、升级文案；两种语言下分别复制包名和 CLI，粘贴比对静态正文，拒绝剪贴板权限后仍能手选。
4. **跳跃手感示例**：从两份 README 和中英首页进入 `#conductor`。确认默认就能读到平台边缘晚按、落地前早按的反馈与示例回复。「怎么改的」「怎么验的」可独立展开，也可同时打开；来回切换语言后各自状态不变。
5. **无脚本与互链**：禁用 JavaScript 后重载，确认对话仍可读、两项说明仍可展开、安装正文可选取。双向检查 README 与官网的示例、安装和文档链接，分别记录候选预览与上线后复验结果。

## 3. 特性文档格式

一律从 [_template.md](../features/_template.md) 复制骨架：概述 / 用户可见行为 / 配置 / 设计细节 / 边界与失败语义 / 测试。索引维护在 [docs/features/README.md](../features/README.md)。

## 4. 维护者文档（`docs/contributing/`）

本目录一份文件一个权威领域，互不重复正文：[development.md](development.md)（环境、OpenSpec、纪律细节、提交与 DoD）、[testing.md](testing.md)（测试矩阵与命令）、本文件（文档体系）、[releasing.md](releasing.md)（打版与发布）。新增主题文档时必须同时登记到 [AGENTS.md](../../AGENTS.md) §2 的路由表，否则它在入口不可检索。

## 5. 语言纪律（文档层）

中文为主；技术标识符、工具名、配置键、模板原文保留英文；引用的提示词/通知模板按其实际语言（英文）原样引用。模板层与实例内容的语言分工见 [AGENTS.md](../../AGENTS.md) §3.7。
