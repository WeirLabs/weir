// Single-extraction conformance (design D2/D6, task 3.3):
//  1. extract() is a pure function producing the observation base;
//  2. planRequest calls extract exactly once per request (DI counting) and
//     every consumer (decide + observe + record) shares that one pass;
//  3. the union of per-scenario trace-record keys includes the original
//     pre-registry superset plus the explicitly reviewed new scenario keys;
//  4. the strict-provider schema gate throws its verbatim error before any
//     scenario logic runs.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { extract } from '../src/mock-kit.js'
import { modelInfo, parseToolUpdate, planRequest, streamScenario } from '../src/mock-llm.js'
import { SCENARIOS } from '../src/scenarios/index.js'

// The pre-registry trace record carried these keys on every request (mock
// generic fields + all 38 scenario-specific fields + seq from the writer).
const PRE_MIGRATION_KEYS = [
  'seq',
  'addressFromReceipt',
  'coldLaneGuardSeen',
  'rehydrateReadGuardSeen',
  'catalogOrphanSeen',
  'adjudicationSeen',
  'backgroundPreflightRejected',
  'specialistChild',
  'specialistContract',
  'scenario',
  'purpose',
  'tools',
  'hashEditEscalationEnum',
  'escalationDenialSeen',
  'escalationHintSeen',
  'intentInjected',
  'continuationSeen',
  'pressureAdvisorySeen',
  'anchoredReadSeen',
  'sawDelegateProbe',
  'sawChildMarker',
  'sawRobashChild',
  'roBashWaitSeen',
  'roBashRmDenied',
  'roBashLiteralSeen',
  'sawClassifyCall',
  'sawGroupProbe',
  'groupRetrySeen',
  'mergedAlphaSeen',
  'mergedBetaSeen',
  'groupSettledSignalSeen',
  'sawRehydrateProbe',
  'settlementBlockedSeen',
  'rehydrateResumeCallSeen',
  'sawEscalateProbe',
  'escalationFindingsSeen',
  'sawBackgroundProbe',
  'backgroundChildSeen',
  'backgroundMarkerInParentContext',
  'sawTerminateProbe',
  'rehydrateResumeContextSeen',
  'editLockToolsSeen',
  // worktree scenario observations (lane contract, guard refusal, writer)
  'worktreeChild',
  'childSawLaneContract',
  'childGuardRefusal',
  // worktree-watch scenario observation (one-shot hit count in the transcript)
  'watchHits',
  'rehydrateResumedReportSeen',
  'rehydrateChildASeen',
  'lspToggledOn',
  'lspRenameSeen',
  'lspRenameStaleSeen',
  'lspDiagSeen',
  'lspDefSeen',
  'lspRefsSeen',
  'lspSymbolsSeen',
  'lspUnknownAfterOff',
  // Delegation-target guidance observations (targets scenario + the guidance
  // assertions added to the delegate scenario).
  'sawTargetsGuidance',
  'guidanceListsQuick',
  'guidanceListsEnabledCategory',
  'guidanceListsDisabledCategory',
  'guidanceLeftVariableRaw',
  'emitted',
  'emittedNames',
  'lastUser',
  'lastTool',
  // capstore scenario observation (capability-store probe tools advertised)
  'capstoreToolsSeen',
  'applyTxProbeSeen',
  'catalogLeak',
  'sawOneshot',
  'sawGroupSettled',
  'sawEscalated',
  'sawFork',
  'sawResumeCandidate',
  'preflightRejection',
  'adjudicated',
  'admissionRefused',
  'rejected',
  'fixtureEnabled',
  'boot2Observed',
  'briefInSystemPrompt',
  'strangerLeaked',
  'managedResult',
  'childOne',
  'childTwo',
  'managedToolInRequest',
  'marked',
  'managedInstructions',
  'childSession',
  'sawPassMarker',
  'skillBodyPrepended',
  'maxDepthOne',
  // jobs-aware todo continuation observations
  'jobsAwareParent',
  'jobsAwareChild',
  'settlementSeen',
  'compositionProbeServed',
  'customSkillPathsServed',
  // cold-session scenario observation (task 5.5: convergence probe advertised)
  'coldProbeSeen',
  // notify-worktree scenario observation (merge result reached the parent)
  'notifyMergeSeen',
  'notifyOrchestrationWakeSeen',
  // child-prompt scenario observations (delegated child's first request is
  // free of orchestrator-facing prompt sections and tools)
  'isChildRequest',
  'sawDoctrine',
  'sawTargets',
  'sawLanes',
  'sawWorkerContract',
  'saveCreated',
  'list1',
  'loadOk',
  'nameConflict',
  'list2StillOne',
  'defSaved',
  'defGetOk',
  'defCleared',
  'defGone',
  'applied',
  'receiptHasA',
  'packV2',
  'packBundled',
  'dry2',
  'dry2NoCollision',
  'preAbsent',
  'import2Created',
  'postPresent',
  'receiptStable',
  'dryOrigCollision',
  'cancelReported',
  'origIntact',
  'replaced',
  'halted',
  // capability-remote scenario observations (silent read channel, task 2.4)
  'readsOk',
  'presetReadsOk',
  'presetParityOk',
  'unknownOk',
  'preZero',
  'parityOk',
  'postThree',
  // continuable scenario observations (continuable delegation: two built-in
  // settlement notices around a send_message follow-up)
  'sawContinuableProbe',
  'childFirstTurnSeen',
  'childFollowupSeen',
  'firstResultInParentContext',
  'secondResultInParentContext',
  // blackboard scenario observations (slice 2: write→reuse chain, contention
  // + subscription + release notice, prompt contracts, pinned remote shapes)
  'writerChild',
  'holderChild',
  'sawWriteContract',
  'sawRetrieval',
  'parentReusedList',
  'parentReusedRead',
  'parentHeldToken',
  'parentWroteContend',
  'contended',
  'sawReleaseNotice',
  'reacquired',
  'probeOk',
  'sawPromotionBrief',
  'verified',
  'childWrote',
  'parentApplied',
  'captured',
  'view1Resolves',
  'blockedNoThrow',
  'view2FailClosed',
  'healed',
  'ownRecordKept',
  'selfRefSafe',
  // zombie-lane scenario observations (abandon probe seen, lane worker spawned)
  'zombieAbandonProbe',
  'zombieWorkerSeen',
  // lane-resumable scenario observations (implicit supervised dispatch, the
  // blocked stand-by, the resume, the lane contract, the committed completion)
  'laneResumableProbe',
  'implicitGroupSeen',
  'workerBlockedSeen',
  'resumeContextSeen',
  'resumeRefusalSeen',
  'controlChildSeen',
  'workerCommittedSeen',
  'workerDoneSeen',
  // worktree-auto-approve scenario observations (per-session auto-approve
  // switch, card-free auto lands, branch kept vs deleted)
  'approveManualOk',
  'invalidRejected',
  'switchCleanOk',
  'viewCleanOk',
  'switchKeepOk',
  'viewKeepOk',
  'cleanLaneLanded',
  'keepLaneLanded',
  // filelease-lineage / filelease-wake observations (edit-lock-rebuild 3.3/3.5):
  // which agent made the request, whether the delegated task or its report is
  // in history, and whether the transfer notice was ever delivered.
  'sawParentPrompt',
  'sawChildTask',
  'sawChildDone',
  'noticeDelivered',
  // delegate-parallel scenario observations (two real child sessions and their
  // causal handshake, plus input-ordered reports in the parent context)
  'parallelProbeSeen',
  'parallelFirstChild',
  'parallelSecondChild',
  'parallelFirstHandshake',
  'parallelSecondHandshake',
  'parallelOrderedResults',
  // Deferred managed MCP provider projection and retained-history observations
  'routeMode',
  'deferredTool',
  'plainTool',
  'historyTools',
  'historyAdditions',
  'developerAdditions',
]

