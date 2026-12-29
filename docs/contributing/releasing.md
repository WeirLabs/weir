# 发布

> 本文件是打版与发布的唯一权威：版本号怎么走、`release.mjs` 做什么、npm 发布走哪条管线、打版后必须核对什么。

## 1. 打版是什么

版本号语义化。一次打版 = 三处同步落地：

1. `CHANGELOG.md` 的 `[Unreleased]` 段落固化为 `[X.Y.Z] - YYYY-MM-DD` 版本段；
2. `plugins/weir-harness/package.json` 的 `version` bump 到 `X.Y.Z`；
3. `git tag vX.Y.Z` 打在该提交上。

版本号、CHANGELOG 版本段、git tag、npm 包版本四者不一致即事故（0.7.0 与 tag 脱节的教训）。打版由 `scripts/release.mjs` 编排，手工打版等于跳过门禁。

## 2. `scripts/release.mjs`

常规打版只需可用的 DSH CLI，不需要图形会话、测试 registry 或原生回执。以 `3.1.1 → 3.1.2` 为例，在干净的发布 checkout 中先预演，确认通过后再正式打版：

```sh
node scripts/release.mjs 3.1.2 --dry-run
node scripts/release.mjs 3.1.2
```

- **前置**：工作树干净、`vX.Y.Z` tag 尚不存在；当前 manifest 与目标版本均为精确 `X.Y.Z` 且不同，CHANGELOG 的 `[Unreleased]` 不为空。
- **动作顺序**：通用预检（如需桌面专项，按 §2.1 加验）→ 固化 CHANGELOG、bump manifest → 静态检查、单元测试、全量无界面集成测试 → 提交（`chore: release vX.Y.Z`，只暂存 CHANGELOG 与 manifest）→ 轻量 tag → 输出 GitHub handoff。
- **`--dry-run`**：全部计算与门禁照跑，但不写文件、不提交、不打 tag；完成文案只预告真实运行的 commit/tag 与 GitHub handoff。
- **`--skip-it`**：仅跳过集成测试；不能跳过原生 Desktop 预检。打版前仍必须确保全量集成测试已实际运行并通过（见 [testing.md](testing.md)）。
- **迁移兼容**：旧调用中的 `--no-publish` 仍被接受，但只发出弃用提示且不影响任何选项或步骤；新调用不要传该参数。

常规路径不设置 `WEIR_UPGRADE_EVIDENCE`。日志 `native Desktop evidence not required` 表示未要求桌面专项，不表示原生升级通过。自动检查失败不会提交或打 tag；正式运行已写入的版本文件需先核对，再恢复干净工作树。

### 2.1 原生 Desktop 专项（非常规步骤）

已知升级失败必须阻止发布。升级事故需复验或维护者明确指定时，由发布负责人记录原因、运行探针，预演与正式打版均将 `WEIR_UPGRADE_EVIDENCE` 设为同一份本轮 `matrix.json` 的绝对路径。只要设置该变量（包括空值）就强制校验；相对路径、文件缺失、证据不匹配或不完整均在写入前失败。无法取得合格证据时报告阻塞，不让用户代跑，也不得清掉变量按常规重试。校验通过才输出证据类型、文件摘要和 tarball SRI，仍须执行自动检查。

两种历史情况即使未设置变量也强制要求证据：目标 `2.7.5` 要求 §2.1.2 的双源升级矩阵；**只有当前 manifest 为 `2.7.6`、目标为 `3.0.0`** 时，要求一轮 DSH `0.3.0-rc.1` 原生全新安装与启动：旧包不支持新宿主，不能用旧宿主或升级回执代替。预检按版本对选择，不能用环境变量切换。两种路径共用打包步骤与 `WEIR_UPGRADE_EVIDENCE`。

**`3.2.4 → 3.2.5` 是维护者指定的必做专项。** 从公开的 `3.2.4` 分别运行 `mounted` 和 `idle`，升级到同一个 `3.2.5` 候选包。探针检查已安装的 Desktop，预检核对两条 `run.json` 的 `version`，均须精确匹配 DSH `0.3.0-rc.5`。预演和正式打版都必须设置 `WEIR_UPGRADE_EVIDENCE`，指向同一份 `matrix.json` 的绝对路径。宿主更新准入结果不能替代插件升级证据。

