import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveWindowsBranding, stripVerbatimPrefix, toFileUri, wrapPngAsIco } from '../src/notify/windows-branding.js'

function png(width, height) {
  const bytes = Buffer.alloc(33)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10])
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function files(initial = []) {
  const data = new Map(initial), writes = [], dirs = []
  return { data, writes, dirs, options: {
    env: {}, execPath: '', resourcesPath: '',
    existsSync: p => data.has(p), readFileSync: p => data.get(p),
    writeFileSync: (p, bytes) => { data.set(p, bytes); writes.push(p) }, mkdirSync: p => dirs.push(p),
  } }
}
const identity = { aumid: 'DeepSeek.Harness.Weir', displayName: 'DeepSeek Harness' }

test('PNG-in-ICO uses the exact Vista+ header and preserves payload bytes', () => {
  const raw = png(256, 48)
  const icon = wrapPngAsIco(raw)
  assert.equal(icon.length, raw.length + 22)
  assert.equal(icon.readUInt16LE(0), 0)
  assert.equal(icon.readUInt16LE(2), 1)
  assert.equal(icon.readUInt16LE(4), 1)
  assert.equal(icon[6], 0)
  assert.equal(icon[7], 48)
  assert.equal(icon.readUInt16LE(10), 1)
  assert.equal(icon.readUInt16LE(12), 32)
  assert.equal(icon.readUInt32LE(14), raw.length)
  assert.equal(icon.readUInt32LE(18), 22)
  assert.deepEqual(icon.subarray(22), raw)
  assert.throws(() => wrapPngAsIco(Buffer.alloc(2)), RangeError)
})

test('Windows normal and UNC paths produce proper file URLs', () => {
  assert.equal(stripVerbatimPrefix('\\\\?\\C:\\Icons\\icon.png'), 'C:\\Icons\\icon.png')
  assert.equal(stripVerbatimPrefix('\\\\?\\UNC\\host\\share\\icon.png'), '\\\\host\\share\\icon.png')
  assert.equal(toFileUri('C:\\path with space\\#图%.png'), 'file:///C:/path%20with%20space/%23%E5%9B%BE%25.png')
  assert.equal(toFileUri('\\\\?\\UNC\\host\\share\\my icon.png'), 'file://host/share/my%20icon.png')
})

test('resolves Windows PNG ahead of generic assets and reuses valid cache contents', () => {
  const raw = png(128, 128)
  const f = files([['C:\\app\\resources\\icon-windows.png', raw], ['C:\\app\\resources\\icon.png', png(64, 64)]])
  const options = { ...f.options, resourcesPath: '\\\\?\\C:\\app\\resources', env: { LOCALAPPDATA: 'C:\\User Data' } }
  const branding = resolveWindowsBranding(options)
  assert.deepEqual(branding, { ...identity,
    icoPath: 'C:\\User Data\\DeepSeekHarness\\weir-notify\\dsh-icon.ico',
    pngPath: 'C:\\User Data\\DeepSeekHarness\\weir-notify\\dsh-icon.png' })
  assert.deepEqual(f.data.get(branding.icoPath), wrapPngAsIco(raw))
  assert.deepEqual(f.data.get(branding.pngPath), raw)
  assert.deepEqual(resolveWindowsBranding(options), branding)
  assert.equal(f.writes.length, 2)
})

test('finds an installed ICO and extracts its embedded PNG even when discovered through ancestors', () => {
  const raw = png(64, 64), ico = wrapPngAsIco(raw)
  const f = files([['C:\\app\\resources\\icon.ico', ico]])
  const branding = resolveWindowsBranding({ ...f.options, env: { DSH_INSTALL_DIR: 'C:\\app\\resources\\app.asar\\dsh' }, cacheDir: 'C:\\cache' })
  assert.deepEqual(f.data.get(branding.icoPath), ico)
  assert.deepEqual(f.data.get(branding.pngPath), raw)
})

test('looks under executable resources and skips corrupt, missing and unwritable icons', () => {
  const f = files([['C:\\app\\resources\\icon-windows.png', Buffer.alloc(2)], ['C:\\app\\resources\\icon.png', png(128, 128)]])
  const options = { ...f.options, execPath: 'C:\\app\\Desktop.exe', cacheDir: 'C:\\cache' }
  assert.ok(resolveWindowsBranding(options).icoPath)
  assert.deepEqual(resolveWindowsBranding({ ...options, writeFileSync() { throw Error('denied') }, cacheDir: 'C:\\denied' }), identity)
  assert.deepEqual(resolveWindowsBranding({ ...options, existsSync() { return false } }), identity)
  assert.deepEqual(resolveWindowsBranding({ ...options, mkdirSync() { throw Error('denied') } }), identity)
})
