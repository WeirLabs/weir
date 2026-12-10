# npm 公共分发

> 用户可从桌面插件管理直接安装和更新 Weir，无需克隆仓库或打开终端。不兼容的 DSH 版本会在安装前被明确拒绝。

## 概述

Weir 以 `weir-harness` 包发布到公共 npm registry。DSH 的插件管理原生支持从 registry 安装 bundle（profile 内 `pnpm add` + 装后校验 + 失败回滚），因此分发不需要任何自研安装器——发布化工作集中在 manifest 字段、发布产物完整性、版本兼容闸门与打版流程四位一体。

本特性同时修复一个历史事故：bundle manifest 的 `version` 曾在 rename 提交后停在 0.7.0，与 CHANGELOG/tag 脱节。自 1.1.0 起 manifest version、CHANGELOG 版本段、git tag、npm 包版本四者强制一致。

## 用户可见行为

- 首次安装：桌面插件管理 → **添加插件** → `weir-harness`；也可在 CLI 执行 `dsh plugin --profile <profile> add weir-harness`。需要固定版本时，在包名后加 `@版本`。
- 升级：在已安装 `weir-harness` 的版本列表中选择目标版本，点**更新**并确认。`applied` 表示新版已生效；`restart-required` 表示新版已安装，正常退出并重开同一 profile 后生效。两种情况都不需要卸载、重装或清理会话。
- 兼容性：当前宿主优先校验 `engines.dsh`，旧宿主回退到 `peerDependencies["@deepseek-ai/dsh"]`。不满足区间时，registry 安装在下载前即被拒绝（`incompatible-version`），profile 的安装状态不变。
- 设置默认预设的行为不变：安装不会把 Weir 设为默认预设。

## 配置

本特性无配置项。

## 设计细节

**Manifest 契约**（`plugins/weir-harness/package.json`）：

- `dsh.bundle.patch` 指向 `cordis.patch.yml`——DSH 认定 bundle 的唯一必需字段。
- `engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh"]` 声明相同的兼容区间。范围取显式上下界，包含支持的 rc 下限；实测版本见[兼容性矩阵](../compatibility.md)。
- `files` 白名单包括 `src/`、`lib/`、`skills/`、`modes/`、`cordis.patch.yml`、`whitelist-defaults.json` 与 `icon.svg`；包内 README 由 npm 自动附带，第三方声明随 `src/` 入包。
- `prepack` 钩子串联 `check && test && build`，保证 GitHub 发布工作流的 `npm publish` 与发布前 `npm/pnpm pack` 验证都产出含新鲜构建 client 的 tarball。
- 禁止 `dependencies`/`devDependencies` 引入 `@deepseek-ai/*`（AGENTS.md §3.8）：DSH profile 的 pnpm 配置 `autoInstallPeers: false`，peer 只作闸门不作拉取。

**为什么 npm 安装后运行时代码零改动**：patch 路径相对 installed 包根解析，patch 内相对 `insert[].name` 锚定 patch 所在目录；bundle 的 skills 经 `import.meta.url` 相对定位（`src/capabilities/skill-selection-plugin.js`）；`whitelist-defaults.json` 从包根读取。这些路径语义在 link 安装与 registry 安装（node_modules 内）下完全一致。client 半边满足 DSH 的双重契约：`dsh.client.platform === "web"` 且 `exports["./client"]` 指向包内文件。

**patch 行只能用发布产物内的说明符**：`cordis.patch.yml` 里每个 `insert[].name` 都必须在任意用户 profile 里解析得到——要么是本包自己的 `exports` 子路径（且落在 `files` 白名单内），要么是 DSH 运行时供给的 `@deepseek-ai/*`。指向第二个私有包的裸包名是**分发必坏**的形状：registry 安装的用户永远拿不到它，entry 的 fiber 为空，启动只留一行 `ui-weir-model-picker (weir-model-picker): failed to import`，而 CI 全程绿灯（1.1.0–1.1.1 的真实事故：模型选择器曾是独立私有包）。修法是把它并回本包——1.1.2 起是包内 chunk `lib/client.model-picker.js`；`test/patch-rows.test.js` 对 patch 逐行钉死该规则（含这条事故形状的反例钉）。

