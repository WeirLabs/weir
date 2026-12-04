import { anchorFor } from './anchors.js'

/** Rewrite only matched stock grep rows, with no filesystem access. */
export function anchorGrepContent(value, content) {
  if (!Array.isArray(value?.matches) || value.matches.length === 0 || !Array.isArray(content)) return content
  /** @type {Map<string, { lineNumber: number, line: string }[]>} */
  const byFile = new Map()
  for (const match of value.matches) {
    if (typeof match?.path !== 'string' || !match.path || !Number.isSafeInteger(match.lineNumber) || match.lineNumber < 1 || typeof match.line !== 'string') return content
    const group = byFile.get(match.path)
    if (group) group.push(match)
    else byFile.set(match.path, [match])
  }

  let changed = false
  const blocks = content.map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return block
    /** @type {{ lineNumber: number, line: string }[] | undefined} */
    let group
    let cursor = 0
    const text = block.text.split('\n').map((row) => {
      if (!row) group = undefined // blank lines separate groups and spill footers
      if (!group) {
        group = byFile.get(row)
        cursor = 0
        return row
      }
      const match = group[cursor]
      if (!match) return row
      const prefix = `Line ${match.lineNumber}: `
      if (!row.startsWith(prefix)) return row
      cursor++
      const preview = row.slice(prefix.length)
      const cleanLine = match.line.replace(/\r$/, '')
      const cleanPreview = preview.replace(/\r$/, '')
      if (cleanPreview === cleanLine) return `${anchorFor(match.lineNumber, cleanLine)}| ${preview}`
      // DSH currently uses " (line truncated)"; also accept ellipses after
      // a real prefix. A foreign preview must not be associated with a hash.
      if (cleanLine.startsWith(cleanPreview.replace(/(?: \(line truncated\)|\.{3}|…)$/, ''))) return `${match.lineNumber}| ${preview}`
      return row
    }).join('\n')
    if (text === block.text) return block
    changed = true
    return { ...block, text }
  })
  return changed ? blocks : content
}
