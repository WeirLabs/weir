// Intent matcher — pure core, no runtime dependencies.
// Detects configured intent keywords in user prompts. Quoted and code regions
// are blanked before matching so mentioned keywords never trigger a mode.

/** Blank fenced code blocks, inline code spans, and blockquote lines. */
export function stripQuotedRegions(text) {
  // Never retry the entire suffix at each unclosed opener.
  const open = /^[ \t]*(```|~~~)/gm
  const backticks = /```[ \t]*(?=\r?\n|$)/g, tildes = /~~~[ \t]*(?=\r?\n|$)/g
  const parts = []
  let start = 0, match
  while ((match = open.exec(text))) {
    parts.push(text.slice(start, match.index))
    const close = match[1] === '```' ? backticks : tildes
    close.lastIndex = open.lastIndex
    if (!close.exec(text)) { start = text.length; break }
    start = open.lastIndex = close.lastIndex
  }
  parts.push(text.slice(start))
  return (
    parts.join('')
      // inline code spans, including an unclosed trailing span
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/`[^`\n]*$/gm, ' ')
      // blockquote lines
      .replace(/^[ \t]*>.*$/gm, '')
  )
}

/**
 * @typedef {object} IntentEntry
 * @property {string} id
 * @property {RegExp[]} patterns - compiled matchers
 * @property {boolean} oncePerSession
 * @property {string} [summary] - one-line catalog description for the semantic classifier
 * @property {RegExp[]} [suppressed] - negation/discussion matchers that also suppress semantic hits
 * @property {{ kind: 'skill-pointer', skill: string }
 *   | { kind: 'message', text: string }
 *   | { kind: 'effort', reasoningEffort: string }} injection
 */

/**
 * Validate and compile the raw intent table. Throws with the offending entry
 * id on any invalid entry (fail loud at activation, not at match time).
 * @param {unknown} raw - config.intents
 * @returns {IntentEntry[]}
 */
export function compileIntentTable(raw) {
  return prepareIntentTable(raw).map(({ matchers, suppressedMatchers, ...entry }) => {
    function compile(patterns, label) {
      try { return patterns.map(source => new RegExp(source, 'i')) }
      catch { throw new Error(`intent-gate: intent "${entry.id}" has an invalid ${label}`) }
    }
    return {
      ...entry, patterns: compile(matchers, 'matcher'),
      ...(suppressedMatchers.length ? { suppressed: compile(suppressedMatchers, 'suppressed matcher') } : {}),
    }
  })
}

