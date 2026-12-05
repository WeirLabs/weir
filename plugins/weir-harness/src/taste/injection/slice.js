import { DEFAULT_HOT_MAX_ENTRIES, DEFAULT_HOT_MAX_TOKENS, hotTasteEntries, renderBoundedTasteEntries } from './prompt.js'

const engineering = ['architecture', 'coding', 'workflow', 'general']
const design = ['ui', 'general']
const research = ['communication', 'workflow']
const categoryTags = {
  visual: design, artistry: design, writing: ['writing', 'communication', 'general'],
  deep: engineering, 'deep-plus': engineering, 'general-high': engineering, 'general-low': engineering, quick: engineering, architect: engineering,
}
const agentTags = { architect: engineering, advisor: engineering, finder: research, scholar: research }

export function renderChildTasteSlice({ entries, targetKind, targetName, maxEntries = DEFAULT_HOT_MAX_ENTRIES, maxChars = DEFAULT_HOT_MAX_TOKENS * 4 }) {
  const targets = targetKind === 'agent' ? agentTags : targetKind === 'category' ? categoryTags : {}
  if (!Object.hasOwn(targets, targetName)) return ''
  const tags = targets[targetName]
  const relevant = hotTasteEntries(entries).filter(entry => entry.categories.some(category => tags.includes(category)))
  return renderBoundedTasteEntries(relevant, {
    header: '<User_Taste_Slice>', footer: '\n</User_Taste_Slice>',
    maxEntries: tags === research ? Math.min(6, maxEntries) : maxEntries,
    maxChars: tags === research ? Math.min(960, maxChars) : maxChars,
  })
}
