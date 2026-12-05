const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g
const WORD = /[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{N}\p{M}]*/gu

/**
 * @param {{questions?:readonly {question:string}[],proposedAnswers?:readonly {selected:string[],custom?:string}[],rationale?:string,citedEntries?:readonly {prefer:string}[],minMs?:number,maxMs?:number}} [input]
 */
export function computeGraceDurationMs({ questions = [], proposedAnswers = [], rationale, citedEntries = [], minMs = 3000, maxMs = 10000 } = {}) {
  const max = Math.max(0, Number.isFinite(maxMs) ? Math.floor(maxMs) : 10000)
  const min = Math.min(max, Math.max(0, Number.isFinite(minMs) ? Math.floor(minMs) : 3000))
  const visible = [
    ...questions.map(item => item.question), ...proposedAnswers.flatMap(item => [...item.selected, item.custom]),
    rationale, ...citedEntries.map(entry => entry.prefer),
  ].join(' ')
  const length = (visible.match(CJK)?.length ?? 0) + 1.5 * (visible.replace(CJK, ' ').match(WORD)?.length ?? 0)
  return Math.min(max, min + Math.ceil(length / 30) * 500)
}