升级专项中，`3.1.1 → 3.1.2`、`3.1.0 → 3.1.1` 和 `3.0.3 → 3.1.0` 使用相同的宿主约束。每条升级路径都须分别运行 `mounted` 和 `idle` 探针。探针检查已安装的 Desktop，发布预检逐条检查 `run.json` 的 `version`，均须精确匹配 DSH `0.3.0-rc.4`。

在与待发布代码一致的独立 checkout 中把 bundle manifest 的 `version` 改为目标版本（只改该字段，保留原字节格式），按发布流程装好依赖，再正常打包，不跳过 `prepack`。别在准备打版的干净工作树里改 manifest：

```sh
# 从候选 checkout 的根目录执行；换成实际目标版本。
export WEIR_QA_TO=3.0.0
node --input-type=module -e 'import { readFileSync, writeFileSync } from "node:fs"; import { bumpManifestVersion } from "./scripts/release.mjs"; const p = "plugins/weir-harness/package.json"; writeFileSync(p, bumpManifestVersion(readFileSync(p, "utf8"), process.env.WEIR_QA_TO))'
export QA_PACK_DIR="$(mktemp -d)"
(cd plugins/weir-harness && npm pack --pack-destination "$QA_PACK_DIR")
export QA_TARBALL="$QA_PACK_DIR/weir-harness-$WEIR_QA_TO.tgz"
export WEIR_QA_TO_INTEGRITY="sha512-$(openssl dgst -sha512 -binary "$QA_TARBALL" | openssl base64 -A)"
```

测试 registry 只监听 `127.0.0.1`，仅以 `GET`/`HEAD` 提供原样 tarball，不代理写操作。下列命令在同一终端启动最小只读 registry，候选的 metadata 取自刚打包的 manifest，`time` 中的候选时间取原始打包文件的实际 `mtime`，不回填旧日期，也不放宽 pnpm 或 registry 策略。`3.0.0` 不传源版本；升级专项在 `node --input-type=module -` 后追加当前发布 manifest 对应的公开源版本（历史目标 `2.7.5` 追加 `2.7.3 2.7.4`），从公共 npm 下载并校验源包。