**Registry 安装的两道校验**：装前 preflight（`pnpm view` 读 peer，仅 registry spec 触发）与装后校验（恰好新增一个依赖、patch 可加载、peer 复查；失败回滚 profile 的 `package.json` + `pnpm-lock.yaml`）。路径/tarball 安装只有装后校验。

**打版与发布分工**：`scripts/release.mjs` 编排——工作树干净检查 → CHANGELOG Unreleased 固化为版本段 → manifest version bump → check + 单测 + 集成测试门禁 → release commit → `git tag vX.Y.Z`，成功后只提示 `git push origin main` 与 `git push origin <tag>`。tag 推送后由 `.github/workflows/release.yml` 接管：先校验 tag 与 manifest 版本一致（防手工乱打 tag），再由 `prepare release notes` 提取 CHANGELOG 对应版本段并校验非空，随后经 npm Trusted Publishing（OIDC）带 `--provenance` 发布，最后只消费已验证的 `/tmp/release-notes.md` 创建 GitHub Release。

日常门禁由 `.github/workflows/ci.yml` 承担：push/PR 触发静态检查、单元测试、release 脚本测试与 pack 冒烟（prepack 门禁 + tarball 形状断言）。集成测试因依赖桌面运行时留在本地 release 门禁，不进 CI。

## 边界与失败语义

- GitHub 发布工作流失败时，只能修复工作流或预检输入后重跑；不得回退到本地 npm/pnpm publish，也不得为同一版本重复打 tag。
- 更新时若显示「更新失败，已恢复到 …」，则当前安装的是旧版；即使 pnpm 输出 `Done`，也不能算安装成功。不要把回滚当作「重启后生效」。对开发用 link 副本，重新应用才走禁用再启用；用户升级走**更新**。
- 兼容性豁免（`compatibility.json`）以精确 `name@version` → 精确 DSH 版本数组登记，需 `acceptRisk: true`；不可读/不可解析的豁免文件不授权任何豁免。
- tarball/路径安装绕过装前 preflight，兼容性问题只在装后暴露（仍回滚）——文档统一引导 registry 安装，tarball 仅用于发布前验证。
- peer 区间上限随 DSH 升级维护：DSH 0.3 发布后由一次兼容性验证 + 区间放宽的小版本跟进。
- `prepack` 任一门禁失败则 pack/publish 中止，不产生 tarball。
- 启动诊断里的 `did not activate … failed to import` 只有一个含义：该行的模块说明符在 profile 里解析不到（预置行缺失不会产生这条诊断，patch 未命中只是被跳过并告警）。修法只有两种：补齐依赖，或把被指向的代码并回本包。
- 永不发生：发布产物包含 `test/`、`scripts/` 或运行时不需要的开发文件（`files` 白名单 + packaging 单测双重保证）。

## 测试

- 单元测试：`plugins/weir-harness/test/packaging.test.js`——manifest 无 `private`、`files` 覆盖五个运行时必需路径且路径存在于磁盘、peer 区间是合法 semver、`prepack` 钩子存在。
- 分发自包含：`plugins/weir-harness/test/patch-rows.test.js`——patch 中每个模块说明符都可解析（本包 `exports` + `files` 白名单，或运行时 `@deepseek-ai/*`），且每个 `exports` 目标都在 `files` 内；另有两组反例钉（`weir-model-picker` 事故形状、未导出/未随包的子路径）。
- `scripts/release.mjs` 的纯逻辑（版本解析、CHANGELOG 固化文本变换、参数归一化与 GitHub handoff 文案）及发布工作流预检顺序有配套契约测试（`scripts/release.test.mjs`）。
- 原生更新验收：使用[隔离桌面装置](../../plugins/weir-test-harness/spikes/registry-upgrade/README.md)，从已发布版本在官方桌面点更新到真实候选；核对界面、原生响应、已安装版本和会话。仅在提示重启时退出并重开同一 profile，不在两次启动之间重新安装。冷安装与 tarball 形状检查不能替代这项验收。
