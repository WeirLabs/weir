// Delegate-local settings overlay: category chains, supervision tuning and the
// read-only shell guard tables, all resolved at READ time so a committed
// settings edit takes effect on the very next delegation (volatile config,
// S16). Missing authority never substitutes a wider built-in policy.
import { DEFAULT_CATEGORIES } from './categories.js'
import { validTable } from './whitelist-contract.js'
import { CURATED_AGENTS } from './agents.js'

/** The shell tool a read-only child gets: pwsh on Windows (where the preset
 * disables bash and mounts pwsh), bash everywhere else. Pure — parameterized
 * on platform for tests. */
export function readOnlyShellName(platform) {
  return platform === 'win32' ? 'pwsh' : 'bash'
}

/**
 * The effective list for one guard table: the product defaults first, then every
 * addition, de-duplicated on first occurrence. Case is preserved — the pwsh path
 * lowercases at lookup time (its matching is case-insensitive) while the POSIX
 * path stays case-sensitive, so folding here would destroy that distinction.
 */
export function mergeWhitelist(defaults, additions) {
  const merged = []
  const seen = new Set()
  for (const entry of [...(defaults ?? []), ...(additions ?? [])]) {
    if (typeof entry !== 'string' || entry.length === 0) continue
    if (seen.has(entry)) continue
    seen.add(entry)
    merged.push(entry)
  }
  return merged
}

/**
 * Build the delegate-local settings overlay.
 *
 * Sections are re-resolved at every consumption point instead of snapshotted
 * at creation: the settings service replaces the shell snapshot and broadcasts on
 * commit, so reading late is what makes an online edit take effect in this same
 * process (no app restart). See docs/features/category-delegation.md —
 * "volatile config, 在线编辑即刻生效".
 *
 * @param {object} deps
 * @param {any} deps.settings - missing weirSettings denies guarded calls
 * @param {any} deps.config - plugin row config
 * @param {any} deps.logger - ctx.logger
 * @param {string} deps.platform - process.platform, captured once (per-process constant)
 */
