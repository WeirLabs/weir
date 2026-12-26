// Real installed Desktop, with a fresh profile for each UI locale.
// Run with bundled Node 24: node plugins/weir-test-harness/spikes/taste/uiux-visual.mjs
// Targeted narrow view and citation checks: import verifyPanelCorrections() from this module.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { runIsolatedDesktop } from './phase2-gui.mjs'

const PAGE = 'main[data-page="weir-taste"]'
const ROWS = `${PAGE} .weir-taste-row`
const VIEW = `${PAGE} .weir-taste-view-scroll`
const SEARCH = `${PAGE} input[type="search"]`
const TIER = `${PAGE} .weir-taste-detail-tier-bar [role="radio"]`
const SYNC_BUTTON = `${PAGE} [data-taste-action="sync"]`
const SYNC = `${PAGE} dialog.weir-taste-sync-dialog[open]`
const KEYWORDS = { en: ['Active', 'Pending review', 'Disabled & suppressed', 'Auto-answer history'], zh: ['生效中', '待确认', '已停用与抑制', '代答记录'] }
const widths = [360, 768, 1440]
const height = 900
const numberOfRows = 200
const target = '01 Visual fixture — keep this review focused'
const nameOf = index => `${String(index).padStart(2, '0')} Visual fixture — ${index === 1 ? 'keep this review focused' : 'review a narrow change with a long, readable title'}`

async function seed({ broker, workspaceId, visualTrials = 40 }) {
  const tuple = {
    when: 'During a patch review with a long title and a compact window',
    over: 'Batching unrelated changes into a single review request',
    because: 'Focused reviews are easier to verify independently.',
    categories: ['coding'], exceptions: ['Keep generated updates together if necessary.'],
  }
  // Leave room in the core card token budget for both pinned and automatic entries.
  for (let index = numberOfRows - visualTrials; index >= 1; index--) {
    const entry = await broker.createEntry({ entry: { ...tuple, prefer: nameOf(index) + (index === 3 ? ' · 验收说明与长标题'.repeat(28) : ''), tier: index <= 2 ? 'auto' : index === 5 ? 'hot' : 'warm' },
      target: index % 3 === 0 ? { scope: 'workspace', workspaceId } : { scope: 'global' } })
    if (index === 1) {
      await broker.entries.addEvidence({ entryId: entry.entryId, excerpt: 'Make the smallest change we can review by itself.', triggerKind: 'explicit_preference' })
      for (const [stat, count] of [['applied_count', 4], ['recall_count', 2], ['overridden_count', 1]]) {
        for (let n = 0; n < count; n++) await broker.entries.incrementStats([entry.entryId], stat)
      }
    }
  }
  for (let index = 0; index < visualTrials; index++) {
    await broker.entries.create({ ...tuple, prefer: `Trial ${index + 1}: put the review findings first`, status: 'trial', actor: 'auto_extract' })
  }
  const candidate = await broker.entries.create({ ...tuple, prefer: 'A candidate for shorter release notes', status: 'candidate', actor: 'auto_extract' })
  await broker.entries.addEvidence({ entryId: candidate.entryId, excerpt: 'Leave out implementation detail in product announcements.', triggerKind: 'explicit_preference' })
  const locked = (await broker.entries.list()).find(entry => entry.prefer === target)
  assert(locked)
  // The list sorts millisecond ties by random ID. Keep the ordinary preview newer than all trials.
  await delay(2)
  await broker.entries.update(locked.entryId, { addExceptions: ['Use the full summary for a release handoff.'] }, { actor: 'auto_refine' })
  await broker.entries.update(locked.entryId, { addExceptions: ['Attach the compatibility checklist for migrations.'] }, { actor: 'auto_refine' })
  assert.equal((await broker.getEntry({ entryId: locked.entryId })).pendingSuggestions.length, 2)
  const disabled = await broker.createEntry({ ...tuple, prefer: 'An inactive preference for writing notes' })
  await broker.setStatus({ entryId: disabled.entryId, status: 'disabled' })
  const rejected = await broker.entries.create({ ...tuple, prefer: 'A suppressed signal for large patches', status: 'candidate', actor: 'auto_extract' })
  await broker.setStatus({ entryId: rejected.entryId, status: 'rejected' })
  for (const [state, text] of [['applied', 'Apply the smaller change?'], ['cancelled', 'Split the release notes?']]) {
    const { caseId } = await broker.autoAnswerStore.createCase({ rootSessionId: 'visual-fixture', callId: state,
      questions: [{ id: 'q', question: text }], proposedAnswers: [{ id: 'q', selected: ['Keep it focused'] }],
      rationale: 'A match for focused reviews.', citedEntryIds: [locked.entryId], graceMs: 5000 })
    await broker.autoAnswerStore.transitionCase(caseId, ['grace_countdown'], { state,
      ...(state === 'applied' ? { finalAnswers: [{ id: 'q', selected: ['Use the smallest patch'] }] } : {}) })
  }
}

