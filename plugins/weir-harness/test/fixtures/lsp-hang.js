import { PassThrough } from 'node:stream'
import { createLspManager } from '../../src/lsp/manager.js'
import { createLspClient } from '../../src/lsp/client.js'

export default async function hung() {
  const manager = createLspManager({
    subprocess: { resolveExecutable: () => new Promise(() => {}) }, fs: {},
    registry: { typescript: { command: 'ts' } }, options: { requestTimeoutMs: 150 },
  })
  return manager.capabilitiesOf('typescript', '/ws', 'test').catch(error => error.message)
}

export function second() {
  const stdout = new PassThrough()
  const result = createLspClient({ stdout, stdin: new PassThrough() }).request('ping')
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'healthy' })
  stdout.write(`Content-Length: ${body.length}\r\n\r\n${body}`)
  return result
}
