import { validateDefinition } from './schema.js'

function uncomment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"' && ch === '\\') i++
    else if (quote === "'" && ch === "'" && line[i + 1] === "'") i++
    else if (quote) { if (ch === quote) quote = '' }
    else if ((ch === '"' || ch === "'") && (i === 0 || /[\s:[,{]/.test(line[i - 1]))) quote = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd()
  }
  if (quote) throw new Error('Unclosed quoted string.')
  return line.trimEnd()
}

function splitFlow(value) {
  const parts = []
  let start = 0, quote = '', depth = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (quote === '"' && ch === '\\') i++
    else if (quote === "'" && ch === "'" && value[i + 1] === "'") i++
    else if (quote) { if (ch === quote) quote = '' }
    else if ((ch === '"' || ch === "'") && (i === start || /[\s:[,{]/.test(value[i - 1]))) quote = ch
    else if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    else if (!depth && ch === ',') { parts.push(value.slice(start, i).trim()); start = i + 1 }
    if (depth < 0) throw new Error('Unbalanced inline value.')
  }
  if (quote || depth) throw new Error('Unbalanced inline value.')
  if (value.slice(start).trim() || parts.length) parts.push(value.slice(start).trim())
  return parts
}

const pair = /^([a-zA-Z][a-zA-Z0-9_-]*):(?:\s+|$)(.*)$/
function put(target, key, value) {
  if (Object.hasOwn(target, key)) throw new Error(`Duplicate key "${key}".`)
  target[key] = value
}

function scalar(value, depth = 0) {
  if (depth > 8) throw new Error('Frontmatter is nested too deeply.')
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'") && /^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'")
  if (value.startsWith('[') && value.endsWith(']')) return splitFlow(value.slice(1, -1)).map(v => scalar(v, depth + 1))
  if (value.startsWith('{') && value.endsWith('}')) {
    const mapping = Object.create(null)
    for (const item of splitFlow(value.slice(1, -1))) {
      const match = pair.exec(item)
      if (!match) throw new Error('Expected an inline key: value pair.')
      put(mapping, match[1], scalar(match[2], depth + 1))
    }
    return mapping
  }
  if (value === 'true' || value === 'false') return value === 'true'
  if (/^(?:null|~)$/i.test(value)) return null
  if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value)
  if (!value || /^[!&*|>@`'"%[\]{}?,]/.test(value) || /:(?:\s|$)|[\[\]{},]/.test(value)) throw new Error(`Unsupported YAML value ${JSON.stringify(value)}.`)
  return value
}

function parseYaml(lines) {
  const diagnostic = (number, cause) => new Error(`Line ${number}: ${cause.message}`)
  const tokens = lines.flatMap((raw, i) => {
    const number = i + 2
    try {
      const indent = /^ */.exec(raw)?.[0].length ?? 0
      if (raw[indent] === '\t') throw new Error('Use spaces for indentation.')
      const value = uncomment(raw.slice(indent))
      return value ? [{ indent, value, number }] : []
    } catch (cause) { throw diagnostic(number, cause) }
  })
  let i = 0
  function block(indent, depth) {
    const sequence = /^-(?:\s|$)/.test(tokens[i]?.value ?? '')
    const result = sequence ? [] : Object.create(null)
    while (i < tokens.length && tokens[i].indent >= indent) {
      const row = tokens[i++]
      try {
        if (row.indent !== indent || depth > 8) throw new Error('Unexpected indentation.')
        if (sequence) {
          if (!/^-(?:\s|$)/.test(row.value)) throw new Error('Expected a list item.')
          const item = row.value.slice(1).trimStart()
          if (pair.test(item)) {
            tokens.splice(--i, 1, { ...row, indent: indent + row.value.length - item.length, value: item })
            result.push(block(tokens[i].indent, depth + 1))
          } else result.push(child(item, indent, depth))
        } else {
          const match = pair.exec(row.value)
          if (!match) throw new Error('Expected a key: value pair.')
          put(result, match[1], child(match[2], indent, depth))
        }
      } catch (cause) {
        if (/^Line \d+:/.test(cause.message)) throw cause
        throw diagnostic(row.number, cause)
      }
    }
    return result
  }
  function child(value, indent, depth) {
    if (value) return scalar(value)
    if (tokens[i]?.indent > indent) return block(tokens[i].indent, depth + 1)
    throw new Error('Expected a value or an indented block.')
  }
  return block(0, 0)
}

export function parseModeMarkdown(markdown, expectedId = undefined) {
  const lines = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const end = lines.indexOf('---', 1)
  if (lines[0] !== '---' || end < 0) throw new Error('Expected YAML frontmatter between --- delimiters.')
  const metadata = parseYaml(lines.slice(1, end))
  if (Array.isArray(metadata) || Object.hasOwn(metadata, 'instructions')) throw new Error('Expected a mode mapping; instructions belong in the Markdown body.')
  const body = lines.slice(end + 1).join('\n').replace(/^\n/, '').replace(/\n$/, '')
  return validateDefinition({ ...metadata, instructions: body }, expectedId)
}

function yamlScalar(value) {
  if (typeof value !== 'string') return String(value)
  return /^[a-zA-Z_][a-zA-Z0-9_./-]*$/.test(value) && !/^(?:true|false|null)$/i.test(value) ? value : JSON.stringify(value)
}
function yamlLines(mapping, indent = '') {
  return Object.entries(mapping).flatMap(([key, value]) => {
    const prefix = `${indent}${key}:`
    if (Array.isArray(value)) {
      if (value.every(item => typeof item === 'string')) return [`${prefix} [${value.map(yamlScalar).join(', ')}]`]
      return [prefix, ...value.flatMap(item => {
        const [first, ...rest] = yamlLines(item, `${indent}    `)
        return [`${indent}  - ${first.trimStart()}`, ...rest]
      })]
    }
    if (typeof value === 'object') return Object.keys(value).length ? [prefix, ...yamlLines(value, `${indent}  `)] : [`${prefix} {}`]
    return [`${prefix} ${yamlScalar(value)}`]
  })
}

export function serializeModeMarkdown(input) {
  const { instructions, ...metadata } = validateDefinition(input)
  return `---\n${yamlLines(metadata).join('\n')}\n---\n\n${instructions}\n`
}
