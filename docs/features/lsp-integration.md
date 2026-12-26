# LSP 语义工具（lsp-integration）

> 需要语言服务器的真实语义答案（定义/引用/符号/诊断）时，在设置中开启能力，然后在会话面板随手点亮——不用时即刻消失，默认完全不打扰。

## 概述

Weir 的 LSP 集成把五个语义工具带给单个会话：四个只读查询（`lsp_diagnostics`、`lsp_definition`、`lsp_references`、`lsp_symbols`）加一个改写工具 `lsp_rename`（跨文件符号重命名，经 fs 版本护栏安全落盘）。客户端为**零依赖自研**的最小 LSP 协议实现（JSON-RPC 2.0 + Content-Length 帧 over stdio，经 `ctx.subprocess` 起停语言服务器），因为 desktop 宿主无法解析 link bundle 的裸 npm 依赖（S14）。

开关分两层，语义明确：

- **能力总闸**（设置 `lspEnabled`，默认关）：关 → `lsp` 工具、`/lsp` 命令、会话面板开关全部不存在，任何通道都无法开启 LSP；开 → 能力面就位，**每个新会话默认关**。
- **会话级开关**（会话面板 LSP 开关，或模型调用 `lsp` 工具）：只影响当前会话，随时翻转。

## 用户可见行为

