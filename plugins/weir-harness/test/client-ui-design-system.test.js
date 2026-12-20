// Design-system contract: the client half may only use tokens that exist in the
// installed host, may not spell colours or radii inline, and may not hide typos
// behind var() fallbacks. Keep this list in sync with a deliberate token change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

const LIB = new URL('../lib/', import.meta.url)
const files = readdirSync(LIB).filter(name => /^client.*\.js$/.test(name)).sort()

test('shared styles no longer reserve space for custom modes', () => {
  const source = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.doesNotMatch(source, /weir-mode-|weir-capability-skill-row/)
})

// Every name below exists in the installed app's token set (476 names extracted
// from app.asar). A new surface must add its token here and prove it exists.
const ALLOWED_TOKENS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-bg-module-platform',
  '--dsw-alias-card-fill',
  '--dsw-alias-card-fill-hover',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-selected',
  '--dsw-alias-button-elevated-fill',
  '--dsw-alias-button-info-hover',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-button-primary-hover',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-hover-danger',
  '--dsw-alias-label-deep-diving',
  '--dsw-alias-label-on-color',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-link',
  '--dsw-alias-separator-primary',
  '--dsw-alias-settings-card-fill',
  '--dsw-alias-settings-card-stroke',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-label',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-business-tertiary',
  '--dsw-alias-state-done-primary',
  '--dsw-alias-state-success-tertiary',
  '--dsw-alias-state-warn-tertiary',
  '--dsw-alias-toast-bg',
  '--dsw-alias-toast-label',
  '--dsw-elevation-panel',
  '--dsw-elevation-prominent',
  '--dsw-elevation-soft',
  '--dsw-font-base-16-font-size',
  '--dsw-font-base-16-line-height',
  '--dsw-font-xxxs-11-font-size',
  '--dsw-font-l-20-font-size',
  '--dsw-font-m-18-font-size',
  '--dsw-font-m-18-line-height',
  '--dsw-font-markdown-code-block-font-family',
  '--dsw-font-mono',
  '--dsw-font-s-14-font-size',
  '--dsw-font-s-14-line-height',
  '--dsw-font-xl-24-font-size',
  '--dsw-font-xl-24-line-height',
  '--dsw-font-xs-13-font-size',
  '--dsw-font-xs-13-line-height',
  '--dsw-font-xxs-12-font-size',
  '--dsw-font-xxs-12-line-height',
  '--dsw-radius-lg',
  '--dsw-radius-md',
  '--dsw-radius-panel',
  '--dsw-radius-sm',
  '--dsw-radius-xl',
  '--dsw-radius-xs',
  '--dsw-font-xxxs-11-line-height',
  '--dsw-shadow-lv3',
  '--dsw-specific-input-major',
  '--dsw-specific-selector',
])

// The only colour literal the design system allows: the theme-independent modal
// scrim required by the official overlay rule.
const ALLOWED_COLOUR_LITERALS = new Set(['rgba(0, 0, 0, .32)'])

function eachFile (assertion) {
  for (const name of files) {
    const source = readFileSync(new URL(name, LIB), 'utf8')
    assertion(name, source)
  }
}

test('design system: only verified --dsw-* tokens are referenced', () => {
  const unknown = []
  eachFile((name, source) => {
    for (const match of source.matchAll(/--dsw-[a-z0-9-]+/g)) {
      if (!ALLOWED_TOKENS.has(match[0])) unknown.push(`${name}: ${match[0]}`)
    }
  })
  assert.deepEqual(unknown, [], `unknown tokens:\n${unknown.join('\n')}`)
})

test('design system: no colour literals outside the modal scrim', () => {
  const literals = []
  eachFile((name, source) => {
    for (const match of source.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) literals.push(`${name}: ${match[0]}`)
    for (const match of source.matchAll(/rgba?\([^)]*\)/g)) {
      if (!ALLOWED_COLOUR_LITERALS.has(match[0])) literals.push(`${name}: ${match[0]}`)
    }
    for (const match of source.matchAll(/--dsw-static-[a-z0-9-]+/g)) literals.push(`${name}: ${match[0]}`)
  })
  assert.deepEqual(literals, [], `colour literals:\n${literals.join('\n')}`)
})

