import { existsSync as exists, mkdirSync as mkdir, readFileSync as read, writeFileSync as write } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { tmpdir } from 'node:os'

export const WINDOWS_AUMID = 'DeepSeek.Harness.Weir'
export const WINDOWS_DISPLAY_NAME = 'DeepSeek Harness'
const PNG_SIGNATURE = Buffer.from(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10))

/** @typedef {{ aumid: string, displayName: string, icoPath?: string, pngPath?: string }} WindowsBranding */

/** @param {Uint8Array} bytes */
function pngDimensions(bytes) {
  if (bytes.length < 33 || !PNG_SIGNATURE.equals(bytes.subarray(0, 8))) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null // IHDR
  const width = view.getUint32(16), height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : null
}

/** Wrap a PNG in an ICONDIR plus one Vista+ PNG ICONDIRENTRY. @param {Uint8Array} png */
export function wrapPngAsIco(png) {
  const size = pngDimensions(png)
  if (!size || size.width > 256 || size.height > 256) throw new RangeError('An ICO needs a PNG with dimensions in 1–256 pixels')
  const ico = Buffer.alloc(22 + png.length)
  const header = new DataView(ico.buffer, ico.byteOffset, 22)
  header.setUint16(2, 1, true) // icon, not cursor
  header.setUint16(4, 1, true) // one entry
  header.setUint8(6, size.width % 256) // 0 encodes 256
  header.setUint8(7, size.height % 256)
  header.setUint16(10, 1, true) // color planes
  header.setUint16(12, 32, true)
  header.setUint32(14, png.length, true)
  header.setUint32(18, 22, true)
  ico.set(png, 22)
  return ico
}

/** @param {string} path */
export function stripVerbatimPrefix(path) {
  return path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
}

/** @param {string} winPath */
export function toFileUri(winPath) {
  const path = stripVerbatimPrefix(winPath).replace(/\\/g, '/')
  const parts = path.split('/')
  const encoded = parts.map((part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join('/')
  if (path.startsWith('//')) return `file:${encoded}`
  return path.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`
}

/** @param {string} path */
function pathApi(path) {
  return /^[A-Za-z]:|\\/.test(path) ? win32 : { join, dirname }
}

/** @param {Uint8Array} bytes */
function isIco(bytes) {
  if (bytes.length < 22) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(4, true)
  const directoryEnd = 6 + count * 16
  if (view.getUint16(0, true) !== 0 || view.getUint16(2, true) !== 1 || !count || directoryEnd >= bytes.length) return false
  for (let entry = 6; entry < directoryEnd; entry += 16) {
    const size = view.getUint32(entry + 8, true), offset = view.getUint32(entry + 12, true)
    if (!size || offset < directoryEnd || offset + size > bytes.length) return false
  }
  return true
}

/** @param {Uint8Array} ico */
function embeddedPng(ico) {
  const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength)
  let best, area = 0
  for (let i = 0; i < view.getUint16(4, true); i++) {
    const entry = 6 + i * 16
    const size = view.getUint32(entry + 8, true), offset = view.getUint32(entry + 12, true)
    const png = ico.subarray(offset, offset + size)
    const dimensions = pngDimensions(png)
    if (dimensions && dimensions.width * dimensions.height > area) {
      best = png
      area = dimensions.width * dimensions.height
    }
  }
  return best
}

/**
 * Resolve installed icon assets only; no assets are bundled and stale caches
 * are not used when the desktop installation has gone away.
 * @param {{ env?: Record<string, string | undefined>, resourcesPath?: string, execPath?: string, cacheDir?: string,
 *   existsSync?: (p: string) => boolean, readFileSync?: (p: string) => Uint8Array,
 *   writeFileSync?: (p: string, data: Uint8Array) => void, mkdirSync?: (p: string, options: { recursive: true }) => unknown }} [options]
 * @returns {WindowsBranding}
 */
export function resolveWindowsBranding({
  env = process.env, resourcesPath = /** @type {{ resourcesPath?: string }} */ (/** @type {unknown} */ (process)).resourcesPath,
  execPath = process.execPath, cacheDir, existsSync = exists, readFileSync = read, writeFileSync = write, mkdirSync = mkdir,
} = {}) {
  const branding = { aumid: WINDOWS_AUMID, displayName: WINDOWS_DISPLAY_NAME }
  const dirs = new Set()
  if (resourcesPath) dirs.add(stripVerbatimPrefix(resourcesPath))
  for (const exe of [env.DSH_NODE_EXECUTABLE, execPath]) {
    if (!exe) continue
    const path = stripVerbatimPrefix(exe), api = pathApi(path)
    dirs.add(api.join(api.dirname(path), 'resources'))
  }
  if (env.DSH_INSTALL_DIR) {
    let dir = stripVerbatimPrefix(env.DSH_INSTALL_DIR)
    const api = pathApi(dir)
    for (;;) {
      const parent = api.dirname(dir)
      if (parent === dir) break
      dirs.add(api.join(dir, 'resources'))
      if (/[\\/]resources$/i.test(dir)) dirs.add(dir)
      dir = parent
    }
  }
  /** @type {Uint8Array | undefined} */
  let png, ico
  for (const dir of dirs) {
    for (const name of ['icon-windows.png', 'icon.png', 'icon.ico']) {
      const path = pathApi(dir).join(dir, name)
      try {
        if (!existsSync(path)) continue
        const bytes = readFileSync(path)
        if (name.endsWith('.ico')) {
          if (!isIco(bytes)) continue
          ico ??= bytes
          png ??= embeddedPng(bytes)
        } else {
          if (!pngDimensions(bytes)) continue
          png ??= bytes
          if (!ico) { try { ico = wrapPngAsIco(bytes) } catch { /* Larger PNGs still work as a toast image. */ } }
        }
      } catch { /* An unreadable candidate does not hide the next one. */ }
      if (png && ico) break
    }
    if (png && ico) break
  }
  if (!png && !ico) return branding
  const base = stripVerbatimPrefix(env.LOCALAPPDATA || tmpdir())
  const directory = cacheDir ? stripVerbatimPrefix(cacheDir) : pathApi(base).join(base, 'DeepSeekHarness', 'weir-notify')
  try { mkdirSync(directory, { recursive: true }) } catch { return branding }
  const api = pathApi(directory)
  /** @param {string} name @param {Uint8Array | undefined} bytes */
  function cache(name, bytes) {
    if (!bytes?.length) return undefined
    const path = api.join(directory, name)
    try {
      let previous
      try { if (existsSync(path)) previous = readFileSync(path) } catch { /* Replace an unreadable cache. */ }
      if (!previous || !Buffer.from(bytes).equals(previous)) writeFileSync(path, bytes)
      return path
    } catch { return undefined }
  }
  const icoPath = cache('dsh-icon.ico', ico), pngPath = cache('dsh-icon.png', png)
  return { ...branding, ...(icoPath && { icoPath }), ...(pngPath && { pngPath }) }
}
