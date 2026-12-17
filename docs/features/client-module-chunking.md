# 客户端 chunk 化（client-module-chunking）

> 浏览器半区按特性拆成 38 个手写 chunk：入口只留组合根，各特性按需异步到达。

## 概述

`lib/client.js` 曾是 bundle 最大文件（1538 行），把六个不相干职责（设置页、模型链编辑器、robash 列表编辑器、LSP 面板、composer LSP 开关、hash_edit diff 视图）装进一个工厂闭包，区域之间没有内部 interface，任何纯 helper 的测试都要重复一份约 60 行的 loader 脚手架（四份）。

本特性把浏览器半区拆成**单一同步入口 + 38 个异步 chunk**：宿主 ModuleLoader 不支持同包文件的同步相对 require（S18 每包唯一 `./client` 出口），唯一受支持的包内拆分是 `require.async("./client.<name>.js")` chunk 协议——宿主按精确 URL 直接读包内文件，**无需生成模块内容的构建步骤**；`scripts/build-client.js` 只校验产物并写回 sha256 清单。

模型选择器（`client.model-picker.js`）自 1.1.2 起也在其中：它原是第二个包（`weir-model-picker`），但 bundle 的 patch 只能挂载消费方 profile 解析得到的说明符，而那个包 `private: true` 且从未发布——分发必坏的形状，把设置页一起拖下水（1.1.0/1.1.1 事故，见 [npm-distribution.md](npm-distribution.md)）。

## 用户可见行为

- 功能与拆分前完全一致：设置页、各编辑器、LSP 面板与开关、diff 面板照常工作。
- chunk 到达前的降级形态（新增，仅在首次加载的瞬间可见）：设置页显示字典化的加载态 / 显式错误态（可重试，失败不被记忆化）；composer 的 LSP 开关暂不渲染；hash_edit 工具视图退化为通用扁平 body（到达后自动换成 diff 面板）；模型选择器行退化为三个纯文本字段（到达后换成 picker），模型链编辑器每个档位显示字典化提示。
- 设置页首开会并行拉取若干小 chunk（localhost、总计 <100KB），除上述加载态外无可感知差异。

## 配置

本特性无配置项。

## 设计细节