test('design system: var() fallbacks never mask a token typo', () => {
  const fallbacks = []
  eachFile((name, source) => {
    for (const match of source.matchAll(/var\(--dsw-[a-z0-9-]+,/g)) fallbacks.push(`${name}: ${match[0]}`)
  })
  assert.deepEqual(fallbacks, [], `fallbacks:\n${fallbacks.join('\n')}`)
})

test('design system: neutral borders are hairlines', () => {
  const thick = []
  eachFile((name, source) => {
    for (const match of source.matchAll(/1px solid var\(--dsw-alias-border-[a-z0-9]+\)/g)) thick.push(`${name}: ${match[0]}`)
    for (const match of source.matchAll(/1px solid \$\{BORDER\w*\}/g)) thick.push(`${name}: ${match[0]}`)
  })
  assert.deepEqual(thick, [], `non-hairline borders:\n${thick.join('\n')}`)
})

test('design system: radii come from the shared scale', () => {
  const offScale = []
  eachFile((name, source) => {
    for (const match of source.matchAll(/borderRadius: "\d+px"/g)) offScale.push(`${name}: ${match[0]}`)
    for (const match of source.matchAll(/border-radius: \d+px/g)) offScale.push(`${name}: ${match[0]}`)
  })
  assert.deepEqual(offScale, [], `off-scale radii:\n${offScale.join('\n')}`)
})

// Token wiring contract for the verified DSH 0.2.2-rc.5 theme, not OS QA:
// the old menu token has a Darwin override; these semantic fills do not.
test('design system: filled selectors and elevated content use opaque tokens without platform branching', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  const rule = selector => css.match(new RegExp(`^${selector} \\{([^}]*)\\}`, 'm'))?.[1] ?? ''
  const trigger = rule(String.raw`\.weir-ui-picker-trigger`)
  assert.match(trigger, /background: var\(--dsw-specific-input-major\)/)
  assert.match(trigger, /min-height: 32px/)
  assert.match(trigger, /border: 0\.5px solid/)
  assert.match(trigger, /border-radius: var\(--dsw-radius-md\)/)
  assert.match(css, /\.weir-ui-picker-trigger:focus-visible[^}]+outline: 2px solid/)
  const menu = rule(String.raw`\.weir-ui-menu`)
  assert.match(menu, /padding: 4px;.*border-radius: var\(--dsw-radius-lg\)/)
  assert.match(css, /\.weir-ui-menu:popover-open[^}]+display: flex; flex-direction: column/)
  assert.match(css, /\.weir-ui-menu > \* \{ flex: 0 0 auto/)
  for (const panel of [menu, rule(String.raw`\.weir-ui-overlay`)]) {
    assert.match(panel, /background: var\(--dsw-alias-bg-layer-2\)/)
    assert.match(panel, /border: 0;/)
    assert.match(panel, /box-shadow: var\(--dsw-elevation-panel\)/)
    assert.doesNotMatch(panel, /opacity:/)
  }
  assert.match(rule(String.raw`\.weir-ui-dialog::backdrop`), /background: rgba\(0, 0, 0, \.32\)/)
  assert.match(rule(String.raw`\.weir-ui-menu::backdrop`), /background: transparent/)
  assert.doesNotMatch(css, /data-platform|overrideTokens|^\s*--dsw-[\w-]+\s*:/m)
  eachFile((name, source) => assert.doesNotMatch(source, /--dsw-specific-menu|backdrop-?filter/i, name))
})

