import { getBuiltinModule } from 'node:process'
import { posix } from 'node:path'
import { compileFunction } from 'node:vm'

// Dev-only. Node 24 ships Acorn; compile only Node's parser, never project code.
const parser = process.binding('natives')['internal/deps/acorn/acorn/dist/acorn']
if (!parser) throw Error('Missing bundled Acorn; run with the supported Node 24 runtime')
const acorn = {}
compileFunction(parser, ['exports', 'module'])(acorn, { exports: acorn })

function visit(node, fn, owner = '<module>', parent) {
  if (!node?.type) return
  if (/Function/.test(node.type)) owner = node.id?.name ?? parent.id?.name ?? parent.key?.name ?? owner
  fn(node, owner)
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(item => visit(item, fn, owner, node))
    else if (child?.type) visit(child, fn, owner, node)
  }
}

const blocking = /^(?:(?:fs|zlib|child_process|sqlite)\.\w+Sync|sqlite\.(?:prepare|exec)|Atomics\.wait)$/

function operationOf(expression, names) {
  const resolved = resolve(expression, names)
  if (blocking.test(resolved)) return resolved
  const key = expression.name ?? expression.property?.name ?? expression.property?.value
  const receiver = expression.object
  if (['prepare', 'exec'].includes(key) && /^(db|database)$/i.test(receiver?.name ?? receiver?.property?.name)) return `sqlite.${key}`
  if (key?.endsWith?.('Sync')) {
    for (const mod of ['fs', 'child_process', 'zlib']) {
      if (typeof getBuiltinModule(mod)[key] === 'function') return `${mod}.${key}`
    }
  }
}

function resolve(node, names) {
  if (!node) return
  if (node.type === 'Identifier') return names.get(node.name)
  if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') return resolve(node.argument ?? node.expression, names)
  if (node.type === 'ImportExpression') return node.source.value?.replace(/^node:/, '')
  if (node.type === 'CallExpression' && (node.callee.name === 'require' || node.callee.property?.name === 'getBuiltinModule')) {
    return node.arguments[0]?.value?.replace(/^node:/, '')
  }
  if (node.type === 'MemberExpression') {
    const base = resolve(node.object, names)
    const key = node.computed ? node.property.value : node.property.name
    if (node.object.name === 'globalThis' && key === 'Atomics') return key
    if (base && key) return `${base}.${key}`
  }
}

function dependency(node) {
  if (node.type === 'CallExpression' && node.callee.name === 'require') return node.arguments[0] ?? {}
  return node.source
}

export function scanHost(entries, read, baseline = []) {
  const hits = []
  const pending = [...baseline]
  const files = new Set(entries)
  for (const file of files) {
    const source = read(file)
    const tokens = []
    const tree = acorn.parse(source, { onToken: tokens, sourceType: 'module', ecmaVersion: 'latest', locations: true })
    const names = new Map([['Atomics', 'Atomics']])
    visit(tree, node => {
      const target = dependency(node)?.value
      if (target?.startsWith('.')) files.add(posix.join(posix.dirname(file), target))
      if (node.type === 'ImportDeclaration') {
        const mod = node.source.value.replace(/^node:/, '')
        for (const spec of node.specifiers) names.set(spec.local.name, spec.imported ? `${mod}.${spec.imported.name}` : mod)
      }
      if (node.type === 'AssignmentPattern' && node.left.name) {
        const base = resolve(node.right, names)
        if (base) names.set(node.left.name, base)
      }
      if (node.type === 'VariableDeclarator') {
        const base = resolve(node.init, names)
        if (!base) return
        if (node.id.name) names.set(node.id.name, base)
        for (const prop of node.id.properties ?? []) {
          if (prop.value?.name) names.set(prop.value.name, `${base}.${prop.key.name}`)
        }
      }
    })
    visit(tree, (node, owner) => {
      function report(operation) {
        const parts = tokens.filter(t => t.start >= node.start && t.end <= node.end)
        const code = parts.map(t => source.slice(t.start, t.end)).join(' ')
        const key = `${file} ${owner} ${operation} ${code}`
        const index = pending.indexOf(key)
        if (index >= 0) pending.splice(index, 1)
        else hits.push({ file, line: node.loc.start.line, operation, key })
      }
      const edge = dependency(node)
      if (edge && typeof edge.value !== 'string') report('dynamic-import')
      // Flag forwarding the primitive itself even if the consumer renames it.
      if (node.type === 'ExportNamedDeclaration') {
        for (const spec of node.specifiers) {
          const operation = edge ? `${edge.value.replace(/^node:/, '')}.${spec.local.name}` : resolve(spec.local, names)
          if (blocking.test(operation)) report(operation)
        }
      }
      if (['WhileStatement', 'DoWhileStatement', 'ForStatement'].includes(node.type)) {
        const { test, body } = node
        let clock = false, yields = false, retries = false
        visit(test, part => { if (part.callee?.property?.name === 'now') clock = true })
        visit(body, part => {
          if (part.type === 'AwaitExpression') yields = true
          if (part.type === 'CatchClause') retries = true
        })
        if (!test || test.value || test.operator === '!' || (!node.update && retries && test.type !== 'BinaryExpression')) {
          report('open-loop')
        } else if (!node.update && ((clock && !yields) || body.type === 'EmptyStatement' || body.body?.length === 0)) {
          report('busy-wait')
        }
      }
      if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return
      for (const expression of [node.callee, ...node.arguments]) {
        const operation = operationOf(expression, names)
        if (operation) report(operation)
      }
    })
  }
  return hits.concat(pending.map(key => ({ operation: 'stale', key })))
}

if (import.meta.main) {
  const { readFileSync } = await import('node:fs')
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const entries = Object.values(JSON.parse(read('package.json')).exports)
    .filter(path => path.startsWith('./src/')).map(path => path.slice(2))
  if (!entries.length) throw Error('No host exports found')
  const baseline = process.argv.includes('--strict') ? [] : JSON.parse(read('test/fixtures/host-blocking.json'))
  const issues = scanHost(entries, read, baseline)
  for (const issue of issues) console.error(`${issue.file ? `${issue.file}:${issue.line}` : 'stale'} ${JSON.stringify(issue.key)}`)
  console.log(`host guard: ${baseline.length} reviewed, ${issues.length} issues`)
  if (issues.length) process.exitCode = 1
}
