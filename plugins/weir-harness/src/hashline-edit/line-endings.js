/** @param {string} text @returns {'\r\n' | '\n'} */
export function detectLineEnding(text) {
  let crlf = 0
  let lf = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (text[i - 1] === '\r') crlf++
    else lf++
  }
  return crlf > lf ? '\r\n' : '\n'
}

/** @param {string} text */
export function normalizeToLF(text) {
  return text.replace(/\r\n/g, '\n')
}

/** @param {string} text LF-normalized text @param {'\r\n' | '\n'} eol */
export function restoreLineEnding(text, eol) {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text
}

/** @param {string} normalizedText LF-normalized text */
export function splitLogicalLines(normalizedText) {
  if (normalizedText === '') return { lines: [], trailingNewline: false }
  const trailingNewline = normalizedText.endsWith('\n')
  const lines = normalizedText.split('\n')
  if (trailingNewline) lines.pop()
  return { lines, trailingNewline }
}

/** @param {string[]} lines @param {boolean} trailingNewline */
export function joinLogicalLines(lines, trailingNewline) {
  return lines.length === 0 ? '' : lines.join('\n') + (trailingNewline ? '\n' : '')
}
