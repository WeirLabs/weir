import { TasteContractError, canonicalText } from './contracts.js'

// Keep the released v1 parser's label acceptance at the import boundary.
export function validateLegacyLabel(value) {
  const label = canonicalText(value, 'repoLabel', 256)
  if (!label.split('/').every(part => part && part !== '.' && part !== '..' && !/[:@\\\u0000-\u001f]/.test(part))) {
    throw new TasteContractError('INVALID_INPUT', 'Invalid legacy repository label.')
  }
  return label
}

// The only translation of repository fields: old DB snapshots and v1 input.
export function legacyOwnerFields(value, noteOwner = () => {}) {
  const { repoKey, repoLabel, ...fields } = value
  if (Object.hasOwn(value, 'repoKey')) {
    if (repoKey !== null) noteOwner(repoKey, repoLabel)
    fields.ownerId = repoKey
  }
  if (Array.isArray(fields.pendingSuggestions)) {
    fields.pendingSuggestions = fields.pendingSuggestions.flatMap(item => {
      const patch = legacyOwnerFields(item.patch, noteOwner)
      return Object.keys(patch).length ? [{ ...item, patch }] : []
    })
  }
  return fields
}
