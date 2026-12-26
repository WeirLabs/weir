import { createBackground } from '../../src/background/index.js'

const host = createBackground({ profileContext: { home: process.env.DSH_HOME, name: 'fixture' } })
process.stdin.once('data', async data => {
  const result = await host.run('tasteSetTier', JSON.parse(data), { isCurrent: () => true })
  process.stdout.write(JSON.stringify(result))
  await host.close()
})
