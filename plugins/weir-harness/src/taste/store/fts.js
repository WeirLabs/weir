import { ownerPredicate } from './owners.js'

// Index Han characters as separate terms: unicode61 otherwise treats a whole
// unspaced sentence as one token. Keeping their order also supports Han phrases.
const indexText = text => text.normalize('NFC').replace(/\p{Script=Han}/gu, ' $& ')
const columns = ['when_text', 'prefer_text', 'over_text', 'because_text', 'exceptions_json', 'categories_json']

function insert(db, id, fields) {
  db.prepare('INSERT INTO taste_fts VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, ...fields.map(indexText))
}

export function deleteFtsEntry(db, entryId) {
  db.prepare('DELETE FROM taste_fts WHERE entry_id=?').run(entryId)
}

export function upsertFtsEntry(db, entry) {
  deleteFtsEntry(db, entry.entryId)
  if (entry.deletedAt == null) insert(db, entry.entryId, [entry.when, entry.prefer, entry.over, entry.because, entry.exceptions.join(' '), entry.categories.join(' ')])
}

// Call within a write transaction so readers cannot see a half-built index.
export function rebuildFts(db) {
  db.exec('DELETE FROM taste_fts')
  for (const row of db.prepare(`SELECT entry_id, ${columns.join(', ')} FROM taste_entries WHERE deleted_at IS NULL`).iterate()) {
    insert(db, row.entry_id, columns.slice(0, 4).map(key => row[key]).concat(JSON.parse(row.exceptions_json).join(' '), JSON.parse(row.categories_json).join(' ')))
  }
}

function queryTerms(query) {
  return (query.slice(0, 1000).normalize('NFC').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []).slice(0, 32)
}

export function iterateTasteFts(db, { query = '', ownerId, includeGlobal = false, categories, scopes, statuses, tier, includeDeleted = false, limit, matchAny = false } = {}) {
  const params = []
  const where = []
  const inList = (column, values) => {
    const list = Array.isArray(values) ? values : [values]
    if (!list.length) { where.push('0'); return }
    where.push(`${column} IN (${list.map(() => '?').join(', ')})`)
    params.push(...list)
  }
  if (!includeDeleted) where.push('e.deleted_at IS NULL')
  const owner = ownerPredicate('e.owner_id', ownerId, includeGlobal)
  where.push(owner.clause)
  params.push(...owner.params)
  if (categories !== undefined) inList('tags.value', categories)
  if (scopes !== undefined) inList('e.scope', scopes)
  if (statuses !== undefined) inList('e.status', statuses)
  if (tier !== undefined) inList('e.tier', tier)
  const terms = queryTerms(typeof query === 'string' ? query : '')
  const join = []
  if (categories !== undefined) join.push('JOIN json_each(e.categories_json) AS tags')
  const match = terms.length > 0 && !includeDeleted
  if (match) {
    join.push('JOIN taste_fts ON taste_fts.entry_id = e.entry_id')
    where.push('taste_fts MATCH ?')
    // Tokens cannot contain quotes or operators as syntax, including AND/NOT/NEAR.
    params.push(terms.map(term => `"${indexText(term).trim()}"`).join(matchAny ? ' OR ' : ' AND '))
  } else if (terms.length) {
    // Tombstones have no FTS rows. Match literal tokens against the authoritative text.
    for (const term of terms) {
      where.push(`(${columns.map(col => `e.${col} LIKE ?`).join(' OR ')})`)
      params.push(...columns.map(() => `%${term}%`))
    }
  }
  // Any category can match, but each entry must count only once (before LIMIT).
  const distinct = categories !== undefined ? 'DISTINCT ' : ''
  const order = match ? 'taste_fts.rank, ' : ''
  return db.prepare(`SELECT ${distinct}e.* FROM taste_entries AS e ${join.join(' ')}
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}e.updated_at DESC, e.entry_id LIMIT ?`)
    .iterate(...params, Number.isSafeInteger(limit) && limit >= 0 ? limit : -1)
}