- 默认（设置关）：没有任何 LSP 表面，也不运行任何语言服务器。
- 设置开启后：会话输入栏（模型选择器旁）出现 **LSP 开关**（不亮 = 本会话未启用）；点击点亮 → 本会话注册五个工具，首次使用时按 (cwd, 语言族) 懒启动语言服务器；再次点击熄灭 → 工具即刻消失、释放本会话的引用，最后一个使用者退出后才关停服务器。
- 设置页主页面「LSP 语义工具」组提供 **"管理 LSP 服务"** 面板：列出全部 13 族服务器的安装状态与版本；缺失的服务器**一键安装**（先展示完整命令 → 确认 → 执行 → 输出与退出码回显）。面板底部可**添加/删除自定义语言服务器**（族名/命令/参数/安装命令，随设置保存，保存后检测并同样支持一键安装）。原独立的 `lspServers` 原始 JSON 输入行已并入该管理器行：覆盖标记/恢复默认收在行内，已保存值是坏 JSON 时行内显示错误提示、面板以空自定义列表打开，增删后保存即覆盖坏值（字段永不被卡死）。
- **检查状态和安装分开**：服务器状态等待最多 30 秒。等待或读取失败时仍可填写自定义服务器，点「重试」只重查状态。安装期间关闭面板，或未收到明确的完成结果时，请先核实安装状态；重开面板不会自动再次执行安装命令。
- 模型也可以自行调用 `lsp {enabled: true/false}` 切换，与面板开关共享同一状态。
- 设置关闭时正在启用的会话被立即清理（工具注销、服务器关停、开关消失）；重新开启后会话回到默认关。
- 会话级状态持久化：会话重启/应用重启后，之前点亮 LSP 的会话自动恢复五个工具。
- `lsp_definition`、`lsp_references` 和 `lsp_rename` 的 `line` 与 `character` 从 1 开始，只接受正整数。`lsp_references.includeDeclaration` 省略时包含声明，传 `false` 排除声明。字符串 `"false"`、非法坐标或去掉首尾空白后为空的 `new_name` 会在发请求、取得租约或写入前被拒绝。
- **`lsp_rename` 语义重命名**：以 1-based 位置与 `new_name` 调用，语言服务器算出跨文件的全部改动位置（WorkspaceEdit），插件经 fs 版本护栏落盘——先对**每个**目标文件预检（解析/stat/读取/合成新全文），全部通过才逐文件原子写回；写前准备、全部写入确认后才返回逐文件 unified diff 与「N edit(s) across M file(s)」汇总。服务器不支持 rename、返回 `documentChanges`（文件移动/删除）、或符号无改动时，分别报错/拒绝/报空操作，均零写入。
- 语言服务器二进制缺失时，工具返回含安装指引的可读错误（如 `npm install -g typescript-language-server typescript`），不崩溃、不毁回合。
- **PATH 扩展解析与用户前缀**：GUI 进程 PATH 仅含系统目录（macOS 上由 LaunchServices 启动），nvm/Homebrew/cargo/go 的 bin 不在其中；服务器与安装器在服务未找到命令时扫描常见安装目录（nvm 优先），子进程注入扩展 PATH（`env node` 脚本可用），npm 安装统一落用户可写前缀；安装完成后即刻可被识别。**Windows 走独立方言**：扫描 `%APPDATA%\npm`（npm 全局前缀，`.cmd`/`.ps1` shim 所在）与 `~/.npm-global`，裸名按 `PATHEXT` 探测，PATH 用 `;` 拼接，npm 安装前缀为 `%APPDATA%\npm`；`.cmd` 优先拆包，只有命令与参数均安全时才回退 `cmd.exe`。
- 服务器空闲 10 分钟自动关停（可配）；下次调用懒重启。
- **握手失败自动恢复**：懒启动的 initialize 握手失败（如工作区 TypeScript 安装缺 tsserver）时，本次调用报握手错误、进程被终止、记录被丢弃——下一次调用起全新服务器重试，不会被「半死」记录卡住。
- **跨文件覆盖面 = 本会话已同步文档集**（tsserver 实测）：rename/references 的跨文件结果只覆盖本会话经任一 lsp 工具同步（打开）过的文件；对目标外文件先跑一次 `lsp_diagnostics`（或任一 lsp 工具）再 rename，覆盖面才完整。编辑器态客户端天然如此（文件随访问打开），本集成按会话懒同步。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `lsp.enabled` | `false` | 能力总闸：关 = LSP 完全不存在；开 = 面板开关 + `lsp` 工具 + `/lsp` 命令可用，新会话默认关 |
| `lsp.servers` | 内置注册表 | 每语言 `{command, args, manifests, installHint}`，可覆盖/扩展：typescript（typescript-language-server）、python（basedpyright-langserver）、go（gopls）、rust（rust-analyzer） |
| `lsp.idleMs`（设置键 `lspIdleMs`） | `600000` | 空闲自动关停阈值；**配置文件面键**：不在设置页渲染，只能改配置文件（生效时机不变） |
| `lsp.requestTimeoutMs`（设置键 `lspRequestTimeoutMs`） | `15000` | 单次管理操作总时限，含等待共享启动、文档同步和响应；启动本身也独立限时；**配置文件面键**：同上 |
| `lsp.diagnosticsWaitMs`（设置键 `lspDiagnosticsWaitMs`） | `2000` | 诊断未发布时的短暂等待窗口；**配置文件面键**：同上 |
| `lsp.servers` | 内置注册表 | 用户自定义服务器（`lspServers` 设置，面板可视化编辑）：每族 `{command, args?, manifests?, installHint?, install?, platforms?}`；`platforms` 行与内置目录同形（见下节「平台矩阵」），覆盖/扩展内置目录 |

内置注册表 13 族：typescript、python（basedpyright）、go（gopls）、rust（rust-analyzer）、json/html/css/markdown（`vscode-langservers-extracted`）、bash、dockerfile、yaml、lua、cpp（clangd）。配方取自社区注册表（nvim-lspconfig / lsp-mode / Helix / vscode-langservers-extracted，来源注明于 `src/lsp/registry.js`）。每族按平台声明安装配方（npm/pipx/go/rustup 三平台一致；cpp/lua 为 brew/apt/winget 三行），由管理面板执行——见下节「平台矩阵」。

**VSCode 生态说明**：VS Code 语言扩展是 VS Code API 插件，不可直接复用；其捆绑的服务器二进制探测列为后续项（路径私密、随版本漂移，见文档边界）。社区生态以配方注册表形式引入。

均为 volatile config；`lsp.enabled` 与 `lsp.servers` 另入设置页主页面「LSP 语义工具」组（总开关 + 管理器行），保存后**实时生效**（settings 服务在 volatile 提交时广播，LSP 模块原地注册/注销能力面，无需重启）。三个计时器键（`lspIdleMs`/`lspRequestTimeoutMs`/`lspDiagnosticsWaitMs`）是配置文件面键（`FIELDS` 的 `page: false`，见 [settings-page.md](settings-page.md)），不在设置页渲染、schema 与语义不变。

