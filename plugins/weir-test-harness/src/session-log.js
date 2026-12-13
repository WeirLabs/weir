import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Decode each append exactly once, even when Node expands concatenated frames. */
export function decodeSessionLog(buf) {
  const offsets = []
  for (let i = buf.indexOf(MAGIC); i !== -1; i = buf.indexOf(MAGIC, i + MAGIC.length)) offsets.push(i)
  const parts = []
  for (const [index, start] of offsets.entries()) {
    const end = offsets[index + 1] ?? buf.length
    try { parts.push(zstdDecompressSync(buf.subarray(start, end))) } catch { /* trailing partial frame */ }
  }
  return { frames: offsets.length, decoded: parts.length, text: Buffer.concat(parts).toString('utf8') }
}
