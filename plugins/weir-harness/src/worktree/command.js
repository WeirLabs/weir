// `/worktree` — the user's deterministic lane controls. Same service, same
// state machine, same error codes as the tools; a user-issued land is the
// approval itself. GUI buttons run these exact command lines, so every
// mutation the user makes is on the session record.
import { WorktreeError } from './errors.js'
import { renderBoard, renderNext } from './prompts.js'
import { APPROVE_MODES } from './projection.js'

export const WORKTREE_COMMAND = 'worktree'
export const COMMAND_USAGE = '[--json] | on | off | approve manual|auto-keep|auto-clean | init [show|write <json>] | setup <lane> [--skip] | check <lane> | land <lane> | clean <lane> worktree|all|keep [--force] | abandon <lane> [keep|worktree|all] [--force] | reconcile [--rebuild]'

/**
 * @param {any} service
 * @param {{ modeAvailable: (session: any) => Promise<string | null> }} deps - resolves to a refusal reason when Worktree mode cannot be turned on
 */
export function createWorktreeCommand(service, deps) {
  /** @param {unknown} error */
  const failure = (error) => ({
    kind: 'error',
    text: error instanceof WorktreeError
      ? `${error.message}${error.next ? `\nnext: ${renderNext(error.next)}` : ''}`
      : `worktree: ${/** @type {any} */ (error)?.message ?? error}`,
  })
  const ok = (/** @type {string} */ text) => ({ kind: 'success', text })
  const describe = (/** @type {any} */ value) => `lane ${value.lane}: ${value.state} — ${value.summary}\nnext: ${renderNext(value.next ?? null)}`

  return {
    name: WORKTREE_COMMAND,
    description: 'Worktree lanes: board, Worktree mode on/off, repository config, and lane actions (setup, check, land, clean, abandon, reconcile).',
    input: { hint: COMMAND_USAGE },
    /** @param {any} invocation */
    async handler(invocation) {
      const agent = invocation?.agent
      if (!agent) return { kind: 'error', text: 'worktree: requires an owning agent session' }
      const session = agent.session
      const words = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean)
      const [verb = '', lane, extra] = words
      try {
        switch (verb) {
          case '':
          case '--json': {
            const view = await service.view(session)
            if (verb === '--json') return ok(JSON.stringify(view))
            if (!view.available) return ok(`Worktree lanes unavailable: ${view.error?.message ?? 'unknown reason'}`)
            return ok(renderBoard({ lanes: view.lanes, mode: view.mode, approveMode: view.approveMode }) || 'No worktree lanes in this repository.')
          }
          case 'on': {
            const refusal = await deps.modeAvailable(session)
            if (refusal) return { kind: 'error', text: `Worktree mode unavailable: ${refusal}` }
            return ok('Worktree mode ON for this session: the main agent no longer edits files; changes go through lanes. Lanes work without this mode; it is optional discipline.')
          }
          case 'off':
            return ok('Worktree mode OFF for this session. Existing lanes keep their state.')
          case 'approve': {
            // Session auto-approve switch (design D4): the projection folds
            // ONLY a successful command pair, so this handler's output is the
            // flip; lane state is never touched here. The echo names the
            // effective mode and its source: a value differing from the
            // global default is a session override, a matching one is an
            // override that currently equals the global default.
            if (!APPROVE_MODES.includes(lane ?? '')) {
              return { kind: 'error', text: `Usage: /worktree approve manual|auto-keep|auto-clean\nvalid modes: ${APPROVE_MODES.join(', ')}` }
            }
            const global = service.approveGlobal?.() ?? 'auto-clean'
            const mode = /** @type {string} */ (lane)
            return mode === global
              ? ok(`Auto-approve mode: ${mode} (matches the global default; the session now keeps this mode even if the global setting changes)`)
              : ok(`Auto-approve mode: ${mode} (session override; the global default remains ${global})`)
          }
          case 'init': {
            if (lane === 'write') {
              const json = String(invocation.rawInput ?? '').trim().replace(/^init\s+write\s+/, '')
              const written = await service.writeConfig(session, JSON.parse(json))
              return ok(`wrote ${written.file}: ${written.config.check.length} verification command(s)${written.config.setup ? `, setup "${written.config.setup}"` : ''}`)
            }
            const info = await service.initSuggestions(session)
            return ok(JSON.stringify(info))
          }
          case 'setup':
            return ok(describe(await service.setup(session, required(lane), { skip: extra === '--skip' })))
          case 'check':
            return ok(describe(await service.check(session, required(lane))))
          case 'land': {
            const value = await service.land(agent, required(lane), { userApproved: true })
            // The auto paths handled the cleanup inside land() (value.cleanup
            // is set); only a manual-mode merge still needs the cleanup card.
            if (value.state === 'landed' && !value.cleanup) void service.askCleanup(agent, value.lane).catch(() => {})
            return ok(describe(value))
          }
          case 'clean': {
            // The trailing `--force` (any position among the tail words) is
            // the user's explicit typed override; unknown extras stay Usage.
            const tail = parseModeTail(words.slice(2), { modeRequired: true })
            if (!tail) return { kind: 'error', text: 'Usage: /worktree clean <lane> keep|worktree|all [--force]' }
            return ok(describe(await service.cleanup(session, required(lane), /** @type {any} */ (tail.mode), { by: 'user', force: tail.force })))
          }
          case 'abandon': {
            const tail = parseModeTail(words.slice(2), { modeRequired: false })
            if (!tail) return { kind: 'error', text: 'Usage: /worktree abandon <lane> [keep|worktree|all] [--force]' }
            return ok(describe(await service.abandon(agent, required(lane), { mode: /** @type {any} */ (tail.mode), force: tail.force })))
          }
          case 'reconcile': {
            const outcome = await service.reconcile(session, { rebuild: lane === '--rebuild' })
            return ok(outcome.rebuilt ? `ledger rebuilt from git: ${outcome.rebuilt.join(', ') || '(no lanes)'}` : `reconciled; unmanaged worktrees: ${outcome.unmanaged.join(', ') || 'none'}`)
          }
          default:
            return { kind: 'error', text: `Usage: /worktree ${COMMAND_USAGE}` }
        }
      } catch (error) {
        return failure(error)
      }
    },
  }
}

/** @param {string | undefined} lane */
function required(lane) {
  if (!lane) throw new Error('a lane id is required')
  return lane
}

/**
 * The trailing words of `clean` / `abandon`: one cleanup-mode word and an
 * optional `--force`, position-independent. Any other word (or a duplicate)
 * is invalid — the caller falls back to the Usage error.
 * @param {string[]} tail @param {{ modeRequired: boolean }} options
 * @returns {{ mode: string | undefined, force: boolean } | null}
 */
function parseModeTail(tail, { modeRequired }) {
  /** @type {string | undefined} */
  let mode
  let force = false
  for (const word of tail) {
    if (word === '--force' && !force) { force = true; continue }
    if (['keep', 'worktree', 'all'].includes(word) && mode === undefined) { mode = word; continue }
    return null
  }
  if (modeRequired && mode === undefined) return null
  return { mode, force }
}