### 平台矩阵

平台是目录数据的**一等维度**：条目可声明 `platforms: { darwin?, linux?, win32?, default? }`，行内字段（`command`/`args`/`installHint`/`install`/`versionArgs`）只覆盖它声明的部分；`serverForPlatform()` 在注册表构建边界把条目解析成扁平形状，manager／管理端点／面板只看已解析结果。三平台同构的族（npm/pipx/go/rustup）只写一份共享基座；C/C++ 与 Lua 按平台声明：

| 族 | darwin | linux | win32 |
|---|---|---|---|
| cpp（clangd） | `brew install llvm` | `sudo apt-get install -y clangd` | `winget install --id LLVM.LLVM -e --accept-source-agreements --accept-package-agreements` |
| lua（LuaLS） | `brew install lua-language-server` | 无平台安装器：提示指向官方发布页 | `winget install --id LuaLS.lua-language-server -e --accept-source-agreements --accept-package-agreements` |
| 其余 11 族 | 共享基座（npm/pipx/go/rustup 一致） | 同左 | 同左 |

- 基座 `installHint` 是**平台中立**文案；没有声明行的平台只会看到中立提示，**绝不**回退到另一平台的命令（旧版 Windows 显示 `brew` 的根因）。
- winget 作为 Windows 默认安装器（Win10 21H1+／Win11 预装）；`--accept-*` 是无人值守安装必需（面板安装在无 TTY 子进程里执行）。`winget` 不存在时既有语义生效：状态报 `installerAvailable: false`、按钮禁用、提示仍显示正确命令。scoop/choco 是手工备选，不进一键安装。
- **LLVM 静默安装不写 PATH**（NSIS 安装器在 silent 模式跳过「加入 PATH」），所以 `%ProgramFiles%\LLVM\bin` 与 `%LOCALAPPDATA%\Programs\LLVM\bin` 必须在扩展扫描目录里，否则装完仍显示「未安装」；WinGet 的 portable 别名目录（`%LOCALAPPDATA%\Microsoft\WinGet\Links`，LuaLS 一类）与 `winget.exe` 所在的 `WindowsApps` 同理。
- 用户 `lspServers` 条目可声明同形 `platforms` 覆盖（设置加载时校验：行必须是对象，`command` 若声明须为非空字符串、`args` 若声明须为数组），面板仍展示宿主平台解析后的值。
- **边界**：平台行只经平台参数化单测验证（在任意宿主上跑 darwin/linux/win32 断言），未在真实 Windows 桌面实机验收；winget 包若不创建命令别名，服务器仍可能解析不到，可用 `lspServers.<family>.platforms.win32.command` 指向实际路径。

## 设计细节

