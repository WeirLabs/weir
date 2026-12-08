// Run with the installed Electron binary as Node for asar reads. Chrome gets
// only local fixture bytes (file://); it never connects to a DSH server.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { once } from 'node:events'
import { connectCdp, waitFor } from '../taste/cdp.mjs'

const [native, output] = process.argv.slice(2)
assert(native && output && process.env.DSH_INSTALL_DIR, 'provide native event JSON, new evidence directory and DSH_INSTALL_DIR')
const out = resolve(output)
const packages = dirname(process.env.DSH_INSTALL_DIR)
const dist = join(packages, 'dsh-web-frontend', 'dist')
const page = join(out, 'offline.html')
const modules = ['dsh-client-ui-conversation', 'dsh-client-ui-chat', 'dsh-client-ui-tool']
const fixture = JSON.parse(readFileSync(native, 'utf8'))
const localeFiles = ['dsh-client-ui-conversation/src/client/locales.ts', 'dsh-client-ui-chat/src/client/locale.ts']
const localeSources = new Map(localeFiles.map(path => [path, readFileSync(join(packages, path))]))
const dictionaries = Object.fromEntries(await Promise.all([...localeSources.values()].map(async source => {
  const js = stripTypeScriptTypes(source.toString())
  const { NS, en } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
  return [NS, en]
})))
const escape = value => JSON.stringify(value).replaceAll('<', '\\u003c')
const digest = value => createHash('sha256').update(value).digest('hex')
const assets = ['index.html', ...readdirSync(join(dist, 'assets')).filter(f => /^(?:index|vendor)-.*\.(?:js|css)$/.test(f)).map(f => `assets/${f}`)]
mkdirSync(out)
mkdirSync(join(out, 'assets'))
for (const asset of assets.slice(1)) copyFileSync(join(dist, asset), join(out, asset))
for (const pkg of modules) copyFileSync(join(packages, pkg, 'lib/client.js'), join(out, `${pkg}.js`))
mkdirSync(join(out, 'module-assets'))
for (const asset of readdirSync(join(packages, 'dsh-client-ui-chat/lib/assets'))) {
  copyFileSync(join(packages, 'dsh-client-ui-chat/lib/assets', asset), join(out, 'module-assets', asset))
}
copyFileSync(new URL('./browser-replay.js', import.meta.url), join(out, 'browser-replay.js'))
const html = readFileSync(join(dist, 'index.html'), 'utf8')
writeFileSync(page, html.replace('</head>', `
<script>
(() => {
  const modules = {};
  let start;
  window.__DSH_BOOT_READY__ = Promise.withResolvers();
  window.__ModuleLoader__ = { load({id, factory}) {
    const require = name => {
      if (!(name in modules)) throw new Error('Unresolved module ' + name);
      return modules[name];
    };
    require.asset = name => new URL('./module-assets/' + name.split('/').at(-1), location.href).href;
    modules[id] = factory(require);
  }, create(opts) { return start.create(opts) } };
  window.addEventListener('error', error => { window.maskError ??= error.error?.stack || error.message; });
  window.maskReplay = { modules, fixture: ${escape(fixture)}, dictionaries: ${escape(dictionaries)},
    WebBuiltins: [${escape(modules)}, val => { start = { create(opts) {
      const result = val.create(opts); window.runMaskReplay().catch(error => { window.maskError = String(error.stack || error); }); return result;
    } }; }] };
})()
</script>
<script src="./browser-replay.js"></script>
<style>
  #root { display: none; }
  body { background: var(--dsw-alias-bg-base,#fff); }
  #mask-replay { max-width: 1000px; margin: 38px auto; padding: 0 18px; }
  #mask-replay h1 { font-size: 24px; margin: 0; }
  #mask-replay p { opacity: .7; }
  #mask-replay section { border-top: 1px solid #aaa; margin: 25px 0; padding: 14px 0; }
  #mask-replay h2 { font-size: 15px; margin: 0 0 12px; }
</style>
</head>`).replace('</body>', '<script>window.__DSH_BOOT_READY__.resolve()</script></body>'))
const chrome = process.env.WEIR_MASK_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const profile = join(out, 'chrome-profile')
const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--lang=en-US',
  '--disable-background-networking', '--disable-extensions', '--allow-file-access-from-files', '--no-first-run', 'about:blank'], { stdio: 'ignore' })
