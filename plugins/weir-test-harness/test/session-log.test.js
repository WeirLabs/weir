import assert from 'node:assert/strict'
import { it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { decodeSessionLog } from '../src/session-log.js'

it('decodes each session frame once without dropping repeated events', () => {
  const rows = ['{"seq":1}\n', '{"seq":2}\n', '{"seq":2}\n']
  const frames = rows.map(row => zstdCompressSync(row))
  assert.deepEqual(decodeSessionLog(Buffer.concat(frames)), { frames: 3, decoded: 3, text: rows.join('') })
})