- 模块：`weir-harness/lsp`（`client.js` 协议端点、`manager.js` server record 生命周期、`uri.js` URI codec 纯叶子、`registry.js` 服务器注册表、`tools.js` 四工具、`index.js` 门闸与双通道开关）；通用进程机械（可执行解析→启动形态→受限运行）独立为 `src/process/` 子系统，LSP、Classic MCP 和工作树共用路径准备，实际执行仍由各自宿主服务负责。
- 客户端：Content-Length 分批解帧（支持粘包和分包；坏帧直接关闭，不尝试跳过后重同步）；JSON-RPC 请求-响应路由 + 通知分发；server→client 请求一律回 `result: null`（防对方阻塞）；`initialize`/`initialized`/`shutdown`/`exit` 状态机；每请求独立超时。
- 生命周期：`${cwd}:${languageFamily}` 一实例；didOpen 首触/didChange 后续（Full 同步、版本自增）；`publishDiagnostics` 收集到 per-file 快照；会话为服务器 holder，toggle off 或会话销毁时按引用计数关停空服务器。manager 的对外接口是**命名操作**而非 record 回调——`requestOn`（同步 + `paramsOf(uri)` 请求）、`diagnosticsFor`（wait-once 策略内建）、`capabilitiesOf`（握手能力集，不做文档同步），文档语言取自本次操作，实例登记在命令查找前完成；`createLspManager` 有独立直接单测套件。
- **门闸状态机**：`gate = settings.get('lsp').enabled ?? 行配置 enabled ?? false`；开闸 `setupSurface()`（注册投影 + `lsp` 工具 + `/lsp` 命令，持有全部 disposer），关闸 `teardownSurface()`（注销面、清理已启用会话、终止全部服务器）；`settings.onChange` 驱动实时翻转。
- **持久状态**：`weirLsp` 会话投影（stateVersion 1，声明 `wire` 以推送到客户端）纯折叠会话日志——`tool/call`（name `lsp`，`arguments.enabled`）与 `command/run`（name `lsp`，args `on`/`off`）更新 `{enabled}`；`agent/created` 时按投影恢复（冷 resume 后工具仍在），`agent/disposed` 清理。
- **双通道**：`/lsp on|off`（面板，`ctx.commands.register`，invocation.agent 缺失/坏参返回 error）与 `lsp` 工具（模型，exec.agent）共享同一 per-session 运行时状态；面板开关状态由客户端 `useProjection("weirLsp")` 读宿主折叠值。
- 客户端面板开关：注入 `conversation.input.right` 槽（composer 栏，空白与有内容会话均常驻；会话头 utilities 槽仅在会话有内容后出现）；命令目录不含 `lsp` 时不渲染（能力关）；点击经 `remote.commands.execute(sessionId, "/lsp on|off", [])`；无 `useProjection` 注入时降级为投影拉取 + 乐观更新。
- 管理端点：`src/lsp/admin.js` 经 `wireLspAdmin(ctx, getServers)` 被 **profile 级 settings 行调用**完成接线（调用点必须留在该行——S19 新增包子路径需应用重启；inject 元组、registry 构造与 disposer 簿记都收在 `wireLspAdmin` 体内，settings 行不再知晓它们）；注册表为 live provider（内置 + `lspServers`）；status 含 `installerAvailable`（安装器自身可否解析）。
- **可执行解析的平台分支**：`src/process/index.js` 服务优先、扩展目录扫描回退（S21：GUI 进程 PATH 最小化事故）。解析接口按目标平台参数化（默认宿主，沿用 `installSpecFor(entry, platform)` 先例）：
  - 路径形态（含 `/` 或 `\`，如 `C:\bin\ls.cmd`、`C:/bin/ls`、`./ls`）直接按文件系统判定，**不**交给服务解析器当命令名；
  - 裸名先走服务解析器，再扫扩展目录；win32 扫描按 `PATHEXT` 依次探测 `.com/.exe/.bat/.cmd`（小写化，因 npm 写 `.cmd` 而 PATHEXT 拼 `.CMD`），命中扩展名即视为可执行（NTFS 无执行位）；POSIX 仍以执行位判定；
  - 扩展目录 win32 为 `%APPDATA%\npm`（npm 全局前缀，`.cmd`/`.ps1` shim 坐落于此）、`~/.npm-global` 根与其 `bin`、`~/.local/bin`、`~/.cargo/bin`、`~/go/bin`、`scoop\shims`、`%ProgramFiles%\LLVM\bin` 与 `%LOCALAPPDATA%\Programs\LLVM\bin`（LLVM 静默安装不写 PATH）、`%LOCALAPPDATA%\Microsoft\WinGet\Links`（portable 包别名）、`%LOCALAPPDATA%\Microsoft\WindowsApps`（`winget.exe`）；POSIX 为 nvm 版本 bin + Homebrew/usr/local/opt/local + `~/.npm-global/bin` 等；
  - `augmentedPath()` 用目标平台分隔符拼接（win32 `;`，POSIX `:`），POSIX 只补 `PATH`；
  - `npmGlobalPrefix()` win32 返回 `%APPDATA%\npm`，POSIX 返回 `~/.npm-global`。只生成参数，不在准备期间写盘，前缀由实际安装命令创建。
- **启动形态包装**：`spawnArgv(command, args, platform)` 决定真正交给 `ctx.subprocess.spawn` 的 argv——Windows 的 CreateProcess 既不执行批处理也无 shebang 处理（Node 对 `.cmd` 直接 `EINVAL`）。**不经 shell**：`.cmd`/`.bat` shim 被读入并**拆包**，交付 `node <cli> <args>`。三类真实 shim 均覆盖：npm 自带的 `"%NODE_EXE%" "%NPM_CLI_JS%" %*`（含 npm 的字面 `\"` 转义与 `SET` 变量链）、corepack/pnpm 的 `"%~dp0\node.exe"` 形态、以及 `%APPDATA%\npm` 安装用的 `"%_prog%"` 模板。解析是**结构化**而非按引号形状：取最后一行 `%*` 转发、只剔离引号转义（保留路径分隔符）、变量链迭代到不动点且给候选排序（npm 对 `NPM_CLI_JS` 赋值三次，`%%F` 那个 FOR 循环产物在启动时永不可解）。解释器按 shim 自身规则选（`%dp0%\node.exe` 存在则用它，否则用当前运行的 Node——shim 会用的裸 `node` 并不在声明的子环境 PATH 里）。**只有**当路径与每个参数都可证明不含空格/引号/cmd 元字符时，才回退 `cmd.exe /d /c`（**不用 `/s`**）；否则**明确拒绝**（宁失败也不得静默弄错路径或放行注入）。`.ps1` 经 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`，`.exe`/`.com` 直启，POSIX 维持 `[command, ...args]`。服务器、版本探测、面板安装器三个 spawn 点共用该形态；`childEnvironment()` 在 Windows 额外带上 `SystemRoot`/`ComSpec`（供 cmd 回退使用）。实测（本机，全部无 shell、含含空格路径）：npm 11.17.0、pnpm 11.7.0、typescript-language-server 6.0.1、dsh 0.1.7-rc.2；反例：`cmd /d /c <含空格 shim> --prefix "C:\Users\John Smith\…"` → `'C:\Program' is not recognized`，`--prefix "C:\a&b\npm"` → `&` 被当作命令分隔符。
- **命令准备**：宿主的 `resolveExecutable` 异步查找最多 5 秒，同时最多 16 次，取消时通知服务；未返回仍占名额。只读助手按需启动，使用当前运行时、固定的 [path-entry.js](../../plugins/weir-harness/src/process/path-entry.js) 与私有管道。每个 JS 全局环境至多 2 个路径助手，单模块至多 32 个订阅，同输入合并，不延长原截止，空闲 1 秒回收。助手只接收必要的路径探测字段，不接收启动参数、凭据或完整环境，不执行目标命令。nvm 与捆绑运行时目录分别至多 128 项；扩展搜索至多 160 个目录，Windows 至多 32 个扩展名，批处理 shim 至多 64 KiB。超时、超限或助手故障不退回主线程查盘，管理页状态读取失败不等于未安装。
- **管理命令**：[runBounded](../../plugins/weir-harness/src/process/index.js) 统一处理启动形态、环境和执行；[收集器](../../plugins/weir-harness/src/process/run.js) 分流增量解码 UTF-8。状态读取总限 120 秒，版本子命令 8 秒，安装默认 10 分钟；命令准备消耗同一单调时钟预算。探测、安装各 8 个执行名额；每条命令两流合计至多 256 KiB、4096 块。退出回执不等于流结束，必须同时确认两个 EOF 和宿主提供的退出证据；回执后最多再等 1 秒，不延长总截止。缺管道、提前关闭、流错误、无效编码或超限均拒绝成功，取消或超时尽力终止，不宣称撤销已执行的安装。安装截止计时器不阻止退出。面板仅保留安装输出末尾最多 8000 个 UTF-16 单元（含 `[truncated]` 标记）；非零退出或不完整版本探测不显示版本。
- `POST /api/weir-lsp/status`（逐族 PATH 探测 + 版本轻探测）与 `POST /api/weir-lsp/install`（族名校验、平台化命令、argv 直执行无 shell、输出收集、超时终止、退出码归一化）；connection/subprocess 缺席时优雅降级（不注册端点）。面板 UI 置于错误边界内，端点不可用时面板内联错误。
- 语言识别：按目标文件扩展名映射 LSP languageId（`.ts/.tsx/.js/.py/.go/.rs`…），扩展名未知直接拒绝（不起服务器）。

