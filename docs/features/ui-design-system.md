# Weir 客户端设计系统

Weir 的浏览器半区（`plugins/weir-harness/lib/client.*.js`）不是一堆各自为政的样式，而是共用一套设计系统。本文说明这套系统遵守的规则、可复用的原语，以及验证方式。

依据是 DSH 官方规范：`docs/web-styling`（样式职责与组件规则）、`docs/ui-radius`（圆角分级）、`docs/ui-design-review-cases`（设计判断与审查案例）。Weir 作为插件不能引用宿主的 `ui-primitives`（插件侧只暴露 `ctx`、`React`、`host.call`、`styles.insert`、`console`），因此原语自研，但材质、尺度与取舍必须与官方一致。

## 1. 单一呈现来源

- 样式表与 UI 原语只在 `lib/client.weir-ui.js` 定义一次。客户端入口在启动时将共享样式表插入文档；模型选择器、偏好与品味管理页、宽限卡（`weir-taste-card`）与会话代答开关（`weir-taste-auto-answer`）均复用同一套令牌、圆角、发丝线与菜单行为契约。
- 其他 chunk 不得自行定义颜色、圆角、阴影、遮罩或菜单材质。
- 呈现规则写在 CSS；React 只传语义属性（`data-variant`、`data-size`、`data-selected`）。内联 style 仅用于几何量（按测量计算的定位/尺寸）。

## 2. 令牌纪律

- 只使用宿主真实存在的 `--dsw-*` 令牌；禁止 hex / `rgb()` / `hsl()` / `white` / `black` 字面量与 `--dsw-static-*` 静态色板。
- **禁止 `var(--dsw-x, fallback)`**：fallback 会掩盖拼错的令牌名。历史上正是靠 fallback 藏着 9 个不存在的令牌（`--dsw-alias-focus-ring`、`--dsw-alias-interactive-bg-solid` 等）。
- 唯一允许的字面色是与主题无关的模态黑色蒙层 `rgba(0, 0, 0, .32)`。
- 插件不通过 `ctx.theme.overrideTokens` 改写全局主题。

## 3. 圆角与材质

| 用途 | 圆角 |
|---|---|
| 小细节（标签、键帽） | `--dsw-radius-xs`（R4） |
| 紧凑控件（H20–28 按钮、菜单项） | `--dsw-radius-sm`（R8） |
| 标准控件/单行 cell（H32–40） | `--dsw-radius-md`（R12） |
| 多行 cell、分组内容 | `--dsw-radius-lg`（R16） |
| 独立内容卡片 | `--dsw-radius-xl`（R20） |
| 面板与对话框/菜单外层 | `--dsw-radius-panel`（R28；菜单外层用 R16） |

- 中性边框与分隔线一律 **0.5px**；浮层使用 `border: 0` + `--dsw-elevation-panel|prominent|soft`，不得在 elevation 上再叠中性边框。
- 状态色（warn/error）边框保留真实 1px 边框。
- 设置表单本身是**扁平分区**（标题 + 发丝线行），不在宿主任内再套卡片；卡片材质留给真正独立的卡片（决策记录、插件/预设列表卡）。
- 模型选择器等有填充的表单入口使用 `--dsw-specific-input-major`、H32/R12 和中性发丝线；悬停或禁用改变前景，不让底面透出。模型路由、Weir 主设置和偏好与品味高级设置保持「模型 · 推理强度」单行入口及两级菜单。

## 4. 遮罩与浮层

- 确认类模态使用原生 `<dialog>.showModal()`：黑色半透明遮罩、背景 inert、滚动锁（root/body/页面/实际滚动祖先）、焦点进入与归还、Esc 与点击遮罩关闭。
- 输入框旁的选择器同样是原生 dialog（保留焦点陷阱与滚动锁），但**锚定到触发器上方**：遮罩透明、宽度 320–360px、上方空间不足翻转到下方、每次定位保留 8px 视觉视口边距、由 ResizeObserver 在内容变化后重排。
- 菜单/下拉统一材质：R16 外层 + 4px 内边距 + R12/H32 菜单项 + `--dsw-alias-bg-layer-2` + `--dsw-elevation-panel`。共用浮层与对话框内容面也使用这一实色主题底色；不使用玻璃填充、背景模糊或全局令牌覆盖。独立遮罩、无填充次要动作及实色底面上的菜单行状态不变。
- 下拉菜单在视觉视口内留边距；下方空间不足时尝试翻到上方，再按需解除横向锚定、限制列表高度。在滚动容器内打开时，菜单不随容器边缘裁切。打开菜单或切换内页会把焦点移到首项（空内页聚焦菜单本身）；方向键移动，Esc、选择和点外关闭后归还焦点，Tab / Shift+Tab 继续正常的焦点顺序。