```sh
node --input-type=module - <<'JS'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
const name = 'weir-harness', npm = `https://registry.npmjs.org/${name}`
const target = process.env.WEIR_QA_TO, archive = process.env.QA_TARBALL
const get = async url => {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res
}
const { versions: published, time: publishedTime } = await (await get(npm)).json()
const digest = (kind, bytes, encoding) => createHash(kind).update(bytes).digest(encoding)
const sri = bytes => `sha512-${digest('sha512', bytes, 'base64')}`
const versions = {}, time = {}, tarballs = {}
for (const v of process.argv.slice(2)) {
  const meta = published[v], bytes = Buffer.from(await (await get(meta.dist.tarball)).arrayBuffer())
  if (sri(bytes) !== meta.dist.integrity) throw new Error(`Integrity mismatch: ${v}`)
  versions[v] = meta; time[v] = publishedTime[v]; tarballs[v] = bytes
}
const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json']))
const bytes = readFileSync(archive)
if (manifest.name !== name || manifest.version !== target || sri(bytes) !== process.env.WEIR_QA_TO_INTEGRITY || published[target]) {
  throw new Error('Expected the unpublished candidate tarball and its exact integrity')
}
versions[target] = { ...manifest, dist: { integrity: sri(bytes), shasum: digest('sha1', bytes, 'hex') } }
tarballs[target] = bytes; time[target] = statSync(archive).mtime.toISOString()
let origin
createServer((req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405).end(); return }
  const path = new URL(req.url, origin).pathname
  const v = path.split('/').at(-1)
  const packument = { name, versions, time: { ...time, modified: new Date().toISOString() }, 'dist-tags': { latest: target } }
  const body = path === `/${name}` ? packument
    : path === `/${name}/${v}` ? versions[v === 'latest' ? target : v]
      : tarballs[Object.keys(versions).find(version => versions[version].dist.tarball === origin + path)]
  if (!body) { res.writeHead(404).end(); return }
  const binary = Buffer.isBuffer(body)
  res.setHeader('content-type', binary ? 'application/octet-stream' : 'application/json')
  res.end(req.method === 'HEAD' ? undefined : binary ? body : JSON.stringify(body))
}).listen(0, '127.0.0.1', function () {
  origin = `http://127.0.0.1:${this.address().port}`
  for (const [v, meta] of Object.entries(versions)) {
    versions[v] = { ...meta, dist: { ...meta.dist, tarball: `${origin}/${name}/-/${name}-${v}.tgz` } }
    console.log(v, meta.dist.integrity)
  }
  console.log(`WEIR_QA_REGISTRY=${origin}/`)
})
JS
```

#### 2.1.1 仅 2.7.6 → 3.0.0：全新安装

在另一终端从仓库根目录运行，使用独立于 checkout 的绝对证据目录：

```sh
export WEIR_QA_REGISTRY='http://127.0.0.1:<上一步的端口>/'
export WEIR_QA_TO=3.0.0 WEIR_QA_TO_INTEGRITY='<上一步的候选 sha512-…>'
export WEIR_QA_ROOT="$(mktemp -d)"
unset WEIR_QA_EXPECT WEIR_QA_FROM WEIR_QA_FROM_INTEGRITY
node plugins/weir-test-harness/spikes/registry-upgrade/run.mjs fresh --candidate-probe
```

只接受退出 `0`、`fresh-verified`。保留 `Evidence:` 指向的整个原始目录（包括 `pinned/` 和隔离 profile），不移动或修改文件。回到干净的发布 checkout，运行 `WEIR_UPGRADE_EVIDENCE=/absolute/path/to/fresh-xxxxxx/matrix.json node scripts/release.mjs 3.0.0 --dry-run`。预检核对空 profile、原生 CLI 精确安装与退出码、tarball SRI、pnpm 锁、已安装包清单、运行中 Host 的 `dsh-base` 版本和 Weir 启用状态、Desktop 版本显示，以及同一 Host 和窗口中新建 Weir 会话的原生能力回执、Skill marker 和可交互面板。此轮不声称验证了旧会话或设置迁移。

#### 2.1.2 升级专项（以下以 2.7.5 为例）
在另一终端从仓库根目录运行 [stock Desktop 探针](../../plugins/weir-test-harness/spikes/registry-upgrade/README.md)。它在独立 profile 中装源包，用原生 GUI 确认更新，并自动植入会话、设置和 inert Skill marker，用于回读；无需在 Desktop 里手工操作。逐条运行，不用 `WEIR_QA_EXPECT`：

```sh
fixture="$PWD/plugins/weir-test-harness/spikes/registry-upgrade"
export WEIR_QA_REGISTRY='http://127.0.0.1:<上一步的端口>/'
export WEIR_QA_TO=2.7.5
export WEIR_QA_TO_INTEGRITY='<上一步的候选 sha512-…>'
unset WEIR_QA_EXPECT
WEIR_QA_FROM=2.7.3 node "$fixture/run.mjs" mounted --candidate-probe
WEIR_QA_FROM=2.7.4 node "$fixture/run.mjs" mounted --candidate-probe
WEIR_QA_FROM=2.7.3 node "$fixture/run.mjs" idle --candidate-probe
```

`2.7.5` 必须有公开 `2.7.3` 和 `2.7.4` 各一条 mounted 路径，及至少一条来自其中之一的 idle 对照；其他升级专项改为当前发布 manifest 对应的公开版本各跑一条 `mounted` 和 `idle`，并将公共 registry 中该源版本的 `dist.integrity` 设为 `WEIR_QA_FROM_INTEGRITY`（`2.7.3`、`2.7.4` 的值已内置）。保留打包产物和每轮原始目录。把下面的 `matrix.json` 放在这些目录的共同父目录（如探针的 `.qa/`），按真实目录名改相对路径，不修改原始 JSON：

```json
{
  "version": "2.7.5",
  "legs": ["mounted-aaaaaa/run.json", "mounted-bbbbbb/run.json", "idle-cccccc/run.json"]
}
```

回到干净的发布 checkout，运行 `WEIR_UPGRADE_EVIDENCE=/absolute/path/to/matrix.json node scripts/release.mjs 2.7.5 --dry-run`。原生更新必须 pnpm 退出 `0`、没有 `restore`、返回安装目标，且磁盘和 Host 列表都核对出目标版。`applied` 要在原 Host 和窗口通过回读，不得用重启补救；`restart-required` 是正常结果，但须有普通退出和同一隔离 profile 的新 Host 启动证据，并在重启后核对目标版本、可交互面板、新 Weir 会话能力与旧会话记录，无需验证待重启阶段的跨版本互通。单独的 `applied`、仅冷安装、或 UI 上的版本号不算通过。

仅 mounted 路径要求旧会话的原始事件回执：保留 `rpc-history-{command,rename,before,after}.json` 与 `candidate-history.json`。预检核对原生 `session/events` 在更新前与目标生效后读取的是同一旧会话、同一事件序号边界，且 `command/run`、`command/done`（含回执正文）和 `session/title` 记录完全一致。仅有会话列表标题不算通过；idle 对照无需旧会话历史。

预检使用 `npm pack --dry-run --ignore-scripts --json` 的真实文件清单，按相对路径与文件字节计算 SHA-256（包括二进制和 npm 自动纳入的 bundle README、存在时的 LICENSE；仓库根 README/LICENSE 不在当前 bundle 中）。只在内存里换成目标 manifest，比较探针逐文件核对过的目标 tarball。矩阵各轮必须报告同一个目标 tarball 的 SHA-512 SRI；即使解包后的路径与字节完全相同，也不能混用分别打包的不同 tarball。发布时 `prepack` 重建已提交的 client chunk 清单；先把构建产物同步提交，若构建造成产物字节变化，需要重跑验收。只信任本机原始探针输出；这不是远程证明，也不在 GitHub 发版流程中读取本地证据。

## 3. npm 发布管线

npm 发布只能由 GitHub Actions 执行，使用 OIDC Trusted Publishing：

1. 按 §2 完成预演和正式打版（仅专项需按 §2.1 提供证据），得到 release 提交与 `vX.Y.Z` tag；
2. 执行 `git push origin main`，再执行 `git push origin vX.Y.Z`；
3. `.github/workflows/release.yml` 由 tag 推送触发：先校验 tag 与 manifest 版本一致（防手工乱打 tag），再由 `prepare release notes` 提取 CHANGELOG 对应版本段并校验非空，随后经 npm OIDC Trusted Publishing 以 `--provenance --access public` 发布 `weir-harness`，最后只用已验证的 `/tmp/release-notes.md` 创建 GitHub Release。

GitHub 工作流任一步失败时，只能修复工作流或预检输入后重跑该工作流；不得回退到本地 npm/pnpm publish，也不得为同一版本重复打 tag。

发布后必须验证两件事均已就位：registry 的 `dist-tags.latest`，以及 GitHub Release（notes 取自 CHANGELOG 对应版本段）。

manifest 契约（`files` 白名单、`prepack` 门禁、patch 行说明符）与安装侧兼容性校验见 [npm-distribution](../features/npm-distribution.md)。

## 4. 打版必须同步的两处

- **README**：安装说明中的包名版本号（`weir-harness@X.Y.Z`）与顶部版本徽标随打版一并 bump，与 manifest 版本保持一致。
- **兼容性矩阵**：[docs/compatibility.md](../compatibility.md) 必须登记新版本行（Weir 版本 / 支持的 DSH 版本 / 状态 / 备注）。涉及 DSH 支持边界变化时标注「最后支持版本」/「起需要 …」，并在 CHANGELOG 版本段开头同步提示。

另按[官网同步清单](documentation.md#官网同步清单)核对包内 README 与独立 `gh-pages` 候选页面。确认 npm `latest` 就位后再对外推荐新版；官网部署不属于打版脚本的动作。

## 5. 打版前门禁

- 静态检查、单元测试、集成测试全绿（矩阵见 [testing.md](testing.md)）；集成测试的运行环境与运行时覆盖见该文档 §4。
- 仅桌面专项：原生 Desktop 证据通过，且与本次目标版本的打包文件一致（见 §2.1）。
- CHANGELOG 的 `[Unreleased]` 段落已写全（新增 / 修复 / 破坏性变更），格式见 [documentation.md](documentation.md)。
- README 版本信息与 `docs/compatibility.md` 矩阵按 §4 更新完毕。
