import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { createBlackboardStorage } from '../../src/blackboard/storage.js'

export const second = () => 'responsive'
export default async function () {
  const home = await fs.realpath(process.cwd())
  const dir = join(home, 'sessions', 'workspace', 'root')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(join(dir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id: 'root', cwd: home }) + '\n')
  await fs.writeFile(join(dir, 'weir-blackboard.lock'), JSON.stringify({ schemaVersion: 1, pid: process.pid, host: hostname(), token: 'live' }))
  Date.now = () => 1
  try {
    await createBlackboardStorage({ home, timeoutMs: 100 }).transact('root', home, () => { throw new Error('admitted') })
  } catch (error) {
    return { refused: /live\/unknown/.test(error.message), files: (await fs.readdir(dir)).sort() }
  }
}
