/**
 * Read one JSON object without treating surrounding Markdown as data. Scan
 * brackets outside strings so braces in prose fields (or trailing prose) don't
 * hide a truncated payload or consume part of another object.
 * @param {unknown} text
 * @returns {{status:'parsed', value: Record<string, unknown>} | {status:'empty'|'invalid'|'truncated'}}
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string' || !text.trim()) return { status: 'empty' }
  const source = text.trim().replace(/^```(?:json)?\s*/i, '')
  if (source.startsWith('[')) return { status: 'invalid' }
  let start = -1, inString = false, escaped = false, truncated = false
  /** @type {string[]} */
  const stack = []
  /** @type {Record<string, unknown> | undefined} */
  let value
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (start < 0) {
      if (char === '{') { start = i; stack.push('}') }
    } else if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') stack.push('}')
    else if (char === '[') stack.push(']')
    else if (char === '}' || char === ']') {
      if (stack.pop() === char && stack.length) continue
      if (!stack.length && char === '}') {
        let parsed
        try { parsed = JSON.parse(source.slice(start, i + 1)) } catch { /* Not a JSON object. */ }
        if (parsed) {
          if (value) return { status: 'invalid' }
          value = parsed
        }
      }
      start = -1
      stack.length = 0
    }
  }
  if (start >= 0) {
    const prefix = source.slice(start).replace(/\s*```$/, '').trimEnd()
    try { JSON.parse(prefix) } catch (error) {
      // V8 also reports missing closing brackets as a syntax error at EOF.
      if (error instanceof SyntaxError) {
        const position = / in JSON at position (\d+)/.exec(error.message)?.[1]
        truncated = /end of (?:JSON )?(?:input|data)|unterminated/i.test(error.message) || Number(position) === prefix.length
      }
    }
  }
  if (value) return { status: 'parsed', value }
  return { status: truncated ? 'truncated' : 'invalid' }
}
