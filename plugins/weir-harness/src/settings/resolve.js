import { createWhitelistDefaults, DEFAULT_WHITELIST_PATH, WHITELIST_KEYS } from '../delegate/whitelist-defaults.js'
import { validTable, MAX_BYTES } from '../delegate/whitelist-contract.js'
import { computeSections } from './sections.js'
import { configValue } from './volatile.js'

const keys = [...WHITELIST_KEYS, 'robashEnabled', 'robashDefaultsPath', 'robashDefaultsReload']
const pending = Object.freeze({ ready: false, enabled: false })

// In-place volatile changes can precede notification. Neither get() nor a guard
// starts a read; only activation and commits can prepare the next version.
export function createWhitelistSection(config, logger) {
  const defaults = createWhitelistDefaults(logger)
  let closed = false, version, section = pending, additions, file
  function matches() {
    return !closed && keys.every(key => Object.is(version[key], configValue(config[key])))
  }
  function publish() {
    if (!matches() || !additions || !file?.value) return
    const snapshot = Object.freeze({
      ...additions, defaults: file.value.tables, defaultsSource: file.value.source,
      get ready() { return section === snapshot && matches() },
    })
    section = snapshot
  }
  function update() {
    if (closed) return
    section = pending
    additions = undefined
    const next = Object.fromEntries(keys.map(key => [key, configValue(config[key])]))
    if (!version || version.robashDefaultsPath !== next.robashDefaultsPath ||
      !Object.is(version.robashDefaultsReload, next.robashDefaultsReload)) file = undefined
    version = next
    for (const key of WHITELIST_KEYS) {
      const raw = next[key]
      if (raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_BYTES)) {
        throw new Error(`weir-settings: ${key} must be a bounded JSON array of strings`)
      }
    }
    // Invalid additions fail activation loudly. A rejected live edit cannot
    // preserve the previous authorization, even when the defaults are unchanged.
    const policy = computeSections(next).robash ?? {}
    for (const [name, list] of Object.entries(policy)) {
      if (name === 'enabled') continue
      if (!validTable(list)) throw new Error(`weir-settings: invalid or oversized robash list (${name})`)
      Object.freeze(list)
    }
    additions = policy
    if (file) return publish()
    const loading = file = { value: undefined }
    const path = next.robashDefaultsPath?.trim() || DEFAULT_WHITELIST_PATH
    defaults.refresh(path, () => !closed && file === loading, value => {
      loading.value = value
      publish()
    })
  }
  update()
  return {
    update,
    get: () => matches() ? section : pending,
    close() {
      closed = true
      section = pending
      return defaults.close()
    },
  }
}