let cdp
try {
  const port = await waitFor(() => Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]), 10_000)
  cdp = await connectCdp(port)
  await cdp.setViewport(1100, 800)
  await cdp.setColorScheme('light')
  await cdp.request('Page.navigate', { url: pathToFileURL(page).href })
  const result = await waitFor(() => cdp.evaluate('window.maskError || (document.querySelector("[data-chat-call-id]") && window.maskReport)'), 8_000)
    .catch(async error => {
      const diag = await cdp.evaluate(`({ url: location.href, text: document.body.textContent.slice(0, 500), boot: !!window.__DSH_BOOT_READY__, replay: !!window.runMaskReplay,
        modules: Object.keys(window.maskReplay?.modules ?? {}) })`)
      const logs = cdp.events.filter(e => ['Runtime.exceptionThrown', 'Runtime.consoleAPICalled'].includes(e.method))
      writeFileSync(join(out, 'failure.json'), JSON.stringify({ diag, logs }, null, 2))
      throw error
    })
  if (!Array.isArray(result)) {
    const diag = await cdp.evaluate(`({ packages: window.maskReplay.WebBuiltins[0], modules: Object.keys(window.maskReplay.modules), loader: String(window.__ModuleLoader__.load) })`)
    const logs = cdp.events.filter(e => ['Runtime.exceptionThrown', 'Runtime.consoleAPICalled'].includes(e.method))
    writeFileSync(join(out, 'failure.json'), JSON.stringify({ diag, logs }, null, 2))
    throw new Error(result)
  }
  await cdp.screenshot(join(out, 'collapsed.png'))
  for (const { callId } of result) {
    const selector = `[data-chat-call-id="${callId}"] [aria-expanded="false"]`
    const coords = await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 } })()`)
    assert(coords, `not expandable: ${callId}`)
    await cdp.request('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...coords })
    await cdp.request('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...coords })
  }
  const dom = await cdp.evaluate(`Array.from(document.querySelectorAll('[data-chat-call-id]'), el => ({
    callId: el.getAttribute('data-chat-call-id'), expanded: !!el.querySelector('[aria-expanded="true"]'),
    original: el.innerText.includes(el.innerText.includes('superseded') ? 'superseded first line' : 'MASKING_ORIGINAL_ONLY'),
    pointer: el.innerText.includes('[Weir masked observation]'), preview: el.innerText.slice(0,300) }))`)
  assert(dom.length === 2 && dom.every(row => row.expanded && row.original && !row.pointer), JSON.stringify(dom))
  const exceptions = cdp.events.filter(e => e.method === 'Runtime.exceptionThrown')
  assert.deepEqual(exceptions, [])
  await cdp.screenshot(join(out, 'expanded.png'))
  const evidence = { browser: await cdp.request('Browser.getVersion'), transport: 'offline file://, no app server',
    nativeEventsSha256: digest(readFileSync(native)), installedModules: Object.fromEntries(modules.map(pkg => [pkg, digest(readFileSync(join(out, `${pkg}.js`)))])),
    installedLocaleSources: Object.fromEntries([...localeSources].map(([path, bytes]) => [path, digest(bytes)])),
    installedAssets: Object.fromEntries(assets.slice(1).map(asset => [asset, digest(readFileSync(join(out, asset)))])), result, dom, exceptions: exceptions.length }
  writeFileSync(join(out, 'browser.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log('PASS: installed Chat retains canonical tool cards in cold and incremental replay; both native rows expanded in Chrome')
} finally {
  cdp?.close()
  if (proc.exitCode === null && proc.signalCode === null) {
    const closed = once(proc, 'close')
    proc.kill()
    await closed
  }
}