// The Host only snapshots configured sources. Syntax and execution are isolated together.
export function prepareIntentTable(raw) {
  if (!Array.isArray(raw)) throw new Error('intent-gate: `intents` must be an array')
  if (raw.length > 32) throw new RangeError('too many intents')
  const seen = new Set()
  return Array.from(raw, (entry, index) => {
    const where = entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id : `index ${index}`
    if (!entry || typeof entry !== 'object') throw new Error(`intent-gate: entry ${where} must be an object`)
    if (typeof entry.id !== 'string' || entry.id.length === 0) throw new Error(`intent-gate: entry at index ${index} needs a non-empty id`)
    if (entry.id.length > 128 || entry.summary?.length > 1024) throw new RangeError('intent metadata too large')
    if (seen.has(entry.id)) throw new Error(`intent-gate: duplicate intent id "${entry.id}"`)
    seen.add(entry.id)
    if (!Array.isArray(entry.matchers) || entry.matchers.length === 0) {
      throw new Error(`intent-gate: intent "${entry.id}" needs a non-empty matchers array`)
    }
    for (const list of [entry.matchers, entry.suppressedMatchers ?? []]) {
      if (!Array.isArray(list) || list.length > 32) throw new RangeError('invalid matcher list')
      for (const source of list) {
        if (typeof source !== 'string' || !source.length || source.length > 1024) throw new RangeError('invalid matcher')
      }
    }
    const matchers = [...entry.matchers]
    const suppressedMatchers = [...(entry.suppressedMatchers ?? [])]
    const injection = entry.injection
    if (!injection || typeof injection !== 'object') {
      throw new Error(`intent-gate: intent "${entry.id}" needs an injection object`)
    }
    if (injection.text?.length > 8192 || injection.skill?.length > 256 || injection.reasoningEffort?.length > 128) throw new RangeError('oversize injection')
    if (injection.kind === 'skill-pointer') {
      if (typeof injection.skill !== 'string' || injection.skill.length === 0) {
        throw new Error(`intent-gate: intent "${entry.id}" skill-pointer needs a skill name`)
      }
    } else if (injection.kind === 'message') {
      if (typeof injection.text !== 'string' || injection.text.length === 0) {
        throw new Error(`intent-gate: intent "${entry.id}" message injection needs text`)
      }
    } else if (injection.kind === 'effort') {
      if (typeof injection.reasoningEffort !== 'string' || injection.reasoningEffort.length === 0) {
        throw new Error(`intent-gate: intent "${entry.id}" effort injection needs reasoningEffort`)
      }
    } else {
      throw new Error(`intent-gate: intent "${entry.id}" has unknown injection kind`)
    }
    return {
      id: entry.id,
      matchers, suppressedMatchers,
      oncePerSession: entry.oncePerSession !== false,
      ...(typeof entry.summary === 'string' && entry.summary.length > 0 ? { summary: entry.summary } : {}),
      injection: /** @type {IntentEntry['injection']} */ (injection.kind === 'message' ? { kind: 'message', text: injection.text }
        : injection.kind === 'skill-pointer' ? { kind: 'skill-pointer', skill: injection.skill }
          : { kind: 'effort', reasoningEffort: injection.reasoningEffort }),
    }
  })
}

/**
 * Match the intent table against already-stripped prompt text.
 * @param {string} stripped
 * @param {IntentEntry[]} intents
 * @returns {IntentEntry[]} matched intents in table order
 */
export function matchIntents(stripped, intents) {
  return intents.filter((intent) => !intentSuppressed(stripped, intent) && intent.patterns.some((pattern) => pattern.test(stripped)))
}

/** Explicit negation/discussion suppression, also applied before semantic classification. */
export function intentSuppressed(stripped, intent) {
  return Boolean(intent.suppressed?.some(pattern => pattern.test(stripped)))
}

/** Verbatim directive injected on every writing intent hit. */
export const WRITING_DIRECTIVE = `<intent-gate id="writing">
Write the deliverable as the finished product, not as a record of producing it.
- Keep the agent's thinking, implementation rationale, design reasoning, debugging narrative, and next-step plans out of the deliverable.
- Do not write explanatory UI copy — "I will", "we can", "this page shows", "here you'll find", "used to illustrate", "implemented" — unless it is genuine product help text or empty-state copy.
- Put implementation approach, verification method, limitations, and trade-offs only in the chat reply, code comments, the PR/MR description, docs, or plan files.
- Exception: include design notes, methodology, implementation walkthrough, or a work log in the deliverable only when the user explicitly asks for them.
- Unless there is a real need, a change leaves no trace: no comments, notes, markers, or any "why this changed" evidence. Code should look like it was always that way. The best change looks like no change was made — present the result, not the change itself.
</intent-gate>`

