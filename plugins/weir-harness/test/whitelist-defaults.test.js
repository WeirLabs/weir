// The shipped guard whitelist defaults, and the guarantees around them.
//
// The defaults live in `whitelist-defaults.json` at the bundle root, read by
// the plugin itself rather than composed from a patch row, so no configuration
// layer can discard them (see src/delegate/whitelist-defaults.js for the why).
//
// Two things this file must keep true:
//   1. the DATA FILE and the built-in constants agree — the file is the source,
//      the constants are the per-table fallback, and a silent divergence between
//      them would make a defective file quietly narrow the guard;
//   2. a defective file is per-table and never relaxes anything — a table that
//      cannot be read falls back, the well-formed tables still come from the
//      file, and activation never fails because of the file.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from './helpers.js'
import { DEFAULT_ROBASH } from '../src/delegate/robash-guard.js'
import { DEFAULT_ROBASH_PWSH } from '../src/delegate/robash-guard-pwsh.js'
import {
  DEFAULT_WHITELIST_PATH,
  FALLBACK_TABLES,
  WHITELIST_KEYS,
} from '../src/delegate/whitelist-defaults.js'

describe('whitelist defaults data file', () => {
  it('is the shipped source for all five tables, in the order the guard names them', () => {
    const parsed = JSON.parse(readFileSync(DEFAULT_WHITELIST_PATH, 'utf8'))
    expect(Object.keys(parsed)).toEqual([...WHITELIST_KEYS])
    for (const key of WHITELIST_KEYS) {
      expect(Array.isArray(parsed[key])).toBe(true)
      expect(parsed[key].every((entry) => typeof entry === 'string')).toBe(true)
    }
  })

  it('carries a copy of each module constant, entry for entry and in the same order', () => {
    const parsed = JSON.parse(readFileSync(DEFAULT_WHITELIST_PATH, 'utf8'))
    // `toEqual` on the whole array, not `toContain`: a subset would satisfy a
    // membership assertion while silently narrowing the guard.
    expect(parsed.robashAllow).toEqual([...DEFAULT_ROBASH.allow])
    expect(parsed.robashGitAllow).toEqual([...DEFAULT_ROBASH.gitAllow])
    expect(parsed.robashDeny).toEqual([...DEFAULT_ROBASH.deny])
    expect(parsed.robashPwshAllow).toEqual([...DEFAULT_ROBASH_PWSH.allow])
    expect(parsed.robashPwshDeny).toEqual([...DEFAULT_ROBASH_PWSH.deny])
  })

  it('exposes a fallback table for every key, so no table can go missing silently', () => {
    expect(Object.keys(FALLBACK_TABLES).sort()).toEqual([...WHITELIST_KEYS].sort())
    for (const key of WHITELIST_KEYS) {
      expect(FALLBACK_TABLES[key].length).toBeGreaterThan(0)
    }
  })
})
