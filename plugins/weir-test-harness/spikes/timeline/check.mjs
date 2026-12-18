import assert from 'node:assert/strict'

export function checkMount(row, preset) {
  const mirror = preset === 'mirror'
  assert.equal(row.composed, mirror ? null : preset)
  assert.equal(row.selected, mirror ? null : preset)
  assert.equal(row.host.includes('stop_continuation'), mirror)
  assert.ok(row.requests.length > 0)
  for (const request of row.requests) assert.ok(request.tools.includes('stop_continuation'))
}