test('design system: taste scrolling stacks obey S50 flex-column + non-shrinking children and segmented control contract', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-ui-record-list, \.weir-ui-record-detail-pane \{[^}]*display: flex; flex-direction: column/)
  assert.match(css, /\.weir-ui-record-list > \*, \.weir-ui-record-detail-pane > \* \{ flex: 0 0 auto/)
  for (const name of ['view-scroll', 'notice-list', 'decay-strip']) {
    assert.match(css, new RegExp(`\\.weir-taste-${name} \\{[^}]*display: flex; flex-direction: column[^}]*overflow-y: auto`))
    assert.ok(css.includes(`.weir-taste-${name} > * { flex: 0 0 auto; }`))
  }
  assert.match(css, /\.weir-ui-segmented \{[^}]*background: var\(--dsw-alias-bg-module-platform\)/)
  assert.match(css, /\.weir-ui-segmented-option\[aria-checked="true"\]/)
  assert.match(css, /\.weir-taste-sync-dialog \{/)
})

test('design system: session rows preserve native scroll and visible focus', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.doesNotMatch(css, /weir-status-(popover|dock|child-list)/)
  assert.doesNotMatch(css, /\[data-weir-row\] button:focus-visible/)
  assert.match(css, /button\.weir-panel-warning:focus-visible \{ outline:/)
  assert.match(css, /\[data-row-part="trailing"\] \{ pointer-events: none/)
  assert.doesNotMatch(css, /weir-panel-detail[^}]*overflow-y/)
})

test('warnings use slot width and wrap the dock only around intact entries', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\[data-composer-dock\]:has\(\[data-weir-warning="dock"\]\) \{[^}]*flex-wrap: wrap;[^}]*container-type: inline-size/)
  assert.match(css, /\.weir-panel-warning \{ flex: none; white-space: nowrap/)
  assert.match(css, /data-conversation-header-corner[^{}]+:has\(\[data-weir-warning="header"\]\) \{ flex-wrap: wrap/)
  assert.match(css, /@container \(width < [^)]+\) \{[^@]+display: contents;[^@]+\[data-weir-warning="header"\] \{[^}]*order: 1; flex-basis: calc\(100%/)
  assert.doesNotMatch(css, /\.weir-panel-warning[^{]*\{[^}]*(ellipsis|overflow: hidden|\dvw)/)
})

test('design system: masking details scroll in a non-shrinking flex column', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-masking-list \{[^}]*display: flex; flex-direction: column;[^}]*overflow-y: auto/)
  assert.match(css, /\.weir-masking-list > \* \{ flex: 0 0 auto/)
  eachFile((name, source) => {
    if (name !== 'client.weir-ui.js') assert.doesNotMatch(source, /\.weir-masking-[\w-]+\s*\{/)
  })
})

test('routing lets actions wrap and keeps long selections shrinkable with visible focus', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-route-rung \{[^}]*flex-wrap: wrap/)
  assert.match(css, /\.weir-route-actions[^{}]*\{[^}]*justify-content: flex-end/)
  assert.match(css, /\.weir-route-selection \{[^}]*min-width: 0/)
  assert.match(css, /\.weir-route-fields input:focus-visible \{[^}]*outline:/)
  assert.match(css, /\.weir-ui-picker-trigger[^{}]*\{[^}]*flex-wrap: wrap/)
})