async function matrix({ cdp, root, report, check, until, visible, click }, language, trialCount, baseline) {
  const heading = language === 'zh' ? '偏好与品味' : 'Preferences & Taste'
  const [active, pending, inactive, history] = KEYWORDS[language]
  const snapshots = []
  const evaluate = fn => cdp.evaluate(`(${fn})(${JSON.stringify({ PAGE, ROWS, VIEW, SEARCH, SYNC, TIER })})`)
  const capture = async (id, surface) => {
    const path = join(root, `${id}.png`)
    await cdp.screenshot(path)
    const png = readFileSync(path)
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    snapshots.push({ id, surface, path, pngWidth: png.readUInt32BE(16), pngHeight: png.readUInt32BE(20) })
    report('screenshots.json', snapshots)
  }
  const matches = selector => cdp.evaluate(`document.activeElement?.matches(${JSON.stringify(selector)}) === true`)
  const tabTo = async (selector, reverse = false) => {
    for (let index = 0; index < 90; index++) {
      if (await matches(selector)) return true
      await cdp.key('Tab', reverse ? 8 : 0)
    }
    throw Error(`Not reachable by ${reverse ? 'Shift+Tab' : 'Tab'}: ${selector}`)
  }
  const switchTab = label => click(`${PAGE} nav button`, label, { prefix: true })
  const alignedReading = () => evaluate(({ PAGE }) => {
    const reading = document.querySelector(`${PAGE} .weir-taste-reading[data-snapshot="false"]`)
    if (!reading?.getClientRects().length) return false
    const fields = [...reading.children]
    const start = fields[0]?.getBoundingClientRect().left
    return fields.slice(0, 4).map(field => field.dataset.readField).join() === 'when,over,prefer,because' && fields.every(field => {
      const [label, body] = [...field.children].map(el => el.getBoundingClientRect())
      return label && body && Math.abs(label.left - start) <= 1 && Math.abs(body.left - start) <= 1 && body.top >= label.bottom
    })
  })
  const geometry = () => evaluate(({ PAGE, ROWS, VIEW, SYNC }) => {
    const page = document.querySelector(PAGE)
    const list = page.querySelector('.weir-ui-record-list')
    const detail = page.querySelector('.weir-ui-record-detail-pane')
    const visible = el => el?.getClientRects().length && getComputedStyle(el).visibility === 'visible'
    const rect = el => {
      if (!visible(el)) return null
      const { left, top, right, bottom, width, height } = el.getBoundingClientRect()
      return { left, top, right, bottom, width, height }
    }
    const overflow = el => visible(el) ? { x: el.scrollWidth - el.clientWidth, y: el.scrollHeight - el.clientHeight,
      overflowY: getComputedStyle(el).overflowY, display: getComputedStyle(el).display } : null
    const rows = [...page.querySelectorAll(ROWS)].filter(visible)
    const boxes = rows.map(row => rect(row.closest('.weir-taste-result')))
    const meter = page.querySelector('[role="meter"]')
    const label = meter?.querySelector('.weir-taste-capacity-label')
    const ratio = meter?.querySelector('.weir-taste-capacity-ratio')
    const singleLine = el => visible(el) && el.scrollWidth <= el.clientWidth + 1 && rect(el).height <= parseFloat(getComputedStyle(el).lineHeight) + 1
    const viewport = visualViewport
    const css = getComputedStyle(page)
    const { width, height, scale, offsetLeft, offsetTop } = viewport
    return {
      width, height, scale, offsetLeft, offsetTop, viewportWidth: innerWidth, viewportHeight: innerHeight,
      theme: { canvas: css.backgroundColor, card: css.getPropertyValue('--dsw-alias-card-fill').trim(),
        foreground: css.color, shell: document.documentElement.getAttribute('data-theme') },
      page: rect(page), heading: rect(page.querySelector('h1')), pageOverflow: overflow(page), list: overflow(list), detail: overflow(detail),
      meter: rect(meter), nav: rect(page.querySelector('nav')), label: rect(label), ratio: rect(ratio),
      meterIntact: singleLine(label) && singleLine(ratio) && label.innerText.trim() === meter.ariaLabel &&
        ratio.innerText.trim() === `${meter.ariaValueNow}/${meter.ariaValueMax}`,
      scroller: overflow(page.querySelector(VIEW)), dialog: rect(page.querySelector(SYNC)), dialogOverflow: overflow(page.querySelector(SYNC)),
      listCount: rows.length, overlap: boxes.filter((box, index) => index && box.top < boxes[index - 1].bottom - 0.5).length,
      inBounds: boxes.every(box => box.left >= rect(page).left - 1 && box.right <= rect(page).right + 1),
      buttonClipped: [...page.querySelectorAll('button')].filter(visible).filter(el => el.scrollWidth - el.clientWidth > 1).map(el => el.innerText || el.getAttribute('aria-label')),
      primary: [...page.querySelectorAll('button[data-variant="primary"]')].filter(visible).length,
    }
  })
  const setView = async (width, scale) => {
    await cdp.setPageZoom(1)
    // Chromium only enables page-scale emulation on a mobile viewport. The
    // app remains the real Electron renderer and CSS width is asserted below.
    await cdp.setViewport(width, height, scale > 1)
    await cdp.setPageZoom(scale)
    return until('real renderer viewport', async () => {
      const m = await geometry()
      return m.viewportWidth === width && Math.abs(m.width - width / scale) <= 1 && Math.abs(m.scale - scale) <= 0.01 && m
    })
  }
  const horizontalFits = m => [m.pageOverflow, m.list, m.detail, m.scroller, m.dialogOverflow].filter(Boolean).every(area => area.x <= 1) &&
    !m.buttonClipped.length && m.inBounds
  const dialogFits = m => m.dialog && m.dialog.left >= m.offsetLeft - 1 && m.dialog.top >= m.offsetTop - 1 &&
    m.dialog.right <= m.offsetLeft + m.width + 1 && m.dialog.bottom <= m.offsetTop + m.height + 1

  const collapseSidebar = language === 'zh' ? '收起侧边栏' : 'Collapse sidebar'
  if (await visible(`button[aria-label="${collapseSidebar}"]`)) await click('button', collapseSidebar)
  await click('button,[role="button"]', heading)
  await until('localized panel with real SQLite rows', async () => await visible(`${PAGE} h1`, heading) && await visible(ROWS, target))
  check('localized heading and authoritative pinned/automatic meter', await evaluate(({ PAGE }) => {
    const page = document.querySelector(PAGE)
    const meter = page.querySelector('[role="meter"]')
    return page.querySelectorAll('h1').length === 1 && meter?.ariaValueMax === '20' && +meter?.ariaValueNow > 0 &&
      meter.querySelector('.weir-taste-capacity-pinned')?.getBoundingClientRect().width > 0 && meter.querySelector('.weir-taste-capacity-auto')?.getBoundingClientRect().width > 0
  }))

  const notices = `${PAGE} [data-taste-action="notifications"]`
  const trialSwitch = `${PAGE} [data-taste-action="trials"]`
  const noticeLabel = count => language === 'zh' ? `通知 ${count}` : `Notifications · ${count}`
  await setView(1440, 1)
  await until('collapsed sidebar and live unread feed', async () => (await geometry()).page.width >= 1376 && await visible(notices, noticeLabel(3)))
  const first = await evaluate(({ PAGE, SEARCH }) => {
    const page = document.querySelector(PAGE)
    const top = selector => page.querySelector(selector)?.getBoundingClientRect().top
    const fits = selector => {
      const box = page.querySelector(selector)?.getBoundingClientRect()
      return box?.height > 0 && box.top >= 0 && box.bottom <= innerHeight
    }
    return {
      headerHeight: page.querySelector('header').getBoundingClientRect().height,
      rowTop: top('.weir-taste-result'),
      visible: [SEARCH, '[data-taste-action="trials"]', '.weir-taste-result', 'h2.weir-taste-context-heading', 'h3.weir-taste-prefer-heading'].every(fits),
      rows: page.querySelectorAll('.weir-taste-result').length,
      trials: page.querySelectorAll('.weir-taste-result .weir-taste-trial-mark').length,
      keeps: page.querySelectorAll('[data-taste-action="keep"]').length,
      collapsed: !page.querySelector('.weir-taste-notice-list, .weir-taste-drawer-panel, .weir-taste-sources-box'),
      counts: [...page.querySelectorAll('nav .weir-taste-count-pill')].map(el => Number(el.innerText)),
    }
  })
  await capture(`${language}-${trialCount}-trials`, 'first screen before any navigation')
  check(`${trialCount} trials: first screen shows one list, search and ordinary preview`, first.visible && first.collapsed &&
    first.rows === numberOfRows && first.trials === trialCount && first.keeps === trialCount && first.counts[0] === numberOfRows && first.counts[1] === 3 &&
    await visible(trialSwitch, String(trialCount)) && await visible(`${PAGE} h3.weir-taste-prefer-heading`, target), first)
  check(`${trialCount} trials: active reading labels and bodies share one left edge`, await alignedReading())
  if (trialCount === 4) return first
  check('4 → 40 trials: stable header height and first row', Math.abs(first.headerHeight - baseline.headerHeight) <= 1 &&
    Math.abs(first.rowTop - baseline.rowTop) <= 1, { baseline, first })
  await click(notices, noticeLabel(3))
  const noticeList = `${PAGE} .weir-taste-notice-list`
  await until('three live trial notices', () => cdp.evaluate(`document.querySelectorAll('${noticeList} li').length === 3`))
  await capture(`${language}-notices`, 'expanded notifications')
  await click(`${noticeList} li:first-child button`, language === 'zh' ? '关闭通知' : 'Dismiss notification')
  await until('two notices remain', () => visible(notices, noticeLabel(2)))
  check('dismiss one notice without reviewing a preference', await visible(trialSwitch, String(trialCount)) &&
    await evaluate(({ PAGE }) => document.querySelectorAll(`${PAGE} .weir-taste-notice-list li`).length === 2 &&
      document.querySelector(`${PAGE} nav [data-tone="warn"]`).innerText === '3'))
  await click(notices, noticeLabel(2))

  const themes = {}
  for (const scheme of ['light', 'dark']) {
    await cdp.setColorScheme(scheme)
    const colors = (await until(`${scheme} shell colors`, async () => {
      const m = await geometry()
      const channels = m.theme.canvas.match(/\d+/g)?.slice(0, 3).map(Number) ?? []
      return channels.length === 3 && (channels.reduce((a, b) => a + b, 0) > 380) === (scheme === 'light') && m
    })).theme
    themes[scheme] = colors
    for (const width of widths) {
      for (const scale of [1, 2]) {
        const id = `${language}-${scheme}-${width}-${scale * 100}`
        await setView(width, scale)
        await until('host sidebar transition has settled', async () => {
          const current = await geometry()
          return current.page?.width >= width / scale - 64
        })
        const m = await geometry()
        await capture(`${id}-active`, 'active list')
        check(`${id}: core label and count share one line clear of navigation`, m.meterIntact &&
          m.label.left >= m.page.left - 1 && m.ratio.right <= m.page.right + 1 && m.label.right <= m.ratio.left &&
          Math.abs(m.label.top - m.ratio.top) <= 1 && (m.meter.left >= m.nav.right || m.meter.top >= m.nav.bottom), m)
        check(`${id}: list fits, all rows keep their own height and can scroll`, horizontalFits(m) && m.listCount === numberOfRows &&
          (scale > 1 || m.heading.top >= m.page.top + 48) &&
          m.overlap === 0 && [m.pageOverflow, m.list].some(area => area?.y > 0 && area.overflowY === 'auto'), m)
        // Keyboard focus uses the browser's real tab order for the dialog case.
        await tabTo(SYNC_BUTTON)
        await cdp.key('Enter')
        await until('native sync dialog', () => visible(SYNC))
        const modal = await geometry()
        await capture(`${id}-sync`, 'native sync dialog')
        check(`${id}: native dialog fits the visual viewport and has one scroll surface`, dialogFits(modal) && horizontalFits(modal) && modal.dialogOverflow?.overflowY === 'auto' &&
          await cdp.evaluate(`document.querySelector(${JSON.stringify(SYNC)})?.matches(':modal')`), modal)
        await tabTo(`${SYNC} button[data-action="open-import-ops"]`)
        await cdp.key('Enter')
        await until('sync import form', () => visible(`${SYNC} form`))
        // ResizeObserver runs at the next rendering opportunity after React commits.
        await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        const importView = await geometry()
        check(`${id}: import form fits and is the sole primary action`, dialogFits(importView) && horizontalFits(importView) && importView.primary === 1, importView)
        if (width === 360 && scale === 2) {
          await tabTo(`${SYNC} textarea`)
          const scroll = await evaluate(({ SYNC }) => {
            const dialog = document.querySelector(SYNC)
            return { offset: dialog.scrollTop, range: dialog.scrollHeight - dialog.clientHeight }
          })
          check(`${id}: keyboard reaches the import field in the overflowing dialog`, scroll.range > 0 && scroll.offset > 0, scroll)
          await capture(`${id}-import`, 'overflowing native import form')
        }
        await cdp.key('Escape')
        check(`${id}: Escape restores focus to the sync trigger`, await until('returned to sync trigger', async () => !(await visible(SYNC)) && await matches(SYNC_BUTTON)))
      }
    }
    await setView(1440, 1)
    await switchTab(pending)
    const source = `${PAGE} [data-review] .weir-taste-sources-box`
    await until('candidate alone', () => visible(source, 'Leave out implementation detail'))
    await tabTo(`${PAGE} [data-review-kind="candidate"] button`)
    await cdp.key('ArrowDown')
    await until('wide preview follows the focused update', async () => await matches(`${PAGE} [data-review-kind="update"] button`) &&
      await visible(source, 'Make the smallest change') && await visible(`${PAGE} [data-review] ins`, 'full summary'))
    check('one detail and source for two distinct updates', await evaluate(({ PAGE }) => {
      const page = document.querySelector(PAGE)
      return page.querySelectorAll('[data-review-kind="update"]').length === 2 && page.querySelectorAll('[data-review]').length === 1 &&
        page.querySelectorAll('.weir-taste-sources-box').length === 1 && !page.querySelector('[data-review]').innerText.includes('Leave out implementation detail')
    }))
    await cdp.key('ArrowUp')
    await until('back to candidate', () => visible(source, 'Leave out implementation detail'))
    check('candidate reading labels and bodies share one left edge', await alignedReading())
    await capture(`${language}-${scheme}-pending`, 'pending review')
    await switchTab(inactive)
    await until('disabled and suppression rows', async () => await visible(VIEW, 'An inactive preference') && await visible(VIEW, 'A suppressed signal'))
    await capture(`${language}-${scheme}-inactive`, 'disabled and suppressed')
    await switchTab(history)
    const applied = language === 'zh' ? '已应用回答' : 'Applied answer'
    const proposed = language === 'zh' ? '拟定回答' : 'Proposed answer'
    await until('history statuses and answers', async () => await visible(`${VIEW} [data-history-state="applied"]`, applied) && await visible(`${VIEW} [data-history-state="cancelled"]`, proposed))
    check('history cards enclose each case and leave a visible gap', await evaluate(({ PAGE }) => {
      const page = document.querySelector(PAGE)
      const cards = [...page.querySelectorAll('[data-taste-history] > article[data-history-state]')]
      return cards.length >= 2 && cards.every((card, i) => {
        const style = getComputedStyle(card)
        const box = card.getBoundingClientRect()
        return ['Top', 'Right', 'Bottom', 'Left'].every(edge => parseFloat(style[`border${edge}Width`]) > 0) &&
          style.backgroundColor !== getComputedStyle(page).backgroundColor && style.backgroundColor !== getComputedStyle(card.parentElement).backgroundColor &&
          (!i || box.top - cards[i - 1].getBoundingClientRect().bottom >= 13.5) &&
          card.scrollWidth <= card.clientWidth + 1 && card.scrollHeight <= card.clientHeight + 1
      })
    }))
    await capture(`${language}-${scheme}-history`, 'auto-answer history')
    await switchTab(active)
  }
  check('light and dark render different computed surfaces and foregrounds', themes.light.canvas !== themes.dark.canvas && themes.light.card !== themes.dark.card && themes.light.foreground !== themes.dark.foreground, themes)

  // Exercise real keyboard operation on a narrow surface with an active filter.
  await cdp.setColorScheme('light')
  await setView(360, 1)
  const more = language === 'zh' ? '筛选' : 'More filters'
  const tierFilter = `${PAGE} .weir-taste-filter-options select:last-child`
  await until('narrow list mode', () => visible(`${PAGE}[data-compact="true"]`))
  await switchTab(pending)
  await tabTo(`${PAGE} [data-review-kind="candidate"] button`)
  await cdp.key('ArrowDown')
  await until('narrow arrows move focus without opening', async () => await matches(`${PAGE} [data-review-kind="update"] button`) && !(await visible(`${PAGE} [data-review]`)))
  await cdp.key('Enter')
  const update = `${PAGE} [data-review="update"]`
  await until('first update focused', async () => await matches(`${update} h2`) && await visible(`${update} ins`, 'full summary'))
  await tabTo(`${update} button[data-variant="primary"]`)
  await cdp.key('Enter')
  await until('next update receives reading focus', async () => await matches(`${update} h2`) && await visible(`${update} ins`, 'compatibility checklist'))
  await capture(`${language}-next-update`, 'narrow continuous review')
  await tabTo(`${PAGE} .weir-ui-record-back`, true)
  await cdp.key('Enter')
  await until('return to surviving update', () => visible(`${ROWS}:focus`, 'compatibility checklist'))
  await switchTab(active)
  await tabTo(SYNC_BUTTON)
  const keyStart = cdp.inputPackets.length
  await tabTo(SEARCH)
  await cdp.request('Input.insertText', { text: target })
  await tabTo(`${PAGE} .weir-taste-toolbar button[aria-expanded="false"]`)
  assert(await cdp.evaluate(`document.activeElement.innerText.trim() === ${JSON.stringify(more)}`))
  await cdp.key('Enter')
  // Native macOS select popups cannot be driven over renderer CDP. Set up the
  // filter with the native change event, then start the keyboard-only flow.
  assert(await cdp.evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(tierFilter)});
    if (!select?.getClientRects().length || select.disabled) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'auto');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`))
  await until('auto filter fixture', () => cdp.evaluate(`document.querySelector(${JSON.stringify(tierFilter)}).value === 'auto'`))
  await tabTo(`${PAGE} .weir-taste-toolbar button[aria-expanded="true"]`, true)
  await cdp.key('Enter')
  await until('collapsed auto filter remains removable', () => visible(`${PAGE} .weir-taste-toolbar button[aria-label]`, language === 'zh' ? '自动' : 'Auto'))
  await tabTo(ROWS)
  await cdp.key('Enter')
  await until('narrow detail focus', () => matches(`${PAGE} h2.weir-taste-context-heading`))
  check('narrow reading labels and bodies share one left edge', await alignedReading())
  const narrow = await geometry()
  await capture(`${language}-light-360-detail`, 'narrow drill-in')
  check('narrow detail stacks, hides the record list and has no horizontal clipping', horizontalFits(narrow) && narrow.listCount === 0, narrow)
  await tabTo(`${PAGE} .weir-ui-record-back`, true)
  await cdp.key('Enter')
  await until('back to the originating row', async () => await matches(ROWS) && (await geometry()).listCount > 0)
  check('keyboard Back returns to the originating row in the filtered list', await cdp.evaluate(`document.activeElement.innerText.includes(${JSON.stringify(target)})`))
  await cdp.key('Enter')
  await until('reopened narrow detail focus', () => matches(`${PAGE} h2.weir-taste-context-heading`))
  await tabTo(`${TIER}[aria-checked="true"]`)
  await cdp.key('ArrowUp')
  const status = `${PAGE} [role="status"][aria-live="polite"]`
  await until('live announcement and filter focus after keyboard pin', async () => await matches(SEARCH) &&
    await cdp.evaluate(`document.querySelector(${JSON.stringify(status)})?.textContent.trim().length > 0`))
  check('keyboard-only tier change announces the move and returns focus; no pointer events', cdp.inputPackets.slice(keyStart).every(packet => !packet.method.includes('Mouse')))
}

export async function verifyPanelCorrections() {
  for (const [locale, language] of [['zh-CN', 'zh'], ['en-US', 'en']]) {
    await runIsolatedDesktop({ locale, seed, exercise: context => verifyNarrowCorrections(context, language) })
  }
}

async function verifyNarrowCorrections({ cdp, root, report, check, until, visible, click }, language) {
  const zh = language === 'zh'
  const [active, , inactive, history] = KEYWORDS[language]
  const switchTab = label => click(`${PAGE} nav button`, label, { prefix: true })
  const focused = selector => cdp.evaluate(`document.activeElement?.matches(${JSON.stringify(selector)}) === true`)
  const tabTo = async selector => {
    for (let i = 0; i < 90 && !(await focused(selector)); i++) await cdp.key('Tab')
    assert(await focused(selector), `Unreachable by Tab: ${selector}`)
  }
  const snap = name => cdp.screenshot(join(root, `${language}-${name}.png`))
  const settlePaint = () => cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const cite = `${VIEW} [data-history-state="applied"] .weir-taste-cited-chip`
  const context = `${PAGE} h2.weir-taste-context-heading`
  const detail = `${PAGE} h3.weir-taste-prefer-heading`
  const disabled = `${VIEW} .weir-taste-inactive-row`
  const fileInput = `${SYNC} input[type="file"]`
  const filePath = join(root, zh ? '同步变更包测试文件.jsonl' : 'preferences-from-a-second-device.jsonl')
  const fileName = filePath.split('/').at(-1)
  const noFile = zh ? '未选择文件' : 'No file selected'
  const importText = '{"fixture":"local file"}\n'
  writeFileSync(filePath, importText)
  const snapshot = () => {
    const db = new DatabaseSync(join(root, 'home/weir/profiles/desktop/taste/taste.db'), { readOnly: true })
    try {
      return {
        entry: db.prepare('SELECT * FROM taste_entries WHERE prefer_text = ?').get(target),
        storeVersion: db.prepare("SELECT value FROM meta WHERE key = 'store_version'").get().value,
      }
    } finally { db.close() }
  }
  const activate = async selector => { await tabTo(selector); await cdp.key('Enter') }

  await click('button', zh ? '收起侧边栏' : 'Collapse sidebar')
  await click('button,[role="button"]', zh ? '偏好与品味' : 'Preferences & Taste')
  await until('scoped panel loaded', () => visible(ROWS, target))
  await tabTo(SEARCH)
  await cdp.request('Input.insertText', { text: 'Trial' })
  await until('filter excludes cited target', async () => !(await visible(ROWS, target)) && await visible(ROWS, 'Trial'))
  await switchTab(history)
  await until('applied record with active citation', () => visible(cite, target))
  const applied = `${VIEW} [data-history-state="applied"]`
  await click(`${applied} button`, zh ? '事后纠正' : 'Correct this')
  await tabTo(`${applied} textarea`)
  await cdp.request('Input.insertText', { text: 'Keep this draft' })
  await tabTo(SEARCH)
  await cdp.request('Input.insertText', { text: 'Split the release' })
  await until('correction filtered out', async () => !(await visible(applied)))
  await click(`${PAGE} .weir-taste-search-clear`, zh ? '清空搜索' : 'Clear search')
  check('correction survives filtering as the only primary action', await until('restored draft', () => cdp.evaluate(`
    document.querySelector('${applied} textarea')?.value === 'Keep this draft' && document.querySelectorAll('${PAGE} button[data-variant="primary"]').length === 1`)))
  await click(`${applied} button`, zh ? '事后纠正' : 'Correct this')
  await activate(cite)
  await until('active citation jump focuses the detail', async () => await focused(context) && await visible(detail, target))
  check('active citation still selects the Active tab', await visible(`${PAGE} nav button[aria-pressed="true"]`, active))

  await click(`${PAGE} button`, zh ? '恢复筛选' : 'Restore filters')
  await until('prior active query restored', async () => await focused(SEARCH) && await visible(ROWS, 'Trial') && !(await visible(ROWS, target)))
  await switchTab(history)
  await activate(cite)
  await until('reopened cited target', async () => await focused(context) && await visible(detail, target))
  await cdp.setViewport(360, height)
  await until('collapsed, 360px panel', () => cdp.evaluate(`innerWidth === 360 && document.querySelector('${PAGE}').clientWidth >= 340`))
  for (const theme of ['light', 'dark']) {
    await cdp.setColorScheme(theme)
    await settlePaint()
    const layout = await cdp.evaluate(`(() => {
      const page = document.querySelector(${JSON.stringify(PAGE)});
      const r = page.getBoundingClientRect();
      const top = r.top + page.clientTop;
      // Scroll the navigation up to the visible edge while the host chrome stays fixed.
      const nav = page.querySelector('nav');
      page.scrollTop += nav.getBoundingClientRect().top - top;
      const controls = [...document.querySelectorAll('button')].filter(el => !page.contains(el)).flatMap(el => {
        const b = el.getBoundingClientRect();
        if (!b.width || b.bottom <= r.top || b.bottom > r.top + 52 || b.right > r.right || b.left < r.left) return [];
        return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) ? [{ label: el.ariaLabel, bottom: b.bottom }] : [];
      });
      const clearance = Math.max(...controls.map(el => el.bottom));
      const touches = [];
      for (let y = r.top + 2; y < clearance + 2; y += 2) for (let x = r.left + 2; x < r.right; x += 4) {
        const el = document.elementFromPoint(x, y);
        if (el?.closest('nav,header,article,button') && page.contains(el)) touches.push(el.tagName);
      }
      return { controls, touches: touches.length, top, clearance, scrollTop: page.scrollTop,
        canvas: getComputedStyle(page).backgroundColor };
    })()`)
    await snap(`${theme}-360-scrolled-detail`)
    check(`${theme}: scrolled detail clears the clickable host controls`, layout.scrollTop > 0 && layout.controls.length >= 2 &&
      layout.touches === 0 && layout.top > layout.clearance, layout)
  }

  await activate(`${PAGE} [data-taste-action="more"]`)
  await until('More focuses Disable', () => focused('[role="menuitem"][data-menu-value="disable"]'))
  await cdp.key('Enter')
  const before = await until('user disable persisted in isolated SQLite', async () => {
    const stored = snapshot()
    return stored.entry?.status === 'disabled' && !(await visible(detail, target)) && stored
  })
  await switchTab(history)
  await until('applied record still cites disabled entry', () => visible(cite, target))
  await activate(cite)
  await until('inactive citation focuses its row', () => focused(disabled))
  const focus = await cdp.evaluate(`(() => {
    const node = document.activeElement;
    const box = node.getBoundingClientRect();
    const page = document.querySelector(${JSON.stringify(PAGE)});
    const copy = node.querySelector('.weir-taste-row-body').getBoundingClientRect();
    const actions = node.querySelector('.weir-taste-inactive-actions').getBoundingClientRect();
    return { title: node.ariaLabel, tabindex: node.tabIndex, outline: getComputedStyle(node).outlineStyle,
      outlineWidth: getComputedStyle(node).outlineWidth, stacked: copy.bottom <= actions.top,
      visible: box.top >= page.getBoundingClientRect().top + page.clientTop && box.bottom <= innerHeight };
  })()`)
  await snap('dark-360-disabled-citation')
  await cdp.key('Tab')
  const next = await cdp.evaluate('({ inside: Boolean(document.activeElement?.closest(".weir-taste-inactive-row")), text: document.activeElement?.innerText })')
  const after = snapshot()
  report('disabled-citation.json', { before, after, focus, next })
  check('disabled citation opens and visibly focuses the matching row without a stored change',
    await visible(`${PAGE} nav button[aria-pressed="true"]`, inactive) && focus.title === target && focus.tabindex === -1 &&
    focus.outline === 'solid' && focus.outlineWidth === '2px' && focus.visible && focus.stacked && next.inside &&
    next.text === (zh ? '重新启用' : 'Re-enable') && isDeepStrictEqual(before, after), { focus, next })

  await switchTab(active)
  await cdp.setViewport(360, height, true)
  await cdp.setPageZoom(2)
  for (const theme of ['light', 'dark']) {
    await cdp.setColorScheme(theme)
    await activate(SYNC_BUTTON)
    await until('native sync modal', () => visible(SYNC))
    await activate(`${SYNC} button[data-action="open-import-ops"]`)
    await tabTo(fileInput)
    const packet = cdp.events.length
    await cdp.request('Page.setInterceptFileChooserDialog', { enabled: true })
    const readFileLayout = () => cdp.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(fileInput)});
      const status = document.getElementById(input.getAttribute('aria-describedby'));
      const b = input.getBoundingClientRect(), s = status.getBoundingClientRect();
      const { scale, width, height, offsetLeft, offsetTop } = visualViewport;
      const d = input.closest('dialog').getBoundingClientRect();
      const fits = rect => rect.left >= Math.max(d.left, offsetLeft) && rect.right <= Math.min(d.right, offsetLeft + width) &&
        rect.top >= Math.max(d.top, offsetTop) && rect.bottom <= Math.min(d.bottom, offsetTop + height);
      return { scale, width, active: input === document.activeElement, fits: fits(b) && fits(s), status: status.innerText,
        wraps: status.scrollWidth <= status.clientWidth + 1, canvas: getComputedStyle(input.closest('dialog')).backgroundColor };
    })()`)
    const showFileControl = () => cdp.evaluate(`document.querySelector(${JSON.stringify(fileInput)}).parentElement.scrollIntoView({ block: 'center', inline: 'nearest' })`)
    await showFileControl()
    await settlePaint()
    const empty = await readFileLayout()
    await snap(`${theme}-360-200-import-empty`)
    await cdp.key('Enter')
    const chooser = await until('Enter on the native file input opens the chooser', () =>
      cdp.events.slice(packet).find(event => event.method === 'Page.fileChooserOpened')?.params)
    await cdp.request('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files: [filePath] })
    await cdp.request('Page.setInterceptFileChooserDialog', { enabled: false })
    await until('file read populates the real textarea', () => cdp.evaluate(
      `document.querySelector(${JSON.stringify(`${SYNC} textarea`)}).value === ${JSON.stringify(importText)}`))
    await showFileControl()
    await settlePaint()
    const chosen = await readFileLayout()
    await snap(`${theme}-360-200-import-chosen`)
    check(`${theme}: at 360px and 200%, native picker and both file statuses fit`, [empty, chosen].every(value =>
      value.active && value.fits && value.wraps && value.width === 180 && value.scale === 2) && empty.status === noFile && chosen.status === fileName &&
      (empty.canvas.match(/\d+/g).slice(0, 3).map(Number).reduce((a, b) => a + b, 0) > 380) === (theme === 'light'), { empty, chosen })
    await cdp.key('Tab')
    check(`${theme}: Tab continues from file picker to import textarea`, await focused(`${SYNC} textarea`))
    await cdp.key('Escape')
    await until('Escape returns to the sync trigger', () => focused(SYNC_BUTTON))
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const localeArg = process.env.WEIR_TASTE_VISUAL_LOCALE
  const locales = localeArg ? [localeArg] : ['zh-CN', 'en-US']
  for (const locale of locales) {
    assert(['zh-CN', 'en-US'].includes(locale), 'WEIR_TASTE_VISUAL_LOCALE must be zh-CN or en-US')
    let baseline
    for (const visualTrials of [4, 40]) {
      await runIsolatedDesktop({ locale, visualTrials, seed, exercise: async context => {
        const first = await matrix(context, locale === 'zh-CN' ? 'zh' : 'en', visualTrials, baseline)
        if (visualTrials === 4) baseline = { ...first, root: context.root }
      } })
    }
  }
}
