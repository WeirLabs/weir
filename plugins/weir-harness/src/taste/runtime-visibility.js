// A read view of a resolved owner, not a workspace resolver or write grant.
// Never let an unspecified owner reach the store's profile-wide management path.
export function createRuntimeTasteView(store, effectiveOwnerId) {
  const ownerId = effectiveOwnerId ?? null
  const ownership = { ownerId, includeGlobal: true }
  return Object.freeze({
    ownerId,
    list: filters => store.list({ ...filters, ...ownership, includeDeleted: false }),
    get(entryId) {
      const entry = store.get(entryId)
      return entry?.deletedAt === null && (entry.ownerId === null || entry.ownerId === ownerId) ? entry : null
    },
    listSuppressions: () => store.listSuppressions(ownership),
    listDocSuggestions: () => store.listDocSuggestions(ownership),
  })
}