test('Taste keeps rounded tabs selected on ghost hover and focused independently of selection', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-ui-primary-nav \{[^}]*flex-wrap: wrap[^}]*padding: 4px[^}]*background: var\(--dsw-alias-bg-layer-1\)/)
  assert.match(css, /\.weir-taste-nav-bar \.weir-ui-primary-nav \{[^}]*border-radius: var\(--dsw-radius-lg\)/)
  assert.match(css, /\.weir-taste-nav-bar \.weir-ui-primary-nav \.weir-ui-button \{[^}]*border-radius: var\(--dsw-radius-md\)/)
  const selected = css.match(/\.weir-taste-nav-bar \.weir-ui-primary-nav \.weir-ui-button\[aria-pressed="true"\] \{[^}]+/)
  assert.match(selected[0], /background: color-mix\([^}]*state-business-primary[^}]*label-primary[^}]*font-weight: 600/)
  assert.doesNotMatch(selected[0], /box-shadow|outline: none/)
  // Equal specificity: the pressed rule must win by source order.
  const hover = css.indexOf('.weir-ui-button[data-variant="ghost"]:hover:not(:disabled)')
  assert.ok(hover >= 0 && selected.index > hover)
  assert.match(css, /\.weir-ui-button:focus-visible,[^{]+\{ outline: 2px solid/)
  assert.match(css, /\.weir-taste-nav-bar \.weir-ui-button:focus-visible \{ outline-offset: 1px;/)
})

test('Taste limits slim scrollbar paint to its scrollports outside forced colors', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  const block = css.match(/@media \(forced-colors: none\) \{\s*\.weir-taste-page,\s*\.weir-taste-page :is\([^)]+\) \{.*?\n\}/s)[0]
  assert.match(block, /:is\(\.weir-ui-record-list, \.weir-ui-record-detail-pane, \.weir-taste-view-scroll, \.weir-taste-notice-list, \.weir-taste-decay-strip\)/)
  assert.doesNotMatch(css.replace(block, ''), /::-webkit-scrollbar/)
  assert.doesNotMatch(block, /overflow|scrollbar-(?:color|width)|display:/)
  const bar = '&::-webkit-scrollbar { width: 12px; height: 12px; }'
  assert.ok(block.includes(bar))
  assert.doesNotMatch(block.replace(bar, ''), /(?:\s|\{)(?:width|height)\s*:/)
  assert.match(block, /&::-webkit-scrollbar-track \{ background: transparent;/)
  assert.match(block, /&:not\(\.weir-taste-notice-list\)::-webkit-scrollbar-track \{ margin-block: 2px;/)
  assert.match(block, /&::-webkit-scrollbar-thumb \{[^}]*border: 4px solid transparent;[^}]*border-radius:[^}]*background-clip: padding-box;/)
  const paint = [...block.matchAll(/&::-webkit-scrollbar-thumb(?: \{\s*border|:(?:hover|active) \{\s*border-width): (\d+)px/g)]
    .map(match => 12 - 2 * Number(match[1]))
  assert.ok(paint[0] < 5, 'idle thumb must be slimmer than the DSH default')
  assert.deepEqual(paint, [4, 6, 6])
  const tones = [...block.matchAll(/&::-webkit-scrollbar-thumb(:hover|:active)? \{[^}]*color-mix\(in srgb, var\(--dsw-alias-label-primary\) (\d+)%, transparent\)/g)]
  assert.deepEqual(tones.map(match => match[1]), [undefined, ':hover', ':active'])
  const [rest, hover, active] = tones.map(match => Number(match[2]))
  assert.ok(rest > 0 && rest < hover && hover < active)
})
test('Taste meter keeps name and count intact and lets only the track shrink', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-taste-capacity-label \{[^}]*white-space: nowrap/)
  assert.doesNotMatch(css, /\.weir-taste-capacity-label \{[^}]*overflow-wrap: anywhere/)
  assert.match(css, /\.weir-taste-capacity-label \{[^}]*flex: none/)
  assert.match(css, /\.weir-taste-capacity-ratio \{[^}]*flex: none[^}]*white-space: nowrap/)
  assert.match(css, /\.weir-taste-capacity-track \{[^}]*flex: 0 1 auto; width: 68px; min-width: 0/)
  assert.match(css, /\.weir-taste-nav-bar \{[^}]*flex-wrap: wrap[^}]*container-type: inline-size/)
  assert.match(css, /@container \(max-width: 180px\) \{[^@]*\.weir-taste-capacity-label svg \{ display: none/)
})
test('Taste cards reserve the footer, not the title, for actions and separate reading from evidence', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-taste-layout \.weir-ui-record-list \{ gap: 8px;[^}]*container-type: inline-size/)
  assert.match(css, /\.weir-taste-result \{[^}]*bg-layer-1[^}]*border-radius: var\(--dsw-radius-lg\)/)
  assert.match(css, /\.weir-taste-result\[data-selected="true"\] \{ background: color-mix\([^}]*state-business-primary\) 8%/)
  assert.match(css, /\.weir-taste-row \{[^}]*width: 100%/)
  assert.match(css, /\.weir-taste-row-title \{[^}]*--weir-font-body-size[^}]*--weir-font-body-line[^}]*font-weight: 500/)
  assert.match(css, /\[aria-pressed="true"\] \.weir-taste-row-title \{ font-weight: 600/)
  assert.match(css, /\.weir-taste-row-when \{ padding-inline-end: 76px; min-height: 36px/)
  assert.match(css, /\.weir-taste-row-when \.weir-taste-trial-mark \{[^}]*state-warn-primary/)
  assert.match(css, /@container \(max-width: 240px\) \{\s*\.weir-taste-result > \.weir-ui-actions \{ position: static;[^@]*\.weir-taste-row-when \{ padding-inline-end: 0/)
  assert.doesNotMatch(css, /\.weir-taste-lead/)
  assert.match(css, /\.weir-taste-context-heading \{[^}]*--weir-font-body-size[^}]*--weir-font-body-line[^}]*scroll-margin-top:/)
  assert.match(css, /\.weir-taste-reading \{ gap: var\(--weir-gap-sm\); \}/)
  assert.match(css, /\.weir-taste-reading > \.weir-taste-read-field \+ \.weir-taste-read-field \{\s*border-block-start: 0\.5px solid var\(--dsw-alias-border-l2\);\s*padding-block-start: var\(--weir-gap-sm\);\s*\}/)
  assert.match(css, /\.weir-taste-read-field \{ display: flex; flex-direction: column; gap: 4px;[^}]*margin: 0/)
  assert.match(css, /\.weir-taste-read-field > :last-child \{ margin: 0; white-space: pre-wrap/)
  assert.match(css, /\.weir-taste-read-label \{[^}]*--weir-font-small-size[^}]*--weir-font-small-line/)
  assert.match(css, /\[data-read-field="prefer"\] > \.weir-taste-read-label \{[^}]*--dsw-alias-state-business-primary/)
  assert.doesNotMatch(css, /\.weir-taste-read-field[^{]*\{[^}]*(?:padding|border|background|grid-template-columns):/)
  assert.match(css, /\.weir-taste-prefer-heading \{[^}]*--weir-font-section-size[^}]*--weir-font-section-line[^}]*overflow-wrap: anywhere/)
  assert.match(css, /\.weir-taste-sources-box blockquote \{[^}]*label-secondary[^}]*--weir-font-caption-size/)
  assert.doesNotMatch(css, /\.weir-taste-capacity \{[^}]*flex-wrap: wrap/)
})

