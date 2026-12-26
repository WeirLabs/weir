import { execFile } from 'node:child_process'
import { mkdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openCapabilityStore } from '../../src/capabilities/store/store.js'
import { createSelectionNotifier } from '../../src/capabilities/selection-notify.js'
import { createStubLiveness } from '../helpers/stub-liveness.js'

export default async function run() {
  const root = process.cwd()
  const dir = join(root, 'sessions', 'test')
  const path = join(dir, 'notice.json')
  await mkdir(dir, { recursive: true })
  await promisify(execFile)('/usr/bin/mkfifo', [path])
  const store = openCapabilityStore({ root, platform: 'darwin', liveness: createStubLiveness() })
  const n = createSelectionNotifier({ store })
  const messages = []
  const outcome = await n.deliver('test', messages)
  return { outcome, messages, fifo: (await lstat(path)).isFIFO() }
}
