import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { FIELD_DEFAULTS } from '../../weir-harness/src/settings/sections.js'

const TASTE_DEFAULTS = Object.keys(FIELD_DEFAULTS).filter(key => key.startsWith('taste'))

function rowEntries(file, id) {
  const patch = readFileSync(new URL(file, import.meta.url), 'utf8')
  const start = patch.indexOf(`- id: ${id}`)
  assert.notEqual(start, -1, `${id} must exist`)
  const end = patch.indexOf('- id:', start + 1)
  const row = patch.slice(start, end < 0 ? patch.length : end)
  return new Map([...row.matchAll(/^ {8}(\w+): (.+)$/gm)].map((match) => [match[1], match[2]]))
}

function scalar(raw, env = {}) {
  if (raw?.startsWith('!!js ')) return Function('process', `return (${raw.slice(5)})`)({ env })
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === "''") return ''
  if (/^\d+$/.test(raw)) return Number(raw)
  return raw
}

test('production and headless settings preserve the same Taste defaults', () => {
  const production = rowEntries('../../weir-harness/cordis.patch.yml', 'weir-settings')
  const headless = rowEntries('../cordis.patch.yml', 'weir-it-settings')
  assert.equal(FIELD_DEFAULTS.tasteLearningEnabled, true)
  assert.equal(FIELD_DEFAULTS.tasteAutoAnswerDefault, true)
  for (const key of TASTE_DEFAULTS) {
    assert.equal(scalar(production.get(key)), FIELD_DEFAULTS[key], `production ${key}`)
    assert.equal(headless.has(key) ? scalar(headless.get(key)) : FIELD_DEFAULTS[key], FIELD_DEFAULTS[key], `headless ${key}`)
  }
})

test('headless Taste switches, grace range, and storage overrides are independent', () => {
  const headless = rowEntries('../cordis.patch.yml', 'weir-it-settings')
  for (const [key, flag, raw, expected] of [
    ['tasteLearningEnabled', 'WEIR_IT_TASTE_DISABLED', '1', false],
    ['tasteAutoAnswerDefault', 'WEIR_IT_TASTE_AUTO_ANSWER_DEFAULT', '0', false],
    ['tasteGraceMinMs', 'WEIR_IT_TASTE_GRACE_MIN_MS', '1400', 1400],
    ['tasteGraceMaxMs', 'WEIR_IT_TASTE_GRACE_MAX_MS', '7000', 7000],
    ['tasteStorePath', 'WEIR_IT_TASTE_STORE_PATH', '/fixture/taste', '/fixture/taste'],
  ]) {
    const env = { [flag]: raw }
    assert.equal(scalar(headless.get(key)), FIELD_DEFAULTS[key], `unset ${key}`)
    assert.equal(scalar(headless.get(key), env), expected, flag)
    for (const other of TASTE_DEFAULTS.filter(other => other !== key && headless.has(other))) {
      assert.equal(scalar(headless.get(other), env), FIELD_DEFAULTS[other], `${flag} must not affect ${other}`)
    }
  }
})
