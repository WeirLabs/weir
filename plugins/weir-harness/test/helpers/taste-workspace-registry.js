// Fixture rows describe directories; the public Workspace has no path field.
export function tasteRegistry(rows) {
  const list = () => [...rows.values()].map(({ id, title, sessionIds }) => ({
    id, title, sessionIds, defaultEnvironmentId: `env:${id}`,
  }))
  return {
    list, get: id => list().find(item => item.id === id),
    environments: {
      mainDirectory(id) {
        const row = [...rows.values()].find(item => `env:${item.id}` === id)
        if (!row) throw new Error('Unknown fixture environment')
        return row.path
      },
    },
  }
}