### 语义服务的资源边界

- 同一挂载内，同工作区同语言族共享一次命令查找和完整握手。单个调用取消不取消其他订阅者。服务定义变化、关闭或最后一个会话释放时先撤销旧实例，再并行清理；旧退出只处理原实例。活动操作结束后才计闲置时间。
- 每个挂载最多保留 16 个启动或进程名额、64 个在途文档读取，关闸再开共用额度。未返回的查找、未确认退出的进程和不配合取消的读取仍占名额。每个服务最多 128 个会话、64 个并行操作、64 个待答请求、256 个打开文档（URI 至多 8 KiB）。满额拒绝新调用，不排无限队列。正常关闭最多等 500 ms 的 `shutdown`，随后尝试 `exit` 和宿主句柄终止（启动时设 1 秒宽限）；不等待不返回的终止回执，不代表进程已退出。
- 头含分隔符最多 8 KiB，正文最多 2 MiB，接收积压和待写各最多 4 MiB。每轮最多 64 帧，处理满 256 KiB 后让出事件循环，跨过阈值的单帧仍完整处理。半帧在请求时限内未补齐、长度歧义、非法 UTF-8、JSON 或 RPC 信封、流错误和异常退出都只关闭相应连接，不把后续字节当作成功响应。
- 每次诊断发布最多 512 条、正文 256 KiB；每个实例最多缓存 128 个 URI、合计 2 MiB（按发布帧正文计）。超限、诊断消息不是字符串或范围坐标无效均按协议失败处理，不截断为成功或返回空结果。正常连接在等待窗口内从未收到该文件的诊断时仍返回空列表。
- 上述边界作用于插件接到的 stdio 数据与异步操作，不限制宿主在交付前分配的缓冲，不能中断宿主服务自身的同步操作。管理面板安装与版本探测另走进程助手，不使用此帧协议。