// The one-shot child settlement scenario (and the edit-lock delegate scenarios
// that shared its observation keys) was removed with the edit-lock rebuild, so
// its observation fields no longer appear in the union. The gate below tracks
// the REGISTERED scenarios; adding such a scenario back must add its keys here
// again rather than silently widening the union.

const GENERIC_KEYS = ['seq', 'scenario', 'purpose', 'tools', 'emitted', 'emittedNames', 'lastUser', 'lastTool']

/** A synthetic obs good enough to enumerate a scenario's observe() keys. */
function syntheticObs() {
  return { transcript: '', lastUser: '', lastTool: '', system: '', toolNames: [], toolDefs: [], messages: [] }
}

function userOptions(text) {
  return { messages: [{ role: 'user', content: [{ type: 'text', text }] }], tools: [] }
}

describe('extract', () => {
  it('builds the observation base from one options pass', () => {
    const options = {
      system: 'the system prompt',
      sessionId: 'session-native-request',
      tools: [{ name: 'read', parameters: { type: 'object' } }, { name: 'bash' }],
      toolHistory: { tools: [], updates: [{ messageId: 'update-1', additions: [] }] },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
        { role: 'tool', content: [{ type: 'text', text: 'tool output' }] },
      ],
    }
    const obs = extract(options)
    assert.equal(obs.system, 'the system prompt')
    assert.equal(obs.sessionId, options.sessionId)
    assert.deepEqual(obs.toolNames, ['read', 'bash'])
    assert.equal(obs.toolDefs, options.tools)
    assert.equal(obs.messages, options.messages)
    assert.equal(obs.toolHistory, options.toolHistory)
    assert.ok(obs.transcript.includes('user:\nhello'))
    assert.ok(obs.transcript.includes('tool:\ntool output'))
    assert.equal(obs.lastUser, 'hello')
    assert.equal(obs.lastTool, 'tool output')
  })

  it('tolerates missing fields', () => {
    const obs = extract({})
    assert.equal(obs.transcript, '')
    assert.equal(obs.lastUser, '')
    assert.equal(obs.lastTool, '')
    assert.equal(obs.system, '')
    assert.deepEqual(obs.toolNames, [])
    assert.deepEqual(obs.toolDefs, [])
    assert.deepEqual(obs.messages, [])
    assert.equal(obs.toolHistory, null)
  })
})

