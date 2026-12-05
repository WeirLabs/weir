import { captureEvents, captureEventText, captureQuestionExchanges, isHumanMessage } from './triggers.js'
import { normalizeTasteText, redactLocalPaths } from '../store/contracts.js'

const stopWords = new Set('about after also always and are can could from have here just like now only over please prefer should stop than that the then there these this use using want was were what when where which will with would you your'.split(' '))

/** @param {string} text */
export function captureKeywords(text) {
  const normalized = normalizeTasteText(text)
  const tokens = normalized.match(/\p{Script=Han}+|[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []
  /** @type {Set<string>} */
  const terms = new Set()
  for (const token of tokens) {
    if (/^\p{Script=Han}+$/u.test(token)) {
      for (let i = 0; i < token.length - 1 && terms.size < 24; i++) terms.add(token.slice(i, i + 2))
    } else if (token.length >= 3 && !stopWords.has(token)) terms.add(token.slice(0, 32))
    if (terms.size >= 24) break
  }
  return [...terms].join(' ')
}

/**
 * Project only human inputs, brief model prose and native question exchanges.
 * @param {import('./triggers.js').CaptureEvent[]} events
 * @param {{afterSeq?:number,maxChars?:number}} [options]
 */
export function buildCaptureWindow(events, { afterSeq = -1, maxChars = 12_000 } = {}) {
  const local = captureEvents(events, afterSeq)
  const exchanges = captureQuestionExchanges(local)
  /** @type {Map<number, typeof exchanges>} */
  const bySeq = new Map()
  for (const exchange of exchanges) {
    const group = bySeq.get(exchange.seqEnd)
    if (group) group.push(exchange)
    else bySeq.set(exchange.seqEnd, [exchange])
  }
  const parts = []
  for (const event of local) {
    const replies = bySeq.get(event.seq) ?? []
    if (replies.length) {
      for (const reply of replies) parts.push(`Question: ${reply.questionText.slice(0, 600)}\nUser answer: ${reply.answerText.slice(0, 1200)}`)
    } else if (isHumanMessage(event)) {
      const text = captureEventText(event.data)
      if (text) parts.push(`User: ${text.slice(-12_000)}`)
    } else if (event.type === 'assistant/message') {
      const text = captureEventText(event.data)
      if (text) parts.push(`Assistant: ${text.slice(0, 600)}`)
    }
  }
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.min(12_000, Math.floor(maxChars))) : 12_000
  const projected = redactLocalPaths(parts.join('\n'))
  // Keep the 12k character cap but use a conservative weight for non-ASCII
  // (especially unspaced CJK), rather than assuming English's 4 chars/token.
  let start = projected.length, weight = 0
  while (start > 0 && projected.length - start < budget) {
    weight += projected.charCodeAt(start - 1) <= 127 ? 1 : 4
    if (weight > budget) break
    start--
  }
  const windowText = projected.slice(start).replace(/^[\uDC00-\uDFFF]/, '')
  const newest = windowText.split('\n').reverse()
  const userFirst = [...newest.filter(line => line.startsWith('User')), ...newest].join(' ')
  return { windowText, keywords: captureKeywords(userFirst.replace(/\b(?:User(?: answer)?|Assistant|Question): /g, '')) }
}