## 边界与失败语义

- 服务器二进制缺失 → 含安装指引的普通工具错误（**保证**不崩溃）。
- 协议错误/超时/握手失败 → 普通工具错误结果，**保证**不中断回合。
- 无注册语言的文件类型 → 拒绝于任何进程启动之前。
- 服务器意外退出 → 记录移除，下次调用懒重启。
- **rename 预检失败（任一目标文件解析/读取/合成失败、编辑范围越界或重叠）→ 整个调用报错，零文件被写**。
- **rename 写入中途失败（`FS_STALE_VERSION`/沙箱拒绝/IO）→ 即停，错误报告精确列出已写与未写文件清单**；文件原行尾风格（LF/CRLF）在写回时保留。
- 服务器未声明 `renameProvider` → 普通工具错误；服务器返回 `documentChanges` → 显式拒绝且零写入（本版本不做文件移动/删除/创建）。
- 命令目录拉取失败 → 面板开关不渲染（宁缺勿假）。
- 能力闸关闭瞬间 → 已启用会话的工具注销、服务器终止；相关等待取消，旧回调不能重启服务；已交付的写入不承诺撤回。
- `lspServers.platforms` 行不在面板可视化编辑器内（面板固定编辑命令/参数/安装命令），需在 `lspServers` JSON 层编辑；解析结果仍是宿主平台的值。

## 与编辑锁的关系

[Edit Lock 编辑锁仲裁](edit-lock.md) 生效时（默认开启；显式关闭须重启），`lsp_rename` 与 `write`／`hash_edit` 一样经锁发布：**整批目标文件在写入前一次性原子获取**（`acquireBatch`/`acquireMany`），任何冲突都意味着零写入、也不新增任何锁；缺失目标直接拒绝整批（rename 从不创建文件）。写入中途失败仍按既有语义即停并精确报告已写与未写的文件清单，不宣称跨文件回滚。

锁开启后的行为细节（安装版运行时集成场景 `editlock-lsp-rename` 实证，见「测试」）：

