// Without sessionPersistence the installed data provider keeps the log in memory.
export async function installedSessions(t, load) {
  const { Context } = await load('cordis')
  const ctx = new Context()
  const plugins = []
  const detach = []
  t.after(async () => {
    for (const leave of detach) leave()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  })
  for (const name of ['dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection']) {
    const plugin = ctx.plugin((await load(name)).default)
    plugins.push(plugin)
    await plugin
  }
  const data = ctx.get('sessionData')
  const sessions = ctx.get('sessions')
  async function create(id) {
    const session = sessions.prepare(await data.create(id), { mode: 'create' })
    detach.push(sessions.enter(session))
    sessions.announce(session)
    return session
  }
  return { ctx, data, create }
}
