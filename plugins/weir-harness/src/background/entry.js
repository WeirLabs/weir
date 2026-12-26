import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { operation } from './contract.js'
import { exact } from './validation.js'
import { compute } from './cpu.js'
import { probe } from './probe.js'
import { board } from './board.js'
import { encode, frames } from './frame.js'

const stop = () => process.exit(1)
const lifetime = new Worker(new URL('./lifetime.js', import.meta.url))
lifetime.on('error', stop).on('exit', stop)
await once(lifetime, 'message')
process.stdin.on('end', () => process.exit(0)).on('error', stop)
process.stdout.on('error', stop)
let busy = false, prepared
frames(process.stdin, message => {
  if (prepared && exact(message, ['id', 'commit']) && message.id === prepared.id && message.commit === true) {
    prepared.resolve()
    prepared = undefined
    return
  }
  if (busy) return stop()
  busy = true
  void execute(message).finally(() => { busy = false }).catch(stop)
}, stop)

async function execute(message) {
  const { op, input, id } = message
  try {
    const { lane, board: isBoard } = operation(op, input)
    if (lane !== process.argv[2] || !Number.isSafeInteger(id)) return stop()
    const authorize = () => new Promise(resolve => {
      prepared = { id, resolve }
      process.stdout.write(encode({ id, ready: true }))
    })
    let value
    if (lane === 'probe') value = isBoard ? await board(message) : await probe(op, input)
    else if (lane === 'cpu') value = compute(op, input)
    else value = await (await import('./store.js')).store(message, authorize)
    process.stdout.write(encode({ id, ok: true, value }))
  } catch (error) {
    const code = error.message === 'CONFLICT' ? 'CONFLICT' : 'UNAVAILABLE'
    process.stdout.write(encode({ id, ok: false, code }))
  }
}
