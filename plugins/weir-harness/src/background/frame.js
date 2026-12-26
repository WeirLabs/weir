// One outstanding request per duplex pair. Reject pipelining, invalid UTF-8,
// trailing bytes and unterminated floods before JSON parsing.
export const MAX_FRAME = 2 * 1024 * 1024
export function encode(message) {
  const bytes = Buffer.from(JSON.stringify(message) + '\n')
  if (bytes.length > MAX_FRAME) throw new Error('OVERSIZE')
  return bytes
}

export function frames(stream, receive, fail) {
  let bytes = Buffer.alloc(0)
  let used = 0
  stream.on('data', chunk => {
    try {
      const end = used + chunk.length
      if (end > MAX_FRAME) return fail()
      if (bytes.length < end) {
        const larger = Buffer.allocUnsafe(Math.min(MAX_FRAME, Math.max(end, bytes.length * 2, 4096)))
        bytes.copy(larger, 0, 0, used)
        bytes = larger
      }
      chunk.copy(bytes, used)
      used = end
      const newline = chunk.indexOf(10)
      if (newline < 0) return used === MAX_FRAME ? fail() : undefined
      if (newline !== chunk.length - 1) return fail()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used - 1))
      used = 0
      receive(JSON.parse(text))
    } catch { fail() }
  })
}