test('Taste draws boundaries around complete records, not answers or nested revision readings', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  const surface = css.match(/\.weir-taste-page :is\(\.weir-taste-history-record, \.weir-taste-inactive-row, \.weir-taste-decay-item, \.weir-taste-reading\[data-snapshot="false"\]\) \{([^}]*)\}/)?.[1]
  assert.ok(surface)
  assert.match(surface, /padding: 16px; border: 0\.5px solid var\(--dsw-alias-border-l2\)/)
  assert.match(surface, /border-radius: var\(--dsw-radius-xl\); background: var\(--dsw-alias-bg-layer-1\)/)
  assert.match(css, /\.weir-taste-view-scroll \{[^}]*gap: 14px/)
  assert.match(css, /\.weir-taste-view-scroll \.weir-ui-section \{[^}]*gap: 14px/)
  assert.match(css, /\.weir-taste-decay-list \{[^}]*gap: 14px/)
  assert.match(css, /\.weir-taste-history-answer \{ display: flex; flex-direction: column; gap: 4px/)
  assert.doesNotMatch(css, /\.weir-taste-history-answer[^{]*\{[^}]*(?:space-between|background|border:)/)
  assert.match(css, /\[data-applied="true"\] \.weir-taste-history-answer-label \{ color: var\(--dsw-alias-state-success-primary\)/)
  assert.match(css, /\.weir-taste-history-record :is\([^)]*\.weir-ui-feedback-editor[^)]*\) \{ grid-template-columns: minmax\(0, 1fr\)/)
})

