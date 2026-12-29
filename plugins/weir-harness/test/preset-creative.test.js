import { describe, expect, it } from './helpers.js'
import { readFileSync } from 'node:fs'

// Creative-preset guard (weir-creative-preset change): the bundle patch
// declares a second preset `weir-creative` ("Weir 创造模式") that mirrors
// the full `weir` composition and adds exactly four creative deltas
// (creative-guide prompt section, tool-cordis, plugin-manager enabled under a
// profile context, Cordis development skills via customSkillDirs +
// baselineScopes). Text scan like preset-realms.test.js (the patch has !!js
// tags); it pins the fused rows AND the row-level sync between the two
// presets so future edits to the `weir` composition cannot silently drift
// from its creative copy.

const PATCH = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

/** The text block of one `- id: <rowId>` entry at the insert-list top level
 * (from its `- id:` line to the next sibling at the same indentation). */
function presetBlock(rowId) {
  const lines = PATCH.split('\n')
  const start = lines.findIndex((line) => line.trim() === `- id: ${rowId}`)
  if (start < 0) return undefined
  const indent = lines[start].search(/\S/)
  let end = start + 1
  while (end < lines.length && !(lines[end].search(/\S/) === indent && lines[end].trim().startsWith('- id:'))) end++
  return lines.slice(start, end).join('\n')
}

/** Ordered plugin rows, including nested groups (skip the declaration row). */
function pluginRowIds(block) {
  const plugins = block.slice(block.indexOf('plugins:'))
  return [...plugins.matchAll(/^\s*- id: (\S+)$/gm)].map(match => match[1])
}

const weir = presetBlock('preset-weir')
const creative = presetBlock('preset-weir-creative')

describe('weir-creative preset declaration', () => {
  it('both preset rows exist with distinct ids, names and orders', () => {
    expect(weir, 'preset-weir row missing').toBeTruthy()
    expect(creative, 'preset-weir-creative row missing').toBeTruthy()
    expect(creative).toContain('id: weir-creative')
    expect(creative).toContain('name: Weir 创造模式')
    expect(creative).toContain('order: 6')
    expect(weir).not.toContain('id: weir-creative')
  })

  it('disables automatic transcript quotes in both presets and the integration mirror', () => {
    const mirror = readFileSync(new URL('../../weir-test-harness/cordis.patch.yml', import.meta.url), 'utf8')
    for (const block of [weir, creative, mirror]) {
      expect(block).toMatch(/name: '@deepseek-ai\/dsh-compaction-basic'\s+config:\s+quoteTokens: 0$/m)
    }
  })

  for (const [id, block] of [['weir', weir], ['weir-creative', creative]]) {
    it(`${id} has one task-spawn entry and preserves child controls`, () => {
      const ids = pluginRowIds(block)
      for (const removed of ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-list-agents', 'workflow-ptc', 'tool-workflow', 'tool-ralph']) {
        expect(ids, `${id} must not mount ${removed}`).not.toContain(removed)
      }
      expect(block).not.toContain('workflowEngine:')
      expect(block).not.toContain('@deepseek-ai/dsh-tool-subagent-control/list-agents')
      for (const retained of ['delegate', 'tool-subagent-control']) {
        expect(ids, `${id} must retain ${retained}`).toContain(retained)
      }
      expect(block).not.toContain('@deepseek-ai/dsh-tool-ralph')
    })

    it(`${id} keeps the DSH 0.2.2 observation and pull-only policies explicit`, () => {
      expect(pluginRowIds(block)).toContain('fs-observation-policy')
      expect(block).toContain("name: '@deepseek-ai/dsh-fs-observation-policy'")
      expect(block).toContain('inlineOutputBytes: 0')
    })
  }

  it('creative delta 1: tool-cordis row is present', () => {
    expect(creative).toContain("- id: tool-cordis")
    expect(creative).toContain("name: '@deepseek-ai/dsh-tool-cordis'")
    expect(weir).not.toContain('tool-cordis')
  })

  it('creative delta 2: plugin-manager uses the creative-mode enablement expression', () => {
    expect(creative).toContain(`disabled: !!js "!ctx.get('profileContext')"`)
    expect(weir).toContain('disabled: true')
    expect(weir).not.toContain(`!!js "!ctx.get('profileContext')"`)
  })

  it('creative delta 3: skill-selection mounts the Cordis development skills and admits them to the baseline', () => {
    expect(creative).toContain('customSkillDirs:')
    expect(creative).toContain(`resolve('@deepseek-ai/dsh-agent-preset/package.json')`)
    // Fail-safe fallback: an unresolvable package degrades to a nonexistent
    // path, never to a profile-load failure.
    expect(creative).toContain('catch')
    expect(creative).toContain('baselineScopes:')
    expect(creative).toContain('- custom')
    expect(weir).not.toContain('baselineScopes')
    expect(weir).not.toContain('customSkillDirs')
  })

  it('the two presets share the same row sequence except the creative-only insertions', () => {
    const shared = pluginRowIds(weir)
    const mirrored = pluginRowIds(creative).filter((id) => id !== 'tool-cordis' && id !== 'creative-guide')
    expect(shared).toContain('delegate')
    expect(mirrored).toEqual(shared)
  })

  it('the creative-guide section row is creative-only', () => {
    expect(creative).toContain('- id: creative-guide')
    expect(creative).toContain("name: 'weir-harness/creative-guide'")
    expect(weir).not.toContain('creative-guide')
  })

  it('the shared groups keep identical isolate tables', () => {
    // The retired weirEditLock service is deliberately absent: the edit-lock
    // rebuild (design D11) replaced the provider row with `weir-harness/file-lease`,
    // which publishes no service — a surviving isolate entry on either side
    // would declare a realm for a service nobody provides.
    for (const service of ['weirMcpGate', 'weirMcpManager', 'planMode', 'compaction', 'toolResultPruner', 'weirWorktreeLanes', 'weirBlackboard']) {
      const marker = `${service}: true`
      expect(creative.includes(marker), `creative lost isolated service ${service}`).toBe(weir.includes(marker))
    }
  })
})
