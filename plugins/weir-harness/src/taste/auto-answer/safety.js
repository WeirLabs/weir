// Match explicit operations, not generic edit verbs used in design discussions.
const HIGH_RISK = /\b(?:force[\s-]*push|git\s+push\b[^\r\n;]*?(?:\s--force(?:-with-lease)?\b|\s-f\b)|git\s+reset\s+--hard|drop\s+(?:table|database|schema)|rm\s+-rf|production\s+deploy|deploy\s+to\s+prod(?:uction)?|(?:npm|pnpm|yarn)\s+publish|publish\s+to\s+(?:npm|registry|pypi|crates)|send\s+(?:this\s+)?externally|grant\s+(?:permission|access)|credentials?|api[\s_-]?key|secret\s+token|irreversible)\b|不可逆|强制推送|删库|生产部署|公开发布|对外发送|凭据|提权|授予权限/i

/**
 * @param {{questions?: readonly {intent?:{kind:string},question?:string,header?:string,detail?:string,options?:readonly {label:string,description?:string}[]}[]}} request
 * @returns {{excluded:false} | {excluded:true,reason:'approval'|'plan-review'|'high-risk'}}
 */
export function isSafetyExcluded(request) {
  const questions = request?.questions ?? []
  if (questions.some(question => question.intent?.kind === 'approval')) return { excluded: true, reason: 'approval' }
  if (questions.some(question => question.intent?.kind === 'plan-review')) return { excluded: true, reason: 'plan-review' }
  for (const { question, header, detail, options } of questions) {
    if ([question, header, detail, ...(options ?? []).flatMap(option => [option.label, option.description])]
      .some(text => typeof text === 'string' && HIGH_RISK.test(text))) return { excluded: true, reason: 'high-risk' }
  }
  return { excluded: false }
}