export function createSettingsOverlay({ settings, config, logger, platform }) {
  const robashOverrideNow = () => settings?.get('robash')
  const delegateOverrideNow = () => settings?.get('delegate')
  const shellName = readOnlyShellName(platform)

  const baseCategories = () => ({ ...DEFAULT_CATEGORIES, ...(config.categories ?? {}) })
  const baseAgents = () => ({ ...CURATED_AGENTS, ...(config.agents ?? {}) })

  // Settings category chains: wholesale chain replacement per named category.
  // Applied onto the base every time, so a commit is visible to the very next
  // delegation rather than to the next process.
  function categoriesNow() {
    const categories = baseCategories()
    const delegateOverride = delegateOverrideNow()
    if (delegateOverride?.categoryChains && typeof delegateOverride.categoryChains === 'object') {
      for (const [category, chain] of Object.entries(delegateOverride.categoryChains)) {
        if (!categories[category]) {
          logger?.warn?.(`weir-settings: categoryChains names unknown category "${category}" — ignored`)
          continue
        }
        categories[category] = { ...categories[category], chain }
      }
    }
    // Settings-disabled categories (D5 append-only): the settings list can
    // only ADD disables — a registry-level `disabled` flag stays in effect and
    // no settings value can clear it. Unknown names warn and are ignored,
    // exactly like categoryChains.
    if (Array.isArray(delegateOverride?.disabledCategories)) {
      for (const category of delegateOverride.disabledCategories) {
        if (!categories[category]) {
          logger?.warn?.(`weir-settings: disabledCategories names unknown category "${category}" — ignored`)
          continue
        }
        categories[category] = { ...categories[category], disabled: true }
      }
    }
    return categories
  }

  // Settings agent chains: wholesale chain replacement per named agent — the
  // exact counterpart of the categoryChains overlay above (an agent whose
  // chain stays empty inherits the caller route). Same read-late rule: applied
  // onto the base on every read, so a commit is visible to the very next
  // delegation rather than to the next process.
  function agentsNow() {
    const agents = baseAgents()
    const delegateOverride = delegateOverrideNow()
    if (delegateOverride?.agentChains && typeof delegateOverride.agentChains === 'object') {
      for (const [agent, chain] of Object.entries(delegateOverride.agentChains)) {
        if (!agents[agent]) {
          logger?.warn?.(`weir-settings: agentChains names unknown agent "${agent}" — ignored`)
          continue
        }
        agents[agent] = { ...agents[agent], chain }
      }
    }
    return agents
  }

  // Supervision parameters the coordinator consumes. Resolved on demand (per
  // coordinator, and pushed into live coordinators on commit) so the settings
  // section stays authoritative without freezing into the row config.
  function supervisionNow() {
    const delegateOverride = delegateOverrideNow()
    const { supervisionMaxRetries, supervisionInitialBackoffMs, supervisionMaxBackoffMs } = delegateOverride ?? {}
    return {
      ...(config.supervision ?? {}),
      ...(supervisionMaxRetries !== undefined ? { maxRetries: supervisionMaxRetries } : {}),
      ...(supervisionInitialBackoffMs !== undefined ? { initialBackoffMs: supervisionInitialBackoffMs } : {}),
      ...(supervisionMaxBackoffMs !== undefined ? { maxBackoffMs: supervisionMaxBackoffMs } : {}),
    }
  }

  // Read-only shell guard: curated agents and readOnly categories get the
  // platform shell (bash, pwsh on win32) behind a fail-closed whitelist
  // guard when enabled.
  //
  // Layering contract (append semantics):
  //   default (from the product defaults file the plugin reads itself)
  //     ∪ row config additions (config.readOnlyBash / readOnlyPwsh)
  //     ∪ user additions (the settings section's list keys)
  //
  // The product defaults are NOT read from the settings row: a DSH patch row is
  // replaced wholesale rather than deep-merged, so a default that rides one can
  // be discarded by any profile that declares its own row — that is how a
  // whitelist addition once became unreachable for every profile that had ever
  // edited a list. The file is read by the plugin at its own path, which no
  // configuration layer can replace.
  //
  // Every layer only ADDS. Nothing here removes a default entry, and an empty
  // array adds nothing rather than clearing the list: appending to allow/gitAllow
  // widens what is permitted, appending to deny tightens it, and neither can
  // shrink the product defaults. The union is de-duplicated preserving first
  // occurrence, so the effective order is defaults first, additions after.
  const unavailable = Object.freeze({ enabled: false, lists: undefined })
  let cachedSection, cached
  function robashNow() {
    try {
      const section = robashOverrideNow()
      if (section?.ready !== true || !section.defaults) return unavailable
      if (section !== cachedSection) {
        cached = resolve(section)
        cachedSection = section
      }
      return cached
    } catch { return unavailable }
  }
  function resolve(section) {
    const defaults = section.defaults
    const bash = config.readOnlyBash ?? {}
    const pwsh = config.readOnlyPwsh ?? {}
    const merge = (base, row = [], additions = []) => {
      if (![base, row, additions].every(list => validTable(list))) throw new Error('invalid whitelist')
      return Object.freeze(mergeWhitelist(base, [...row, ...additions]))
    }
    const gitAllow = merge(defaults.robashGitAllow, bash.gitAllow, section.gitAllow)
    const enabled = (section.enabled ?? bash.enabled ?? true) === true
    return Object.freeze({
      enabled,
      lists: Object.freeze({
        // Keep the launch cap even if target resolution yields before attachment.
        current: robashNow,
        get revoked() { return section.ready !== true || robashOverrideNow() !== section },
        bash: Object.freeze({
          allow: merge(defaults.robashAllow, bash.allow, section.allow), gitAllow,
          deny: merge(defaults.robashDeny, bash.deny, section.deny),
        }),
        pwsh: Object.freeze({
          allow: merge(defaults.robashPwshAllow, pwsh.allow, section.pwshAllow), gitAllow,
          deny: merge(defaults.robashPwshDeny, pwsh.deny, section.pwshDeny),
        }),
      }),
    })
  }
  const readOnlyTools = (base, resolved = robashNow()) => {
    const tools = base.filter(name => name !== 'bash' && name !== 'pwsh')
    return [...new Set(resolved.enabled ? [...tools, shellName] : tools)]
  }

  return { categoriesNow, agentsNow, supervisionNow, robashNow, readOnlyTools, shellName }
}