- **成功路径**：整批目标一次性原子获取，逐文件发布——每个目标在 authority 里落一条 `["lsp_rename",…,索引]` 操作记录（phase `updated`）；成功后临时锁原子释放（批次不占有任何残留锁），锁代际（generation）按资源单调递增。
- **整批拒绝路径（全部零写入、零新锁）**：批次内任一目标被其他会话持有（`resource owned`）；或多个 WorkspaceEdit 条目归一化到同一 canonical 资源（`duplicate canonical rename target`）——注意这把锁关闭时的同名隐患**前移**了：锁关闭时同一文件别名条目表现为写一半后 `FS_STALE_VERSION` 的部分失败（见 `lsp` 场景的 staleProbe 探针），锁开启时该形态在获取阶段即被整批拒绝，不可能造成部分写入。
- **中途失败**：即停。已写文件**不回滚**，历史为 `updated`；从未派发的文件列入 `filesNotWritten`；结果无法确认的已派发文件列入 `filesUncertain`。整批临时锁保留（`ownership retained (no rollback)`）。已安装运行时的独立 QA 场景 `editlock-lsp-uncertain` 在第二目标真实后端写入完成之后、返回确认之前仅抛一次异常：工具如实报告第一目标已写、第二目标不确定、无目标未写；磁盘上第二目标实际也已写，durable 历史为 `unknown` 且资源 fence 与两把锁保留。此为**受控丢失确认模拟**，不是安装版进程崩溃或持久化失败实况。既有 `editlock-lsp-rename` 的 midbatch 则在第二次派发**之前**中止，故 `filesUncertain: []`。

### 重命名差异预检

