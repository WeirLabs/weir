// Loaded only by the probe process.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { constants, createZstdDecompress } from 'node:zlib'
import { CHUNK, INPUT_LIMIT, LOG, HEADER_LIMIT, issues, boardResult } from '../background/board-contract.js'
import { trusted, readTrusted, owned, names, identity } from './sidecar-files.js'

async function firstLine(fd, compressed) {
  const buffer = Buffer.alloc(HEADER_LIMIT)
  let bytesRead = 0, outputBytes = 0, line
  const consume = chunk => {
    const end = chunk.indexOf(10)
    chunk.copy(buffer, outputBytes)
    if (end >= 0 && outputBytes + end < HEADER_LIMIT) line = buffer.subarray(0, outputBytes + end)
    outputBytes += chunk.length
    // Do not let even a single small input chunk expand past the first
    // complete line (or the output limit). Backpressure alone isn't a cap.
    if (line || outputBytes >= HEADER_LIMIT) decoder?.destroy()
  }
  const decoder = compressed ? createZstdDecompress({
    chunkSize: CHUNK, params: { [constants.ZSTD_d_windowLogMax]: 23 },
  }) : null
  let failed = false
  decoder?.on('data', consume).on('error', () => { failed = true })
  try {
    const input = Buffer.alloc(CHUNK)
    while (bytesRead < INPUT_LIMIT && outputBytes < HEADER_LIMIT && !failed) {
      const { bytesRead: count } = await fd.read(input, 0, CHUNK, null)
      if (!count) break
      bytesRead += count
      const chunk = input.subarray(0, count)
      if (decoder) {
        await new Promise(resolve => {
          const done = () => { decoder.off('close', done); resolve() }
          decoder.once('close', done)
          decoder.write(chunk, done)
        })
      } else consume(chunk)
      if (line && !failed) return { line, bytesRead, outputBytes }
      if (decoder?.destroyed) break
    }
    throw new Error('incomplete header')
  } finally { decoder?.destroy() }
}

async function canonical(dir) {
  const logs = (await names(dir)).filter(name => LOG.test(name))
  const version = name => Number(LOG.exec(name)[1])
  if (logs.some(name => !Number.isSafeInteger(version(name)))) throw new Error('unsupported canonical generation number')
  logs.sort((a, b) => version(b) - version(a))
  if (logs[1] && version(logs[1]) === version(logs[0])) throw new Error('ambiguous canonical log')
  return logs[0]
}

export async function inspectHeader(root, sessionId) {
  try {
    owned(await trusted(root, 'directory'))
    let match
    for (const workspace of await names(root, 4096)) {
      const base = join(root, workspace), dir = join(base, sessionId)
      if ((await lstat(base)).isFile()) continue // e.g. Finder metadata, never a candidate
      const stat = await trusted(dir, 'directory', true)
      if (!stat) continue
      owned(stat)
      owned(await trusted(base, 'directory'))
      const logName = await canonical(dir)
      if (!logName) continue
      if (match) throw new Error('ambiguous Session directories')
      match = { workspace, dir, stat, logName }
    }
    if (!match) throw new Error('durable Session log unavailable; sidecars preserved')
    const { workspace, dir, stat, logName } = match
    return await readTrusted(join(dir, logName), async (fd, file) => {
      const { line, bytesRead, outputBytes } = await firstLine(fd, logName.endsWith('.zstd'))
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
      const header = { type: raw.type, id: raw.id, cwd: raw.cwd, version: raw.version,
        parentSession: raw.parentSession ?? null, delegationDepth: raw.delegationDepth === undefined ? 0 : raw.delegationDepth,
        isSeeded: raw.isSeeded === undefined ? false : raw.isSeeded }
      const value = { sessionId, workspace, logName, identity: `${identity(stat)}:${identity(file)}`, header, bytesRead, outputBytes }
      if (!boardResult('boardInspect', value, { sessionId })) throw new Error('Session header identity/cwd mismatch')
      if (identity(owned(await trusted(dir, 'directory'))) !== identity(stat) || await canonical(dir) !== logName) throw new Error('changed')
      return value
    })
  } catch (error) {
    const issue = issues.includes(error.message) ? error.message : error.message.startsWith('blackboard: untrusted') ? 'untrusted Session path' : 'unreadable Session header'
    return { sessionId, issue }
  }
}
