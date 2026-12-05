import { contentText } from '../../shared/content-text.js'
import { normalizeTasteText } from '../store/contracts.js'

const EXPLICIT = /以后都|以后不要|不要再|记住|宁可.{1,50}(?:不要|别)|别再|(?:别|不要)搞.{1,30}直接|下次.{0,12}(?:都|别|不要)|偏好|习惯|\b(?:always prefer|from now on|never do|remember that|stop doing|prefer .{1,60} over|instead of .{1,40} always)\b/i
const PUSHBACK = /不对|太重|太复杂|换成|改为|不要这样|删掉|去掉|别留|\b(?:instead|too heavy|too complex|rather|change it to|drop the|remove the)\b|\bno,/i
const SETTLEMENT = /^(?:好[的，, ]*)?(?:就(?:用|选|按|定|这样)|定了|照.*来|同意|确认|可以)|\b(?:let['’]?s (?:go with|use|settle on)|go with|agreed|settled|that works|sounds good|final choice|stick with)\b/i
const TRIVIAL = /^(?:ok(?:ay)?|yes|no|sure|fine|thanks(?: you)?|proceed|continue|go ahead|ready|run (?:the )?tests(?: now)?|好(?:的|吧)?|行|对|是|嗯|谢谢|继续(?:吧)?|开始(?:吧)?|可以|没问题|先跑(?:全量)?测试(?:吧)?|现在跑(?:全量)?测试(?:吧)?)$/iu
const PROCEDURAL = /^(?:(?:(?:shall|should|can) (?:i|we) |do you want me to |please )?(?:proceed|continue|start|(?:run|rerun) (?:the )?(?:full |unit |all )?tests)(?: now)?|(?:are you )?ready|(?:要|可以|是否)?(?:继续|开始|先跑(?:全量)?测试|现在跑(?:全量)?测试)(?:吗|吧)?|好的)$/iu

/** @typedef {{type:string,seq:number,data?:any,delegationDepth?:number}} CaptureEvent */
/** @typedef {{triggerKind:string,strength:'strong'|'medium',seqStart:number,seqEnd:number,highlightText:string}} CaptureSignal */

/** @param {string} text */
export function stripCodeDumps(text) {
  return text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, '$1')
}

const compact = (/** @type {string} */ text) => stripCodeDumps(text).replace(/\s+/gu, ' ').trim()
function substantive(/** @type {string} */ text) {
  const normalized = normalizeTasteText(text)
  return Boolean(normalized) && !TRIVIAL.test(normalized) && !PROCEDURAL.test(normalized)
}

export function captureEventText(data) {
  const content = data?.message?.content ?? data?.content
  return compact(typeof data === 'string' ? data : typeof content === 'string' ? content : typeof data?.text === 'string' ? data.text : contentText(content))
}

function readObject(input) {
  if (typeof input === 'string') {
    if (input.length > 32_000) return null
    try { return JSON.parse(input) } catch { return null }
  }
  return input
}

/** @typedef {{id?:string,text:string}} Question */
/** @typedef {{seq:number, callId?:string, questions:Question[], timedReply?:boolean}} QuestionCall */
/** @typedef {{seqStart:number,seqEnd:number,questionText:string,answerText:string,substantive:boolean}} Exchange */

// Blocking native replies are tool/results, late timed replies are admitted
// user/messages tagged with their call ID. Plain user messages cover a direct
// textual reply when no native result has settled the most recent call.
class QuestionReplies {
  /** @type {QuestionCall[]} */
  pending = []

  /** @param {CaptureEvent} event @returns {Exchange[]} */
  consume(event) {
    const { type, data, seq } = event
    if (type === 'tool/call' && data?.name === 'ask_user_question') {
      const input = readObject(data.arguments)
      const questions = Array.isArray(input?.questions) ? input.questions : [{ question: input?.question ?? data.question }]
      const valid = questions.slice(0, 16).flatMap(item => typeof item?.question === 'string' && item.question.trim()
        ? [{ id: item.id, text: compact(item.question) }] : [])
      if (valid.length) this.pending.push({ seq, callId: data.callId, questions: valid })
      return []
    }
    const isTool = type === 'tool/result'
    const isLate = type === 'user/message' && data?.source?.kind === 'user-question-reply'
    if (!isTool && type !== 'user/message') return []
    if (!isTool && !isLate && !isHumanMessage(event)) return []
    const callId = isTool ? data?.message?.toolCallId : data?.source?.callId
    const index = isTool || isLate ? (callId ? this.pending.findIndex(item => item.callId === callId) : -1)
      : this.pending.findLastIndex(item => !item.timedReply)
    if (index < 0) return []
    const resultText = isTool || isLate ? contentText(data?.message?.content ?? data?.content) : ''
    const parsed = readObject(resultText)
    if (isTool && (parsed?.pending === true || data?.error?.code === 'TOOL_OUTCOME_UNKNOWN')) {
      this.pending[index].timedReply = true
      return []
    }
    const [call] = this.pending.splice(index, 1)
    if (isTool && (data?.error || data?.message?.isError)) return []
    return call.questions.flatMap(question => {
      const answer = Array.isArray(parsed?.answers) && parsed.answers.find(item => item?.id === question.id)
      const answerText = answer ? compact([...(Array.isArray(answer.selected) ? answer.selected.filter(x => typeof x === 'string') : []),
        typeof answer.custom === 'string' ? answer.custom : ''].filter(Boolean).join('; '))
        : !isTool && !isLate ? captureEventText(data) : ''
      if (!answerText) return []
      const prompt = normalizeTasteText(question.text)
      return [{ seqStart: call.seq, seqEnd: seq, questionText: question.text, answerText,
        substantive: !PROCEDURAL.test(prompt) && substantive(answerText) }]
    })
  }
}

/** @param {CaptureEvent} event */
export const isHumanMessage = event => event.type === 'user/message' && (!event.data?.source || event.data.source.kind === 'user')

/** @param {CaptureEvent[]} events @param {number} afterSeq */
export function captureEvents(events, afterSeq) {
  return events.filter(event => event.seq > afterSeq && (event.delegationDepth ?? 0) < 1).sort((a, b) => a.seq - b.seq)
}

/** @param {CaptureEvent[]} events @param {{afterSeq?:number}} [options] */
export function scanCaptureSignals(events, { afterSeq = -1 } = {}) {
  const questions = new QuestionReplies()
  /** @type {CaptureSignal | null} */
  let signal = null
  /** @param {CaptureSignal} next */
  function consider(next) {
    if (!signal || next.strength === 'strong' || signal.strength !== 'strong') signal = next
  }
  let interruptedAt = -1, pushbackCount = 0, pushbackStart = -1
  for (const event of captureEvents(events, afterSeq)) {
    const { type, data, seq } = event
    if (type === 'turn/end') {
      const reason = data?.reason
      if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') interruptedAt = seq
      else interruptedAt = -1
    }
    for (const reply of questions.consume(event)) {
      if (reply.substantive) consider({ triggerKind: 'question_answer', strength: 'medium', seqStart: reply.seqStart, seqEnd: seq, highlightText: reply.answerText })
    }
    if (!isHumanMessage(event)) continue
    const text = captureEventText(data)
    if (pushbackCount >= 2 && SETTLEMENT.test(text)) {
      consider({ triggerKind: 'debate_settlement', strength: 'medium', seqStart: pushbackStart, seqEnd: seq, highlightText: text })
      pushbackCount = 0
    } else if (PUSHBACK.test(text)) {
      if (!pushbackCount) pushbackStart = seq
      pushbackCount++
    } else if (text) pushbackCount = 0
    if (EXPLICIT.test(text)) consider({ triggerKind: 'explicit_preference', strength: 'strong', seqStart: seq, seqEnd: seq, highlightText: text })
    if (interruptedAt >= 0 && substantive(text)) {
      consider({ triggerKind: 'user_interrupt_correction', strength: 'strong', seqStart: interruptedAt, seqEnd: seq, highlightText: text })
    }
    interruptedAt = -1
  }
  const retainFrom = Math.min(interruptedAt < 0 ? Infinity : interruptedAt,
    pushbackCount ? pushbackStart : Infinity, ...questions.pending.map(item => item.seq))
  return { signal, retainFrom }
}

/** @param {CaptureEvent[]} events @param {{afterSeq?:number}} [options] */
export function detectCaptureSignal(events, options) {
  return scanCaptureSignals(events, options).signal
}

/** @param {CaptureEvent[]} events */
export function captureQuestionExchanges(events) {
  const questions = new QuestionReplies()
  return events.flatMap(event => questions.consume(event))
}