- **入口即组合根**（`lib/client.js`；拆分后曾约 670 行，后随特性累积，变更 client-deepening 字典搬出后约 1,382 行）：同步渲染字典、`settingsBus`（两个消费者分居不同 chunk，提升为入口并经 props 注入）、三个 slot 包装组件。**字典拆分（变更 client-deepening）**：入口只保留同步渲染所需字符串（标签页标题/guide、胶囊/徽章标签、加载态）；各特性字典随 chunk 到达时由入口经 `ctx.effect` 注册（每特性独立 namespace `settings.weir.<feature>`，同一 (namespace, locale) 对绝不重复注册——运行时对重复对同步 throw；disposer 归入口 effect 持有，HMR 安全）。运行时实测支持迟到注册（合并即 bump revision，已挂载 slot 无重挂载重渲染），「字典必须留入口」的时效性前提已证伪；真正的约束是重复对与 disposer 所有权（契约见 `dsh-client-locale-register-semantics` 黑板条目）。chunk 体只导出纯 `{en,zh}` 数据面，绝不自行 register（chunk 无 ctx 且工厂会重执行）。到达前窗口由各表面 echo-guard 兜底（`t(key)` 原样返回 key 时回落代码内字符串，注册后同实例渲染真值）。每个表面对所含 chunk 做**一次 `Promise.all` 并行 fan-out**，不做 chunk 间嵌套 `require.async` 的瀑布。**唯一的例外是模型 picker chunk**：设置卡用自己的一次 `useChunkArrival` 独立驱动它，而不是并进设置那一组 `Promise.all`——picker 加载失败必须只降级用到它的行，永远不能连带清空整张卡（它当初独立成包就是为了这个隔离，现在由独立到达态承担）。
- **会话分区**：`client.js` 同步注册 `weir-session` 与独立临时提示。`client.status-view.js`、`client.status-model.js` 与 `client.weir-ui.js` 组成共享读取与原生摘要行。车道视图/模型和 `client.file-lease-badge.js` 各自按需载入，某一组加载失败不阻塞相邻行。锁只在分区正文挂载时读取，黑板计数无需加载右栏管理页。
- **38 个 chunk**（命名匹配宿主 `CLIENT_CHUNK` 正则）：共享设计系统与 UI 原语收口在 `client.weir-ui.js`；偏好与品味（Preferences & Taste）使用 4 个专用 chunk——零依赖 `client.taste-model.js`（纯读模型/RPC），以及 `client.taste-page.js`（左侧栏与 4 视图管理页）、`client.taste-card.js`（回合层 3–10 秒动态宽限卡）、`client.taste-toggle.js`（输入框下方会话级代答开关）。它们在对应槽位首次渲染时按需并行拉取，卡片未到达时不改变原生 UI。
- **遮蔽可见性**：零依赖 `client.masking-model.js` 解析指针、整理批次与回读卡模型并导出中英字典；`client.masking-view.js` 渲染聊天披露行与 `reread_observation` 工具卡。两个槽位共享一次并行加载（含共享样式），入口负责同步匹配原生 replacement 事件和注册 `settings.weir.masking` 字典。
- **同步 require 面不扩大**：全 lib/ 的同步 require 说明符只有 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives` 三个（S14）——`weir-model-picker` 曾凭组合图跨模块同步到达（S18 先例），并入本包后改为独立到达态按 props 下发，同步面反而收窄一格。
- **宿主缓存约束**：宿主按入口缓存 slot `inject()` face，因此设置卡片 face 自带一个稳定的 deferred snapshot store；controller 在 chunk 到达时于入口侧构造（生命周期绑定 serve 代次），不建在 react 树内。
- **样式常量按 chunk 复制**：同包同步 require 不可能，故各 UI chunk 逐字携带自用的样式常量与 `WEIR_NS` / `LSP_PROJECTION_KEY`（入口为自己的闭包保留副本）——这是该宿主约束下的显式取舍，不是疏漏。
- **派生副本纪律（逻辑级复制）**：当某个纯契约的权威实现住在 `src/`（宿主侧）而 chunk 也需要它时，chunk 携带**逐字派生副本**（`DERIVED FROM <src 路径>` 头注）而不是 import——首例是 `client.hash-edit-model.js` 对 `src/hashline-edit/planned-fragments.js`（见 [hash-edit-diff-view.md](hash-edit-diff-view.md)），第二例是 `client.blackboard-model.js` 对 `src/blackboard/kernel.js` 写闸门（对等钉 `test/client-blackboard-parity.test.js`，变更 client-deepening）。漂移由行为等价钉结构性兜底：同一语料两侧逐案等价，单侧修改即红（改 src/ 忘同步 chunk 或反之）。该模式从「常量复制」（上条）升格到「逻辑复制」的唯一通行证就是这类 parity 钉；没有钉就不允许复制逻辑。**通道 adapter（变更 client-deepening）**：组合根为每种载体各持一个 adapter（`connection.rpc.call` 与 `fetch`），统一 `call(endpoint, payload)` → 拆好 `{ok,value}` 信封、永不 reject、warn-once 内置；全部特性（入口 5 处 + chunk 6 处）经 inject face/props 吃同一份，手写信封拆包与 warn Set 站点归零。
- **rev 重戳（内容绑定自动完成）**：chunk URL 携带**入口**文件的 rev（由 `lib/client.js` 的 mtime/ctime/size 派生）。`scripts/build-client.js` 把每个 chunk 的 sha256 写进入口首行 manifest，因此**任何 chunk 编辑后跑 `pnpm build`，入口内容必然变化**（mtime 随 rev 自动重戳）；改了 chunk 不跑 build 则由 `test/client.test.js` 的 digest 断言确定性判红。纪律只有一条：改 chunk 后跑 build。不依赖文件 mtime 序——git 合并/checkout/克隆会按任意顺序重写 mtime，曾使旧的 mtime 断言在车道合并后必红（假阳性，已移除）。
- **远程域惰性访问（S17）**：入口声明 `remote` 和 `remote.models`，把读取模型目录的回调传给选择器工厂。选择器挂载后才访问 `ctx.remote.models.catalog()`，同批档位共享进行中的请求；不依赖当前会话，也不在插件启动时读取目录。

## 边界与失败语义

- **chunk 拉取失败**：设置页进入字典化错误态，重试可用（失败结果不被记忆化，下一次 fan-out 会真发请求）；composer 开关保持不渲染；toolview 保持通用 body。**任何单个 chunk 失败都不会波及其他表面**（per-surface fan-out 相互独立）。
- **模型 picker chunk 失败**：主设置页的模型选择行和模型链的各档位改用供应商、模型和推理强度三个文本字段。选择器渲染出错时也在对应位置降级，不替换整个设置卡片。chunk 加载失败不会被记忆化，重新进入设置页会重试；选择器已加载但模型目录读取失败时可就地重试。
- **旧 rev 404**：改了 chunk 漏跑 build 时，浏览器按旧 rev 请求 chunk 得到 404 → 上述错误态（digest 断言会先于合入判红）。恢复 = `pnpm --filter weir-harness run build` + 重新应用 bundle。
- **零依赖 model chunk 永不 require**：这是结构性保证（factory 体内无 `require(`），由 5.2 审计与单测共同钉住。

## 测试

- 单元测试：`test/helpers/load-client-chunk.js`（约 20 行共享 chunk 加载帮手，取代原 4×60 行脚手架；**不可并行加载**——缓存穿透 import 前捕获 `globalThis.window`，测试内逐串行加载）；4 个零依赖 model chunk 直测（全部迁移自原 client.test.js 的对应断言，未删除任何行为钉）；`test/client-model-picker.test.js` 对 picker chunk 的注册契约（包 id + chunk 名、无 inject/apply）、三级 trigger 状态、模型面板 name 形状回归与错误边界降级；`test/client.test.js` 收敛为单脚手架组合测试（同步 apply 契约、各表面 `require.async` 说明符序列含 picker 的独立到达、加载/错误/到达三态与重试语义、picker 失败不清空设置卡、settingsBus 同一性贯通、S17 零解引用、杂烩导出缺席钉；变更 client-deepening 后另含字典键集并集钉与迟到注册幂等钉）。另有 `test/client-blackboard-parity.test.js`（写闸门 chunk↔kernel 同语料对等钉）与 `test/client-channel-adapter.test.js`（两载体四路降级钉，console.warn 计数）。
- 集成测试：无 headless 覆盖（浏览器半区不进 headless profile）；桌面冒烟（set_bundle 关/开后设置页与 diff 面板实测）登记为人工验收项。
- **已知边界**：`jsconfig.json` 的 `include` 只覆盖 `src/**`——`run check` 从不类型检查 `lib/**`（拆分前即如此，本次未改变；是否把 lib/ 纳入类型检查登记为后续评估项）。
