import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { parseModeMarkdown, serializeModeMarkdown } from './frontmatter.js'
import { assertModeId, modeBadge, validateDefinition } from './schema.js'

const builtinRoot = fileURLToPath(new URL('../../modes/', import.meta.url))
const scopes = ['builtin', 'profile', 'project']
const missing = cause => cause?.code === 'ENOENT'
const message = cause => cause instanceof Error ? cause.message : String(cause)
function stat(path) {
  try { return lstatSync(path) } catch (cause) { if (!missing(cause)) throw cause }
}
function directory(path, create) {
  if (create && !stat(path)) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (cause) { if (cause?.code !== 'EEXIST') throw cause }
  }
  const info = stat(path)
  if (!info) return null
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Not a plain mode directory: ${path}`)
  return path
}
function ordinaryFile(path) {
  const info = stat(path)
  if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error(`Not a plain mode file: ${path}`)
  return info
}
function readMode(path, id) {
  assertModeId(id)
  ordinaryFile(path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try { return parseModeMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)), id) }
  finally { closeSync(fd) }
}

/** @param {{builtin?:string,profileRoot?:string|null,cwd?:string|null}} options */
export function createModeStore({ builtin = builtinRoot, profileRoot = null, cwd = null } = {}) {
  function root(scope, create = false) {
    if (scope === 'builtin') return directory(resolve(builtin), false)
    const base = scope === 'profile' ? profileRoot : cwd
    if (!base || !isAbsolute(base)) return null
    // The trusted workspace/Profile anchor may itself use a platform alias.
    // The mode directory and each suffix below that anchor must not be links.
    const original = scope === 'profile' ? resolve(base) : join(base, '.weir')
    if (scope === 'profile' && create && !stat(original)) mkdirSync(original, { recursive: true, mode: 0o700 })
    const parent = scope === 'profile' ? directory(original, false) : directory(join(realpathSync(base), '.weir'), create)
    return parent && directory(join(realpathSync(parent), 'modes'), create)
  }
  function entry(scope, path, definition, overrides = []) {
    return { ...modeBadge({ ...definition, kind: 'file', scope }), path, overrides, definition }
  }
  function catalog() {
    const roots = { builtin: resolve(builtin), profile: profileRoot ? join(profileRoot, 'modes') : null, project: cwd ? join(cwd, '.weir', 'modes') : null }
    const diagnostics = [], definitions = [], effective = new Map()
    for (const scope of scopes) {
      let parent, files
      try {
        parent = root(scope)
        if (!parent) continue
        files = readdirSync(parent).filter(name => name.endsWith('.md')).sort()
      } catch (cause) {
        diagnostics.push({ scope, path: roots[scope], message: message(cause) })
        continue
      }
      for (const filename of files) {
        const id = filename.slice(0, -3), path = join(parent, filename)
        try {
          const previous = effective.get(id)
          const row = entry(scope, path, readMode(path, id), previous ? [previous.scope, ...previous.overrides] : [])
          definitions.push(row)
          effective.set(id, row)
        } catch (cause) { diagnostics.push({ scope, path, message: message(cause) }) }
      }
    }
    return { modes: [...effective.values()], definitions, diagnostics, roots }
  }
  function writable(scope, create) {
    if (scope !== 'profile' && scope !== 'project') throw new Error('Choose the Profile or Project mode scope.')
    const path = root(scope, create)
    if (!path) throw new Error(`The ${scope} mode directory is unavailable.`)
    return path
  }
  function write(scope, input, createOnly = false) {
    const definition = validateDefinition(input)
    const text = serializeModeMarkdown(definition)
    const parent = writable(scope, true)
    const path = join(parent, `${definition.id}.md`)
    const before = ordinaryFile(path)
    if (createOnly && before) throw new Error(`Mode "${definition.id}" already exists in ${scope}.`)
    const temp = join(parent, `.${randomUUID()}.tmp`)
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
    try {
      if (root(scope) !== parent) throw new Error('The mode directory changed before saving.')
      renameSync(temp, path)
    } catch (cause) {
      if (root(scope) === parent) unlinkSync(temp)
      throw cause
    }
    return catalog().definitions.find(row => row.scope === scope && row.id === definition.id) ?? entry(scope, path, definition)
  }
  return {
    catalog,
    save: ({ scope, definition }) => write(scope, definition),
    delete({ scope, id }) {
      assertModeId(id)
      const parent = writable(scope, false)
      const path = join(parent, `${id}.md`)
      if (!ordinaryFile(path)) throw new Error(`Mode "${id}" does not exist in ${scope}.`)
      const tombstone = join(parent, `.${randomUUID()}.deleted`)
      renameSync(path, tombstone)
      unlinkSync(tombstone)
      return id
    },
    duplicate({ sourceScope, id, scope, newId, name }) {
      assertModeId(id)
      if (newId !== undefined) assertModeId(newId)
      if (!scopes.includes(sourceScope)) throw new Error('Choose a valid source scope.')
      const { definitions } = catalog()
      const source = definitions.find(row => row.id === id && row.scope === sourceScope)
      if (!source) throw new Error(`Mode "${id}" does not exist in ${sourceScope}.`)
      if (newId === undefined) {
        const taken = new Set(definitions.map(row => row.id))
        newId = `${id}-copy`
        for (let i = 2; taken.has(newId); i++) newId = `${id}-copy-${i}`
      }
      return write(scope, { ...source.definition, id: newId, name: name ?? `${source.name} Copy` }, true)
    },
  }
}