## 5. 排版

- 字号与行高成对使用 `--dsw-font-*` 角色（`xxxs-11`…`xl-24`，含 strong 变体），不再写裸 px。这样用户的“内容字号”设置能真正传导到插件界面。
- 每页只有一个 H1，标题层级 H1→H2→H3 不跳级。
- 正文最小 12px；历史遗留的 9/10px 文本已并入最小角色。

## 6. 原语

`PageHeader`、`Section`、`Row`、`Button`（`sm`/`md`，`primary|secondary|ghost|danger`）、`Field`、`Badge`、`Notice`、`Skeleton`、`Tabs`、`Menu`/`MenuItem`/`MenuSeparator`、`Disclosure`、`ConfirmDialog`、`ModalFrame`、`LoadingState`/`EmptyState`/`ErrorState`。
层级纪律：

- **重点提醒**（需要用户行动或知情确认的状态，如升级原因、首次确认门）一律 `Notice` 的 `warn`/`error` 档，两档都带左侧重点条，禁止用普通段落呈现。
- **内容分割**靠主色小节标题加 0.5px 细分隔线（`section + section`），不靠盒中盒卡片。
- **重复信息折叠**：当辅助标签与已展示的标题完全重复（如单题卡片的题干 legend），用 `.weir-da-sr-only` 保留读屏语义、视觉上去重；`Field` 支持 `labelClassName`。

## 7. 契约测试

`test/client-ui-design-system.test.js` 扫描全部客户端 chunk，出现以下任一情况即失败：未登记令牌、颜色字面量、`var()` fallback、中性 1px 边框、档位外圆角。令牌白名单是显式清单，新增令牌必须同时证明它在宿主令牌集合中真实存在。
实色令牌测试固定 DSH `0.2.2-rc.5` 中已核实的浅色/深色主题接线，防止重新采用受平台影响的玻璃令牌；这是契约测试，不是非 macOS 实机验收。

## 8. 验证与已知边界

- 单元与契约测试覆盖原语行为、焦点/滚动锁/几何夹取。
- 真实渲染证据用隔离 profile 的 Desktop 截图（`.weir/uiux-visual/`），覆盖明暗主题与锚定浮层定位。
- 已知边界：状态圆点（6–8px）仍使用 `border-radius: 50%`，未配对 `corner-shape: round`（该尺寸下视觉差异不可辨，记为有意例外）；完整视觉矩阵（中英、360/768/1440、200% 缩放、键盘-only）在变更验收阶段补齐。

## 9. 滚动堆叠容器与 chunk 缓存

两条运行纪律，均来自 2026-11 判断记录重叠事故的三轮误诊：

- **滚动堆叠必须是 flex 列**（`docs/spikes.md` S50）：任何自身 `overflow` 滚动的堆叠容器（记录/助手列表、详情窗格、选择器列表体、收件箱/指标视图）禁止单列 grid——内容总高超过容器后 Chromium 把 auto 轨道压到条目 `min-height`，行互相压盖；一律 `display:flex; flex-direction:column` 且子元素 `flex: 0 0 auto`。契约测试钉死。验证此类修复必须用「内容总高超过容器」的真实数据量，注入两三行不算数。
- **chunk 缓存键 = 入口 rev**（`docs/spikes.md` S49）：宿主以入口 `lib/client.js` 的 fs 元数据生成 rev 作为全部 lazy chunk URL 的唯一缓存键且 `cache-control: immutable`。客户端修复合入后必须重建 digest 顶起 rev，并让用户完全退出重开 App；排查「代码已修但界面没变」先验证渲染端实际字节，再谈缓存理论。记录行的 `display`/`width`/`box-sizing` 内联在元素上作为兜底。