describe('planRequest single extraction', () => {
  it('calls extract exactly once per request (decide + observe share the pass)', () => {
    let calls = 0
    const counting = (options) => {
      calls += 1
      return extract(options)
    }
    const { out, record } = planRequest(userOptions('深度工作：注册计划然后停住'), counting)
    assert.equal(calls, 1)
    // The deepwork probe answers with a todo_write tool call...
    const blockEnds = out.filter((chunk) => chunk.type === 'block-end')
    assert.deepEqual(record.emittedNames, blockEnds.map((chunk) => chunk.block?.name ?? chunk.block?.type))
    assert.ok(record.emittedNames.includes('todo_write'))
    // ...and the record carries the generic keys plus deepwork's observe keys.
    assert.deepEqual(
      Object.keys(record).sort(),
      ['scenario', 'purpose', 'tools', 'intentInjected', 'continuationSeen', 'emitted', 'emittedNames', 'lastUser', 'lastTool'].sort(),
    )
  })
})

describe('trace record key migration', () => {
  it('the union keeps the pre-migration superset and declared scenario keys', () => {
    const union = new Set(GENERIC_KEYS)
    for (const scenario of SCENARIOS) {
      for (const key of Object.keys(scenario.observe?.(syntheticObs()) ?? {})) union.add(key)
    }
    const tasteKeys = ['hasDoctrine', 'hasTasteHeading', 'recallResults', 'tasteAnswer', 'tasteCard', 'tasteChild', 'tasteExtract', 'tasteExtraction', 'tasteNotice', 'tasteProse', 'tasteSlice', 'tasteTurn']
    const modeKeys = ['subject', 'review', 'sticky', 'modeNotice', 'continuation', 'model']
    const handoffKeys = ['handoffMessages', 'handoffCheckpoints', 'handoffBodyInRequest']
    assert.deepEqual([...union].sort(), [...PRE_MIGRATION_KEYS, 'oneShotResultSeen', 'retiredGuidance', 'plannedSummaryRead', 'plannedResumeRead', 'plannedCheckpointIds', 'replyToolOffered', 'sessionId', 'connectorsPrompt', 'managementComplete', 'aiApproved', 'incarnationRebound', ...tasteKeys, ...modeKeys, ...handoffKeys, ...(process.env.WEIR_IT_CAPABILITY_DUAL === '1' || process.env.WEIR_IT_CAPABILITY_LIFECYCLE_DUAL === '1' || process.env.WEIR_IT_CAPABILITY_LIFECYCLE_RETAINED === '1' || process.env.WEIR_IT_MCP_SCOPED_CANARY === '1' ? ['probeServed'] : [])].sort())
  })

  it('every scenario emits at least one observation key (no silent gap)', () => {
    for (const scenario of SCENARIOS) {
      const keys = Object.keys(scenario.observe?.(syntheticObs()) ?? {})
      assert.ok(keys.length > 0, `${scenario.id} observes nothing`)
    }
  })
})

describe('schema gate', () => {
  it('throws the verbatim strict-provider error before scenario logic', async () => {
    const options = {
      messages: [],
      tools: [{ name: 'bad-tool', parameters: { type: 'string' } }],
    }
    await assert.rejects(
      async () => {
        for await (const _chunk of streamScenario(options)) {
          // must not yield
        }
      },
      { message: `Invalid schema for function 'bad-tool': schema must be a JSON Schema of 'type: "object"'` },
    )
  })
})

describe('toolUpdate capability opt-in', () => {
  it('defaults to unsupported and accepts only the two exact DSH modes', () => {
    assert.equal(parseToolUpdate(undefined), undefined)
    for (const mode of ['addition-only', 'in-history']) assert.equal(parseToolUpdate(mode), mode)
    for (const invalid of ['', 'unsupported', 'true', 'IN-HISTORY', ' addition-only', null, 1]) {
      assert.throws(() => parseToolUpdate(invalid), /WEIR_IT_TOOL_UPDATE.*addition-only.*in-history/)
    }
  })

  it('keeps the default model unsupported and projects an opted-in mode into resolved metadata', () => {
    assert.equal(Object.hasOwn(modelInfo('mock', 'mock-1'), 'toolUpdate'), false)
    for (const mode of ['addition-only', 'in-history']) {
      assert.equal(modelInfo('mock', 'mock-1', mode).toolUpdate, mode)
    }
  })
})
