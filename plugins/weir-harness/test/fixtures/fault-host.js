export default async function run(input) {
  if (input === 'unhandled') setImmediate(() => Promise.reject(new Error('late')))
  if (input === 'throw') throw new Error('failed')
  if (input === 'early-exit') process.exit(0)
  if (input === 'block') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  if (input === 'wait') {
    await new Promise(resolve => setTimeout(resolve, 80))
    return [process.env.HOME, process.env.DSH_HOME, process.env.DSH_PROFILE_DIR]
  }
}

export function second() { return 'pong' }
