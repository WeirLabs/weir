import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import fs from 'node:fs'
const { op, route } = JSON.parse(process.argv[3])
const file = root => join(root, '.weir', 'audit.jsonl')
const root = process.cwd(), healthy = join(root, 'other')
for (const dir of [root, healthy]) {
  fs.mkdirSync(join(dir, '.weir'), { recursive: true })
  fs.writeFileSync(file(dir), '{"session":"p","type":"weir/supervision/spawn","data":{"kind":"spawn","group":"g","childId":"c"}}\n{"session":"p","type":"weir/supervision/seal","data":{"kind":"seal","group":"g","memberIds":["c"]}}\n')
}
if (route === 'fifo') {
  // Fresh target; no reader will ever open this pipe.
  fs.mkdirSync(join(root, 'pipe', '.weir'), { recursive: true })
  cp.execFileSync('/usr/bin/mkfifo', [file(root + '/pipe')])
}
fs.writeFileSync('fault', op)
const spawn = cp.spawn
cp.spawn = (exe, argv, options) => spawn(exe, ['--import', new URL('./audit-delay.js', import.meta.url).href, ...argv], options)
syncBuiltinESMExports()
await import('./audit-delay.js')
const { readAuditTail } = await import('../../src/shared/terminal-evidence.js')
const emitted = []
const audit = (await import('../../src/shared/audit.js')).createAudit({ emit: type => emitted.push(type) })
export async function second() {
  if (route === 'write' || route === 'fifo') {
    const receipts = await Promise.all([1, 2].map(n => audit(null, 'test', { n }, { root: healthy })))
    return receipts.every(r => r?.ok) && (await readAuditTail(file(healthy))).records.slice(2).map(row => row.data.n)
  }
  return (await readAuditTail(file(healthy))).records.length }
export default async function probe() {
  const start = performance.now()
  const timer = new Promise(resolve => setTimeout(() => resolve(performance.now() - start), 30))
  if (route === 'disconnect') {
    void readAuditTail(file(root))
    while (!fs.existsSync('hit')) await new Promise(resolve => setTimeout(resolve, 5))
    const hit = Number(fs.readFileSync('hit'))
    process.send({ result: { hit }, done: true }, () => process.exit(0))
    return new Promise(() => {})
  }
  if (route === 'write' || route === 'fifo') {
    const done = audit(null, 'test', {}, { root: route === 'fifo' ? join(root, 'pipe') : root })
    const immediate = emitted.length
    const result = await done
    return { elapsed: await timer, immediate, ok: result?.ok, hit: route === 'write' ? Number(fs.readFileSync('hit')) : null }
  }
  if (route === 'binding') {
    const { createBindingLiveness } = await import('../../src/worktree/index.js')
    const probe = createBindingLiveness({ get: name => name === 'agents' ? new Map() : {
      readSession: async () => ({ events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'STATUS: completed' }] } } }] }),
    } })
    fs.appendFileSync(file(root), '{"session":"p","type":"weir/supervision/terminate","data":{"kind":"terminate","childId":"c"}}\n')
    const result = await probe('c', 'p', { root })
    return { elapsed: await timer, hit: Number(fs.readFileSync('hit')), length: Number(Boolean(result.terminalEvidence)), retry: (await probe('c', 'p', { root })).terminalEvidence?.source }
  }
  if (route) {
    const { mountSupervision } = await import('../../src/delegate/supervision-mount.js')
    const { createStatusTool } = await import('../../src/delegate/status-tool.js')
    const handlers = new Map()
    const agent = { id: 'p', session: { id: 'p', header: { cwd: root } } }
    const catalog = async () => [{ kind: 'child', id: 'c', parentId: 'p', activity: 'running' }]
    const ctx = { on: (event, fn) => handlers.set(event, fn), subagents: { listDescendants: catalog },
      get: name => name === 'agents' ? { list: () => route === 'mounted' ? [agent] : [], get: id => id === 'p' ? agent : undefined } : null }
    const mount = mountSupervision({ ctx, supervisionNow: () => ({}), audit() {} })
    if (['create', 'resume'].includes(route) && handlers.get('agent/created')({ agent, source: route }) !== undefined) throw Error()
    const tool = createStatusTool({ coordinatorFor: mount.coordinatorFor, listDirectChildren: catalog })
    const value = await tool.execute({}, { agent })
    const text = tool.output.render({}, value)[0].text
    const retry = (await mount.coordinatorFor(agent)).memberOf('c')?.status
    mount.dispose()
    return { elapsed: await timer, hit: Number(fs.readFileSync('hit')), unknown: !text.includes('No supervised children') && text.includes('partial') && value.untracked[0]?.id === 'c', retry }
  }
  const result = await readAuditTail(file(root))
  const elapsed = await timer
  const hit = Number(fs.readFileSync('hit', 'utf8'))
  return { hit, elapsed, length: result.records.length, retry: (await readAuditTail(file(root))).records.length }
}
