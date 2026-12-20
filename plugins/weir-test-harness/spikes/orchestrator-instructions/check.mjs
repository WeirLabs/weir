import assert from 'node:assert/strict'

export const section = 'orchestrator:custom-instructions'
export const A = '  ## IT_ALPHA 证据\n\n    `{{model}}` {{unregistered}}\n- Enable apply_patch.  \n'
export const B = 'IT_BETA: 用表格。'
export const legacy = 'IT_LEGACY_MODE'

export function contributions(messages, name = section) {
  return messages.filter(m => m.role === 'system').flatMap(m => (m.source?.sections ?? [])
    .filter(s => s.name === name).map(s => ({ ...s, text: m.content[s.contentIndex].text,
      notices: (s.noticeIndex ?? []).map(i => m.content[i].text) })))
}

export function checkRequest(messages, projected, expected, isolated = false) {
  assert.ok(messages.length, 'missing request')
  assert.ok(!JSON.stringify(messages).includes(legacy), 'legacy mode imported')
  const rows = contributions(messages)
  const current = rows.at(-1)?.text ?? ''
  assert.equal(current, projected, 'request and projection disagree')
  if (isolated) {
    assert.equal(rows.length, 0)
    assert.doesNotMatch(JSON.stringify(messages), /IT_ALPHA|IT_BETA/)
  }
  if (!expected) return assert.equal(current, '')
  assert.equal(rows.at(-1).state, 'active')
  assert.equal(rows.at(-1).order, 650)
  assert.equal(current.split(expected).length, 2, 'literal body missing or duplicated')
  assert.doesNotMatch(current.replace(expected, ''), /IT_ALPHA|IT_BETA/)
}