/** The default intent table (English templates; runtime content follows the session language). */
export const DEFAULT_INTENTS = [
  {
    id: 'mcp-server-setup',
    matchers: [
      '\\b(?:install|add|configure|set[ \\t]+up)\\b[^\\n.!?]{0,80}\\bmcp(?:[ \\t]+server)?\\b',
      '\\bmcp(?:[ \\t]+server)?\\b[^\\n.!?]{0,60}\\b(?:install|add|configure|set[ \\t]+up)\\b',
      '(?:安装|添加|配置)[^\\n。！？]{0,40}mcp(?:服务器)?',
      'mcp(?:服务器)?[^\\n。！？]{0,40}(?:安装|添加|配置)',
    ],
    suppressedMatchers: [
      '\\b(?:do[ \\t]+not|don[\'’]t|never|should[ \\t]+not|shouldn[\'’]t)\\b[^\\n.!?]{0,40}\\b(?:install|add|configure|set[ \\t]+up)\\b[^\\n.!?]{0,80}\\bmcp\\b',
      '(?:不要|不用|别|请勿|禁止)[^\\n。！？]{0,30}(?:安装|添加|配置)[^\\n。！？]{0,40}mcp',
      '(?:^|\\n)[ \\t]*(?:what|why|explain|discuss|describe|tell[ \\t]+me[ \\t]+about)\\b[^\\n]{0,100}\\bmcp\\b',
      '\\b(?:explain|discuss|describe)\\b[^\\n.!?]{0,80}\\b(?:install|add|configure|set[ \\t]+up)\\b[^\\n.!?]{0,80}\\bmcp\\b',
      '(?:^|\\n)[ \\t]*(?:什么是|解释|讨论|介绍|说明)[^\\n。！？]{0,80}mcp',
    ],
    summary: 'install, add, or configure a new MCP server; not for calling or troubleshooting an existing MCP tool or general MCP discussion',
    injection: { kind: 'skill-pointer', skill: 'mcp-server-setup' },
  },
  {
    id: 'deep-work',
    matchers: ['\\bdeep[- ]?work\\b', '深度工作', '深度作业'],
    injection: { kind: 'skill-pointer', skill: 'deep-work' },
  },
  {
    id: 'research',
    matchers: ['\\bdeep research\\b', '\\bresearch\\b', '深度调研', '调研'],
    injection: { kind: 'skill-pointer', skill: 'research' },
  },
  {
    id: 'review',
    matchers: ['\\breview[- ]?work\\b', '\\bcode review\\b', '验收', '审查'],
    injection: { kind: 'skill-pointer', skill: 'review-work' },
  },
  {
    id: 'debug',
    matchers: ['\\bdebug\\b', '\\bdebugging\\b', '调试', '排查'],
    injection: { kind: 'skill-pointer', skill: 'debugging' },
  },
  {
    id: 'writing',
    matchers: [
      '\\bwrite (?:a |an |the |some )?(?:[a-z][\\w-]* )?(?:doc|docs|document|documents|documentation|readme|guide|manual|report|spec)\\b',
      '\\b(?:draft|compose|author|produce|prepare|rewrite|revise|update|polish) (?:a |an |the |some )?(?:[a-z][\\w-]* )?(?:doc|docs|document|documentation|readme|guide|manual|report)\\b',
      '\\bwrite[- ]?up\\b',
      '\\bdocument (?:the|this|these|a|an)\\b',
      '(?:写|撰写|编写|起草|整理成|写成|润色|补全|更新)[^\\n]{0,8}(?:文档|说明|报告|指南|手册|教程|文案)',
      '(?:写|撰写|编写|起草|润色|补全|更新)[^\\n]{0,8}readme',
      '文档(?:撰写|编写|写作|润色|补全|更新)',
    ],
    oncePerSession: false,
    summary: 'author a documentation-style deliverable (docs, README, guide, report) as the finished result',
    injection: { kind: 'message', text: WRITING_DIRECTIVE },
  },
  {
    id: 'think',
    matchers: ['\\bthink hard\\b', '\\bultrathink\\b', '深思熟虑'],
    oncePerSession: false,
    injection: { kind: 'effort', reasoningEffort: 'high' },
  },
]

/** The full-payload notice injected on the first hit of a skill-pointer intent. */
export function renderSkillPointer(intent) {
  return `<intent-gate id="${intent.id}">
The user's request matched the "${intent.id}" intent. Load and follow the "${intent.injection.skill}" skill NOW via the skill tool (skill(name="${intent.injection.skill}")) and treat its contract as binding for this task. This notice appears once per session; the mode stays armed until the task completes.
</intent-gate>`
}

/** The short reminder injected on repeat hits of an armed intent. */
export function renderReminder(intent) {
  return `<intent-gate id="${intent.id}">The "${intent.id}" intent is already armed for this session; its contract still applies.</intent-gate>`
}
