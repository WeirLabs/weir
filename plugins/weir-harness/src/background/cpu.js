import { compileIntentTable, stripQuotedRegions, intentSuppressed, matchIntents } from '../intent-gate/matcher.js'

export function compute(op, { text, matchers, suppressedMatchers }) {
  if (op === 'intentMatch') {
    const entries = compileIntentTable([{ id: 'configured', matchers, suppressedMatchers, injection: { kind: 'message', text: 'configured' } }])
    const stripped = stripQuotedRegions(text)
    return { matched: matchIntents(stripped, entries).length === 1, suppressed: intentSuppressed(stripped, entries[0]) }
  }
  throw new Error('UNAVAILABLE')
}