整批最多 128 个文件、512 个编辑，共享[写前差异预算](hashline-edit.md#写前差异预算)，不按文件重置。原文与编辑正文、比较的前后文本分别累计；在已验证的 UTF-16 编辑范围内按行比较，同一行的编辑合并处理。超限在取得批次租约前拒绝，零写入。逐文件发布前再核对会话、沙箱策略与取消，继续使用预检版本；预计算不能替代确认。取消发生在两次派发之间时已确认目标仍列作已写，其余未派发目标列作未写；若后端已收到写请求而结果未知，按原合同保守列出不确定清单，不自动重试。

## 测试

- `test/client-external-lsp.test.js` 在真实面板分块上控制响应顺序，核对状态迟到、超时重试、安装回执丢失时只读核对、窄容器换行样式及草稿保留。使用模拟通道，不实际安装语言服务。

- [路径故障测试](../../plugins/weir-harness/test/process-path-lifetime.test.js) 在独立临时 HOME 中对助手实际读取的 nvm 目录注入 1.5 秒延迟，核对故障命中、心跳、其他请求、无迟到启动、进程回收与测试凭据隔离。配合 [命令执行器](../../plugins/weir-harness/test/worktree-runner.test.js) 和管理端点用例覆盖分块中文、双 EOF、输出洪峰、取消、迟到流错误与退出未确认。这不是 Windows 实机测试，也不安装软件。

- `test/lsp-bounds.test.js` 验证协议上限、流故障、握手合并、迟到退出、取消、闲置和终止，配合 `test/fixtures/lsp-hang.js` 在[父端看门狗](../contributing/testing.md#宿主故障探针)下核对挂起查找时另一连接的响应与心跳。`test/lsp.test.js` 的 Lifetime 组验证开关、同 ID 的不同 Agent 及注销竞态。这些是隔离管道与模拟进程服务测试，不是安装版验收。

- `test/lsp-rename-lease.test.js` 覆盖批次合计超限、相隔重复行与混合换行、取消及部分写入报告。

- 单元测试：`test/lsp-client.test.js`（帧编解码、握手、路由、通知、超时、关停；注册表语言映射、平台矩阵解析——cpp/lua 三平台配方、全族跨平台泄漏检查（win32 不出现 brew/apt-get/sudo 等）、未知平台中立提示、用户 `platforms` 行只覆盖声明字段、无 `platforms` 条目三平台一致）与 `test/lsp.test.js`（门闸开/关、settings 覆盖优先、命令 on/off/坏参/无 agent、投影折叠、agent/created 恢复、实时翻转、实时调参、五工具链路、安装指引按平台解析（win32 报 winget、不出现 brew）、类型拒绕、用后关停）；`test/lsp-admin.test.js`（status/install/版本探测/退出码归一化/超时终止/HTTP 接线/缺席降级；显式 `platform` 下的 win32 状态与安装 argv）与 `test/lsp-admin-probe.test.js`（探测超时结算后不留下已武装的定时器）；`test/settings.test.js` 钉住 `lspServers` 平台行的接受与拒绝语义。
- 平台可移植语料：`test/process-executable-win32.test.js`（win32 绝对路径形态、`%APPDATA%\npm` 与 `~/.npm-global` 扫描、PATHEXT 探测、无扩展名同名文件不算可执行、PATH 分号拼接、npm 前缀、子环境变量；以及 LLVM／WinGet Links／WindowsApps 扫描目录与 `ProgramFiles`/`LOCALAPPDATA` 注入）与 `test/process-spawn-argv.test.js`（三类真实 shim 拆包（含 npm 自带的 `%NODE_EXE%`/`%NPM_CLI_JS%` 链与**无扩展名目标**）、含空格路径、拆包失败时 `cmd /d /c` 回退且**不含 `/s`**、不安全形状明确拒绝、`.ps1` → powershell、`.exe` 直启、POSIX 不变）。既有 POSIX 语料改为显式传平台（`{ platform: 'darwin' }`）并用跨平台可执行夹具（拷贝当前解释器），使其在 Windows 上同样可跑。已知语言限制：语料中的 corepack fixture 只建模 `IF EXIST "%~dp0\node.exe"` 那一支（真实 `pnpm.CMD` 最后一行 `%*` 属该支；`ELSE` 的裸 `node` 支未被覆盖，因测试的 `existsFile` 接缝使其不可达）。
- 真实 GUI 验收：设置开 → 会话头开关出现 → 点亮 → 四工具可见 → 熄灭 → 消失 → 设置关 → 开关消失（用户桌面验收）。
- **Edit Lock 下的真实重命名**：集成场景 `editlock-lsp-rename`（`WEIR_IT_EDIT_LOCK=1`，八次顺序 headless 启动共用**独立** `<ws>/editlock-lsp-rename/.weir/edit-lock` 权威、该目录下新播种的 LF/CRLF 双文件与协议服务器）：freeze（foreign 锁经 bounded hold 跨进程保留为 user-interrupted）→ conflict（foreign 锁使整批拒绝、零写入/零新锁）→ thaw（auto-resume 后释放）→ missing／mixed（协议夹具显式输出缺失目标，mixed 把有效现存目标排在缺失目标之前；两者均在预检拒绝，原字节不变、目标不创建、无新锁或操作）→ apply（跨文件成功、临时锁释放、CRLF 保留）→ duplicate（同文件别名写前拒绝）→ midbatch（第一文件落盘后中止、第二文件零记录、两临时锁保留）。运行：`WEIR_IT_DSH_EXEC=<安装版 CLI> node run.mjs editlock-lsp-rename`（43/43）；`6d43a77` 的独立根修复了全量集成中先前场景残留锁／篡改共享 `probe.ts` 导致的 9 项串扰，现整套运行中本场景也 **43/43**，全套剩余 19 项为历史 Office 候选缺失，**不**称为全套绿。`test/lsp.test.js` 直接钉住缺失／混合预检及真实 Host 边界单测的非空 `filesUncertain`；另有下述安装版受控丢确认场景，不把它叫作生产崩溃。
- **安装版不确定发布实证**：`WEIR_IT_ROOT=<全新临时根> WEIR_IT_DSH_EXEC=<安装版 CLI> node run.mjs editlock-lsp-uncertain`（8/8）；只在该场景启用的 QA 插件先于 Edit Lock 发布者安装，包装真实 `ctx.fs.writeText`，严格匹配第二文件、`replaceIfVersion` 和预期全文；await 底层写成功后抛出丢失确认错误，不替换工具或管理视图。独立 `<ws>/editlock-lsp-uncertain` 管理域、协议服务器和两份初始文件不受共享根其他场景影响；断言完整工具原文、双文件实际字节、unknown operation 的 resource fence、双临时锁状态及 CLI 退出码。
