import { TasteContractError } from './store/contracts.js'

export const TASTE_REMOTE_NAMESPACE = 'weirTaste'
export const TASTE_REMOTE_SERVICE_KEY = 'weirTasteRemote'
export const TASTE_REMOTE_METHODS = Object.freeze([
  'readiness', 'retry', 'listWorkspaces', 'previewWorkspaceBinding', 'bindWorkspace', 'overview', 'listEntries', 'getEntry', 'createEntry', 'updateEntry', 'setStatus', 'setTier', 'rollbackEntry', 'deleteEntry',
  'revisions', 'listSuppressions', 'removeSuppression', 'acceptSuggestion', 'dismissSuggestion', 'sessionAutoAnswer',
  'setSessionAutoAnswer', 'inspectLegacyDecision', 'importLegacyDecision', 'autoAnswerHistory',
  'exportMarkdown', 'exportJsonBackup', 'exportSyncOps', 'importSyncOps',
  'caseForCall', 'getAutoAnswerCase', 'waitForCase', 'applyCaseNow', 'holdCase', 'submitHeldCase', 'acknowledgeCase', 'correctCase',
  'listNotifications', 'ackNotification', 'listDocSuggestions', 'dismissDocSuggestion', 'listEvidence',
])

export function createTasteRemoteService({ broker, ensureRegistered = () => true }) {
  return Object.fromEntries(TASTE_REMOTE_METHODS.map(method => [method, async (args = {}, signal) => {
    try {
      if (!ensureRegistered()) throw new TasteContractError('CHANNEL_UNAVAILABLE', 'Taste remote is not registered.')
      const service = broker()
      if (!service) throw new TasteContractError('TASTE_UNAVAILABLE', 'The taste broker is unavailable.')
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TasteContractError('INVALID_INPUT', 'Expected a JSON argument object.')
      const value = method === 'waitForCase' ? await service.waitForCase(args, signal) : await service[method](args)
      return { ok: true, value: value ?? null }
    } catch (error) {
      if (method === 'waitForCase' && signal?.aborted) return { ok: false, error: { code: 'WAIT_ABORTED', message: 'The card wait was aborted.' } }
      return { ok: false, error: error instanceof TasteContractError ? { code: error.code, message: error.message }
        : { code: 'TASTE_REMOTE_FAILED', message: 'The taste operation failed.' } }
    }
  }]))
}

export function tasteRemoteContribution() {
  return {
    package: 'weir-taste', face: 'host', schemas: [], model: { services: [], events: [], objects: [] },
    invocations: TASTE_REMOTE_METHODS.map(method => ({
      id: `weir-taste.${TASTE_REMOTE_NAMESPACE}.${method}`, service: TASTE_REMOTE_SERVICE_KEY, namespace: TASTE_REMOTE_NAMESPACE,
      method, invocation: { kind: 'direct' }, parameters: [{ name: 'args', wire: 'args', source: 'json', codec: { mode: 'src-json' } }],
      ...(method === 'waitForCase' ? { cancellation: { parameter: 'signal' } } : {}), result: { mode: 'src-json' },
    })),
  }
}
