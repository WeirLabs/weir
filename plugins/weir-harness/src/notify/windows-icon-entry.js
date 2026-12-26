// Fixed, one-shot process. No request-controlled path or operation.
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { resolveWindowsBranding } from './windows-branding.js'

const env = process.env
const deadline = performance.now() + 4500
const live = () => performance.now() < deadline && !process.stdin.destroyed
process.stdin.once('end', () => process.exit(1)).once('error', () => process.exit(1)).resume()
process.stdout.once('error', () => process.exit(1))
setTimeout(() => process.exit(1), 4500).unref()

async function read(path) {
  if (!live() || !isAbsolute(path)) throw Error()
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw Error()
    const file = await open(path, 'r')
    try {
      const data = Buffer.alloc(info.size + 1)
      const { bytesRead } = await file.read(data, 0, data.length, 0)
      if (bytesRead !== info.size) throw Error()
      return data.subarray(0, bytesRead)
    } finally { await file.close() }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function write(path, bytes) {
  if (!live()) throw Error()
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, bytes, { flag: 'wx' })
  try {
    if (!live()) throw Error()
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

try {
  if (!isAbsolute(env.LOCALAPPDATA)) throw Error()
  const result = await resolveWindowsBranding({
    env, execPath: process.execPath, resourcesPath: env.WEIR_RESOURCES, read, write,
    mkdir: dir => { if (!live()) throw Error(); return mkdir(dir, { recursive: true }) },
  })
  process.stdout.write(JSON.stringify({ ico: !!result.icoPath, png: !!result.pngPath }), () => process.exit(0))
} catch { process.exit(1) }
