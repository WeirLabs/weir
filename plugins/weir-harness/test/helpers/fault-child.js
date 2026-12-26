import { setTimeout as delay } from 'node:timers/promises'

const fixture = await import(process.argv[2])
const input = JSON.parse(process.argv[3])
let heartbeats = 0
let settled = false
const timer = setInterval(() => process.send({ heartbeats: ++heartbeats }), 5)
process.send({ started: true })
const second = delay(1).then(async () => {
  const reply = await fixture.second?.(input)
  process.send({ second: reply, secondBeforeResult: !settled })
})
const result = await fixture.default(input)
settled = true
clearInterval(timer)
await second
process.send({ result, done: true })
