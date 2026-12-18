// Windows does not reliably resolve a PATH stub ahead of system PowerShell.
// Keep the actual policy, episode observer and command builder, never execute it.
import { appendFileSync } from 'node:fs'
import { wire } from '../../../weir-harness/src/notify/index.js'
import { createNotifier } from '../../../weir-harness/src/notify/notifier.js'

export const name = 'timeline-windows-delivery'
export function captureDelivery(record) {
  return createNotifier({ platform: 'win32', env: {}, resolveBranding: () => ({}),
    execFile(file, args, { env }, callback) {
      record({ file, title: env.DSH_NOTIFY_TITLE, time: Date.now() })
      callback(null)
    } })
}
export function apply(ctx, config) {
  const notifier = captureDelivery(entry => appendFileSync(process.env.NOTIFY_LOG, JSON.stringify(entry) + '\n'))
  return wire(ctx, config, { notifier })
}
