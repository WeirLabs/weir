import { UUID_PATTERN, validateOwnerId, TASTE_TIERS } from '../taste/store/contracts.js'
import { exact } from './validation.js'

export function tasteOperation(op, input) {
  if (op === 'sqliteReady' && exact(input, [])) return { lane: 'store', target: op }
  const write = op === 'tasteSetTier'
  if (!write && op !== 'tasteTier') return
  const keys = ['entryId', 'ownerId']
  if (write) keys.push('tier', 'expectedRevision')
  if (!exact(input, keys) || typeof input.entryId !== 'string' || input.entryId.length !== 36 || !UUID_PATTERN.test(input.entryId)) return
  if (input.ownerId !== null) validateOwnerId(input.ownerId)
  if (write && (!TASTE_TIERS.includes(input.tier) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) return
  return { lane: 'store', target: input.entryId, taste: true, write }
}

export function tasteResult(op, value, input) {
  if (op === 'sqliteReady') return value === true
  if (op !== 'tasteTier' && op !== 'tasteSetTier') return false
  if (op === 'tasteSetTier' && (value?.revision !== input.expectedRevision + 1 || value?.tier !== input.tier)) return false
  return exact(value, ['revision', 'tier']) && Number.isSafeInteger(value.revision) && value.revision > 0 && TASTE_TIERS.includes(value.tier)
}
