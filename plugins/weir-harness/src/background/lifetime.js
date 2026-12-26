// Runs inside the helper, never the Host. EOF on the dedicated lifetime
// pipe must remain observable even inside a synchronous regex or syscall.
import { Socket } from 'node:net'
import { parentPort } from 'node:worker_threads'

const terminate = () => process.kill(process.pid, 'SIGKILL')
const pipe = new Socket({ fd: 3, readable: true, writable: false })
pipe.on('error', terminate).on('end', terminate).on('close', terminate).resume()
parentPort.postMessage('ready')