test('Taste bounds each scrollable notice and separates only adjacent exceptions', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-taste-notice-list \{[^}]*max-height: 150px; overflow-y: auto;[^}]*overflow-wrap: anywhere/)
  assert.match(css, /\.weir-taste-notice-list > \* \{ flex: 0 0 auto;/)
  assert.match(css, /\.weir-taste-notice-list > \.weir-taste-banner-row \{ padding: 10px; border: 0\.5px solid var\(--dsw-alias-border-l2\);[^}]*background: var\(--dsw-alias-bg-layer-1\)/)
  assert.match(css, /\.weir-taste-notice-list\) :is\(button, [^)]+\) \{[^}]*min-width: 0; white-space: normal; overflow-wrap: anywhere/)
  assert.match(css, /\[data-compact="true"\] :is\([^)]+\.weir-taste-notice-list\) \{[^}]*overflow: visible; max-height: none/)
  assert.match(css, /\.weir-taste-text-list \{ padding: 0; list-style: none;/)
  assert.match(css, /\.weir-taste-text-list > li \+ li \{ border-top: 0\.5px solid var\(--dsw-alias-border-l2\); padding-top: 6px;/)
})
test('Taste tuples share a label column only on the management page and stack in compact mode', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  // The conversation grace card uses a standalone tuple row for its rationale.
  assert.match(css, /^\.weir-taste-tuple-row \{[^}]*grid-template-columns: minmax\(0, 24%\) minmax\(0, 1fr\); gap: 8px;/m)
  assert.match(css, /^\.weir-taste-page \.weir-taste-tuple \{ grid-template-columns: fit-content\(9em\) minmax\(0, 1fr\); column-gap: 12px;/m)
  assert.match(css, /^\.weir-taste-page \.weir-taste-tuple > \.weir-taste-tuple-row \{ grid-column: 1 \/ -1; grid-template-columns: subgrid;/m)
  assert.match(css, /\.weir-taste-page\[data-compact="true"\] :is\([^)]*\.weir-taste-tuple, \.weir-taste-tuple-row[,)] [^{]*\{ grid-template-columns: minmax\(0, 1fr\);/)
})

test('Taste separates current row from pin and hands short and compact scrolling back to the page', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  assert.match(css, /\.weir-taste-layout \{[^}]*grid-template-columns: 38% minmax\(0, 1fr\)/)
  assert.match(css, /\.weir-taste-result\[data-selected="true"\] \{[^}]*box-shadow: inset/)
  assert.doesNotMatch(css, /\.weir-taste-row\[data-tier="hot"\] \{[^}]*box-shadow/)
  assert.match(css, /\.weir-taste-page\[data-compact="true"\] \{ overflow-y: auto/)
  assert.match(css, /\.weir-taste-page\[data-compact="true"\] \.weir-ui-record-back \{ display: inline-flex/)
  assert.match(css, /\.weir-taste-save \{ position: sticky; bottom: 0/)
  assert.match(css, /@media \(max-height: 460px\) \{ \.weir-taste-save \{ position: static/)
  assert.match(css, /\.weir-taste-decay-strip > \* \{ flex: 0 0 auto/)
})

test('Taste compact shell clearance is reserved once outside the scrollport', () => {
  const css = readFileSync(new URL('client.weir-ui.js', LIB), 'utf8')
  const compact = css.split('.weir-taste-page[data-compact="true"] .weir-ui-page-inner {')[1].split('}')[0]
  assert.doesNotMatch(compact, /padding[^:]*: 52px/)
  assert.ok(css.includes('border-block-start: 52px solid var(--dsw-alias-bg-base)'))
  assert.ok(css.includes('.weir-taste-page[data-compact="true"] .weir-taste-layout[data-drill-in="true"] .weir-ui-record-list,'))
})
