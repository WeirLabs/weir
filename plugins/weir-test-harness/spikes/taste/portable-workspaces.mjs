// Task 4.1 — run with the installed Desktop's bundled Node 24 from the lane root.
//   node plugins/weir-test-harness/spikes/taste/portable-workspaces.mjs
//   node plugins/weir-test-harness/spikes/taste/portable-workspaces.mjs --legacy /absolute/v3-checkout --product /absolute/integrated-checkout
// All mutations go through isolated Desktop controls. SQLite is read only for evidence.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { lane, lsof, newRun, prepareProfile, product, readJson, runDesktop, writeJson } from './portable-workspace-fixture.mjs'

const { values: args } = parseArgs({ options: { legacy: { type: 'string' }, product: { type: 'string' }, port: { type: 'string', default: '9484' }, help: { type: 'boolean' } } })
if (args.help) {
  console.log('portable-workspaces.mjs [--legacy /absolute/v3-checkout] [--product /absolute/integrated-checkout] [--port 9484]\n' +
    'Without --product, characterize v3 and report BLOCKED (exit 2). With --product, drive both independent restore legs through the real Desktop controls.')
  process.exit(0)
}
for (const path of [args.legacy, args.product].filter(Boolean)) assert(isAbsolute(path), 'Use absolute checkout paths')
assert.equal(process.cwd(), lane, 'Run from the driver lane root')
const port = Number(args.port)
const page = 'main[data-page="weir-taste"]'
const sync = `${page} dialog.weir-taste-sync-dialog[open]`
const syncTrigger = `${page} header button[aria-haspopup="dialog"]`
const rows = `${page} button.weir-taste-row`
const form = `${page} form`
const composer = '[data-composer-input][contenteditable="true"]'
const selected = '[data-row-key^="session:"][aria-selected="true"]'
const group = 'Writing A'
const other = 'Research B'
const target = 'Writing A relocated'
const unrelated = 'Research B relocated'
const prefs = [
  { when: 'Drafting an editorial handoff', prefer: 'Put the decision ledger first', over: 'Opening with meeting chronology', because: 'Readers need the decision before its history' },
  { when: 'Revising a release note', prefer: 'Annotate each changed behavior with an example', over: 'Listing only component names', because: 'Examples clarify what the reader can expect' },
]
const globalPref = { when: 'Writing an evidence summary', prefer: 'Include a reproducible check', over: 'Reporting an unsupported conclusion', because: 'The reader can verify the result independently' }
const restoredMarkers = [...prefs, globalPref].map(p => p.prefer)
const crossPref = { ...globalPref, prefer: 'Lead research notes with observed results' }
const markers = [...restoredMarkers, crossPref.prefer]
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const parseLines = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const digest = fixture => ({ path: fixture.db, sha256: sha256(fixture.db), bytes: statSync(fixture.db).size })
const readStore = fixture => {
  const db = new DatabaseSync(fixture.db, { readOnly: true })
  try {
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => r.name)
    return { schema: db.prepare('PRAGMA user_version').get().user_version,
      integrity: db.prepare('PRAGMA quick_check').get().quick_check,
      device: db.prepare("SELECT value FROM meta WHERE key='device_id'").get()?.value,
      entries: db.prepare('SELECT * FROM taste_entries ORDER BY entry_id').all(),
      revisions: db.prepare('SELECT * FROM taste_revisions ORDER BY entry_id, revision').all(),
      tables: names, bindings: names.includes('workspace_bindings') ? db.prepare('SELECT * FROM workspace_bindings ORDER BY 1').all() : null }
  } finally { db.close() }
}
const entryFacts = ({ entries }) => entries.map(row => Object.fromEntries([
  'entry_id', 'scope', 'when_text', 'prefer_text', 'over_text', 'because_text', 'status', 'tier', 'user_locked',
  'revision', 'origin_device_id', 'created_at', 'updated_at', 'deleted_at',
].map(key => { assert(Object.hasOwn(row, key), `Missing SQLite evidence column ${key}`); return [key, row[key]] })))

async function probe(ui, fixture, workspace, stage, expected, resume) {
  const { cdp, click, until, visible, report } = ui
  const workspaceButton = 'button[aria-label="Choose workspace"]'
  const currentSession = () => cdp.evaluate(`document.querySelector(${JSON.stringify(selected)})?.dataset.rowKey.slice(8)`)
  const inWorkspace = session => {
    const table = readJson(fixture.workspaceStore).tables.workspaces
    return session && table[workspace.id]?.sessionIds.includes(session) &&
      !Object.entries(table).some(([id, row]) => id !== workspace.id && row.sessionIds.includes(session)) && table[workspace.id]
  }
  if (resume) {
    const workspaceRow = `[data-row-key="workspace:${workspace.id}"]`
    const sessionRow = `[data-row-key="session:${resume}"]`
    if (!(await visible(sessionRow))) await click(workspaceRow, workspace.title)
    if (await currentSession() !== resume || !(await visible(composer))) await click(sessionRow)
    await until('resumed correct session', async () => await currentSession() === resume)
  } else {
    const previous = await currentSession()
    await click('button[aria-keyshortcuts="Meta+N"]', 'New session')
    await until('new draft workspace chooser', async () => {
      const draft = await currentSession()
      return draft && draft !== previous && await visible(workspaceButton)
    })
    if (!(await visible(workspaceButton, workspace.title))) {
      await click(workspaceButton, 'Choose workspace')
      await click('[role="menuitem"]', workspace.title)
    }
    await until('draft composer and sidebar agree on the chosen workspace', async () =>
      await visible(workspaceButton, workspace.title) && await visible(composer) && Boolean(inWorkspace(await currentSession())))
  }
  await until('real composer ready', () => visible(composer))
  const marker = `PORTABLE_TASTE ${stage}`
  await cdp.submit(marker)
  await until('provider receipt rendered', () => visible('body', `Observed request: ${marker}`))
  await until('Desktop turn has settled', () => visible('button[aria-label="Send message"][aria-busy="false"]'))
  const requests = parseLines(readFileSync(fixture.trace, 'utf8')).filter(r => r.marker === marker && r.purpose === 'main')
  assert(requests.length && requests.every(r => r.sessionId === requests[0].sessionId), 'Receipt must have one real Host session')
  const session = requests[0].sessionId
  const membership = await until('request session is the selected fixture member', async () =>
    await currentSession() === session && inWorkspace(session))
  report(`prompt-${stage}.json`, { stage, workspace, session, membership, requests })
  if (resume) assert.equal(session, resume, 'Association must take effect in the existing DSH session')
  for (const { system } of requests) {
    assert.deepEqual(markers.filter(marker => system.includes(marker)), expected, `${stage}: wrong scope in actual assembled model request`)
    if (expected.length) assert(system.includes('# User Preferences & Taste (Active)'), `${stage}: missing rendered core card`)
  }
  return session
}

const openPanel = ui => ui.click('button,[role="button"]', 'Preferences & Taste')
const openSync = async ui => {
  await ui.click(syncTrigger, 'Data & Sync')
  await ui.until('sync dialog shown', () => ui.visible(sync))
}
const closeSync = async ui => {
  await ui.click(`${sync} button[aria-label="Close"]`)
  await ui.until('Data & Sync closed', async () => !(await ui.visible(sync)))
}
const tabTo = async (ui, selector) => {
  const focused = () => ui.cdp.evaluate(`document.activeElement?.matches(${JSON.stringify(selector)}) === true`)
  for (let i = 0; i < 80 && !(await focused()); i++) await ui.cdp.key('Tab')
  assert(await focused(), `Unreachable by Tab: ${selector}`)
}
// The macOS native select popup isn't rendered by CDP. Tab to its actual
// combobox, then drive the DOM selection/change; Enter activates actual buttons.
async function chooseOption(ui, selector, name) {
  await tabTo(ui, selector)
  const evidence = await ui.cdp.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    const option = Array.from(field.options).find(o => o.text === ${JSON.stringify(name)});
    if (!option || field.disabled || document.activeElement !== field) return null;
    const from = field.selectedOptions[0]?.text;
    field.value = option.value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return { from, to: option.text, label: field.labels[0]?.textContent || field.ariaLabel };
  })()`)
  assert(evidence, `Missing enabled option: ${name}`)
  return evidence
}

async function createPreference(ui, fixture, tuple, workspace, productTitle) {
  const { cdp, click, until, visible } = ui
  await click(`${page} button`, '+ New preference')
  for (const [field, text] of Object.entries(tuple)) {
    await click(`${form} textarea[id$="-${field}"]`)
    await cdp.request('Input.insertText', { text })
  }
  const selection = productTitle ? await chooseOption(ui, `${form} select.weir-taste-scope-field`, productTitle) : null
  if (workspace && !productTitle) await click(`${form} button[role="radio"][data-value="workspace"]`, 'Current workspace')
  if (selection) { ui.report('cross-workspace-select.json', selection); await ui.screenshot('cross-workspace-editor') }
  // Only the current product folds placement; the archived v3 editor exposes it directly.
  if (productTitle) {
    assert.equal(selection.from, fixture.workspaces[0].title)
    await click(`${form} [data-taste-action="settings"][aria-expanded="false"]`)
  }
  await click(`${form} [role="radio"][data-value="hot"]`, 'Pinned')
  await click(`${form} button[type="submit"]`, 'Save')
  await until(`saved ${tuple.prefer}`, () => visible(rows, tuple.prefer))
  const entry = readStore(fixture).entries.find(r => r.prefer_text === tuple.prefer)
  assert.deepEqual([entry.scope, entry.status, entry.tier, entry.revision, entry.user_locked], [workspace ? 'workspace' : 'global', 'active', 'hot', 1, 1])
  return entry
}

async function exportPackage(ui, fixture) {
  await openSync(ui)
  await ui.cdp.request('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: fixture.downloads })
  await ui.click(`${sync} button[data-action="export-ops"]`, 'Export sync ops (JSONL)')
  const file = await ui.until('real JSONL download finished', () => {
    const name = readdirSync(fixture.downloads).find(name => name.endsWith('.jsonl'))
    return name && join(fixture.downloads, name)
  })
  await ui.until('JSONL export acknowledged', () => ui.visible(sync, basename(file)))
  await ui.screenshot('jsonl-export')
  return file
}

async function loadPackage(ui, file) {
  const { cdp, click, until, visible, screenshot, report } = ui
  await openSync(ui)
  await cdp.setViewport(360, 900, true)
  await cdp.setPageZoom(2)
  const toggle = `${sync} button[data-action="open-import-ops"]`
  await tabTo(ui, toggle)
  await cdp.key('Enter')
  const input = `${sync} input[type="file"]`
  await tabTo(ui, input)
  await cdp.request('Page.setInterceptFileChooserDialog', { enabled: true })
  const start = cdp.events.length
  await cdp.key('Enter')
  const chooser = await until('keyboard reaches native chooser', () => cdp.events.slice(start).find(e => e.method === 'Page.fileChooserOpened')?.params)
  try { await cdp.request('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files: [file] }) }
  finally { await cdp.request('Page.setInterceptFileChooserDialog', { enabled: false }) }
  const text = readFileSync(file, 'utf8')
  const fileLayout = await until('real file selected and read at 360px @ 200%', () => cdp.evaluate(`(async () => {
    const input = document.querySelector(${JSON.stringify(input)});
    const status = document.getElementById(input.getAttribute('aria-describedby'));
    if (document.querySelector(${JSON.stringify(`${sync} textarea`)}).value !== ${JSON.stringify(text)}) return null;
    input.parentElement.scrollIntoView({ block: 'center', inline: 'nearest' });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const v = visualViewport, rect = status.getBoundingClientRect(), field = input.getBoundingClientRect();
    const inView = r => r.left >= v.offsetLeft - 1 && r.right <= v.offsetLeft + v.width + 1 && r.top >= v.offsetTop - 1 && r.bottom <= v.offsetTop + v.height + 1;
    return { name: status.innerText, focused: document.activeElement === input, innerWidth, width: v.width, scale: v.scale,
      fits: inView(rect) && inView(field), wraps: status.scrollWidth <= status.clientWidth + 1 };
  })()`))
  report('jsonl-keyboard.json', { path: 'Open Data & Sync → Tab to Import sync ops (JSONL) → Enter → Tab to file → Enter → choose file → Tab to textarea', chooser, fileLayout })
  await screenshot('jsonl-file-360-at-200')
  assert.deepEqual(fileLayout, { name: basename(file), focused: true, innerWidth: 360, width: 180, scale: 2, fits: true, wraps: true })
  await cdp.key('Tab')
  assert(await cdp.evaluate(`document.activeElement?.matches(${JSON.stringify(`${sync} textarea`)}) === true`), 'Tab after file picker must reach textarea')
  await cdp.setPageZoom(1)
  await cdp.setViewport(1440, 960)
  const confirm = `${sync} button[data-action="import-ops"]`
  await tabTo(ui, confirm)
  await cdp.key('Enter')
  await until('real JSONL import receipt', () => visible(sync, 'Created 3, merged 0'))
  await screenshot('jsonl-import-result')
  await closeSync(ui)
}

function transferClosed(source, destination, run) {
  for (const tail of ['', '-wal', '-shm']) {
    const file = source.db + tail
    if (existsSync(file)) assert.deepEqual(lsof([file]), [], `Still open: ${file}`)
  }
  const walBytes = existsSync(source.db + '-wal') ? statSync(source.db + '-wal').size : 0
  const sidecars = { walBytes, shmRemains: existsSync(source.db + '-shm') }
  const before = digest(source)
  mkdirSync(dirname(destination.db), { recursive: true, mode: 0o700 })
  copyFileSync(source.db, destination.db, constants.COPYFILE_EXCL)
  // SHM is a derived WAL index, not authority. Preserve a nonempty closed WAL.
  if (walBytes) {
    copyFileSync(source.db + '-wal', destination.db + '-wal', constants.COPYFILE_EXCL)
    assert.equal(sha256(destination.db + '-wal'), sha256(source.db + '-wal'))
  }
  const copy = digest(destination)
  assert.equal(copy.sha256, before.sha256, 'Cold copy must be byte-identical before migration')
  writeJson(join(run, 'closed-copy.json'), { before, copy, sidecars, method: 'source Desktop exited 0; no open handles; exclusive copy of taste.db and WAL if nonempty (never SHM)' })
  return before
}

const groupSelect = `${sync} .weir-taste-bindings select[id$="-group"]`
const targetSelect = `${sync} .weir-taste-bindings select[id$="-target"]`
const applyBinding = `${sync} .weir-taste-bindings button`
const confirmBinding = `${page} dialog[open]:not(.weir-taste-sync-dialog)`
async function associate(ui, pendingCount) {
  await openSync(ui)
  assert(await ui.visible(sync, `${pendingCount} group(s) not associated`))
  await chooseOption(ui, groupSelect, `${group} (not associated) · 2 preference(s)`)
  const selection = await chooseOption(ui, targetSelect, target)
  const chosenGroup = await ui.cdp.evaluate(`document.querySelector(${JSON.stringify(groupSelect)}).selectedOptions[0].text`)
  assert.equal(chosenGroup, `${group} (not associated) · 2 preference(s)`)
  await ui.screenshot('pending-association')
  await tabTo(ui, applyBinding)
  await ui.cdp.key('Enter')
  await ui.until('unoccupied workspace associated from the first action', () => ui.visible(sync, `“${group}” is now associated with ${target}.`))
  assert(!(await ui.visible(confirmBinding)), 'Unoccupied workspace needs no secondary confirmation')
  ui.report('association-ui.json', { group: chosenGroup, selection, extraConfirmation: false })
  await ui.screenshot('association-confirmed')
  await closeSync(ui)
}

async function crossWorkspaceAndCancel(ui, fixture) {
  const { cdp, report, screenshot, until, visible } = ui
  await probe(ui, fixture, fixture.workspaces[0], 'cross-open-A', restoredMarkers)
  await openPanel(ui)
  const meterTitle = () => cdp.evaluate(`document.querySelector(${JSON.stringify(`${page} [role="meter"]`)})?.title`)
  const originalMeter = await until('A’s scoped core card loaded', meterTitle)
  const created = await createPreference(ui, fixture, crossPref, true, unrelated)
  await ui.click(`${page} [data-taste-action="edit-row"]`, `Edit: ${crossPref.prefer}`)
  await ui.click(`${form} textarea[id$="-because"]`)
  await cdp.key('a', 4)
  const reason = 'Independent replication comes first'
  await cdp.request('Input.insertText', { text: reason })
  await ui.click(`${form} button[type="submit"]`, 'Save')
  await until('body-only edit saved', () => visible(`${page} .weir-taste-detail-card`, reason))
  const card = readStore(fixture).entries.find(row => row.entry_id === created.entry_id)
  assert(created.owner_id && card.owner_id === created.owner_id && card.revision === created.revision + 1, 'Editing B from A must not transfer ownership')
  await chooseOption(ui, `${page} select[aria-label="Scope"]`, unrelated)
  const newMeter = await cdp.evaluate(`document.querySelector(${JSON.stringify(`${page} [role="meter"]`)}).title`)
  assert.equal(newMeter, originalMeter, 'Managing B must not change A’s runtime core card')
  assert(await visible(rows, crossPref.prefer) && !(await visible(rows, prefs[0].prefer)))
  await screenshot('cross-workspace-filter')
  await openSync(ui)
  if (!(await visible(groupSelect))) await ui.click(`${sync} button[aria-expanded="false"]`, 'Workspace associations')
  await chooseOption(ui, groupSelect, `${group} · 2 preference(s)`)
  const selection = await chooseOption(ui, targetSelect, unrelated)
  await cdp.setViewport(360, 900, true)
  await cdp.setPageZoom(2)
  const narrow = () => cdp.evaluate(`(() => {
    const v = visualViewport, control = document.activeElement, dialog = control.closest('dialog');
    if (!dialog || innerWidth !== 360 || v.scale !== 2 || v.width !== 180) return null;
    const r = control.getBoundingClientRect();
    const visible = r.width > 0 && r.left >= v.offsetLeft - 1 && r.right <= v.offsetLeft + v.width + 1 &&
      r.top >= v.offsetTop - 1 && r.bottom <= v.offsetTop + v.height + 1;
    return { width: v.width, scale: v.scale, visible, noHorizontalOverflow: dialog.scrollWidth <= dialog.clientWidth + 1, focus: control.textContent };
  })()`)
  const before = readStore(fixture)
  await tabTo(ui, applyBinding)
  await cdp.key('Enter')
  await until('replacement prompt', () => visible(confirmBinding, 'Change workspace association?'))
  const preview = await cdp.evaluate(`document.querySelector(${JSON.stringify(confirmBinding)}).innerText`)
  for (const text of [group, target, unrelated, 'will stop using', 'will no longer be associated', 'preferences are kept']) assert(preview.includes(text), text)
  assert(await cdp.evaluate(`document.activeElement.textContent === 'Cancel'`))
  await screenshot('replacement-preview')
  const previewLayout = await until('preview focus at 360px / 200%', narrow)
  assert(previewLayout.visible && previewLayout.noHorizontalOverflow)
  await cdp.key('Tab')
  assert(await cdp.evaluate(`document.activeElement.textContent === 'Change association'`))
  await cdp.key('Tab')
  assert(await cdp.evaluate(`document.activeElement.textContent === 'Cancel'`))
  await screenshot('replacement-preview-360-at-200')
  await cdp.key('Escape')
  await until('cancel returns keyboard focus to association action', () => cdp.evaluate(`document.activeElement.matches(${JSON.stringify(applyBinding)})`))
  assert.deepEqual(readStore(fixture), before, 'Replacement cancel must not change any entry, history, or local binding')
  await screenshot('replacement-cancel-focus')
  await tabTo(ui, `${sync} button[aria-label="Close"]`)
  await cdp.key('Enter')
  await until('keyboard closes Data & Sync', async () => !(await visible(sync)))
  await cdp.setPageZoom(1)
  await cdp.setViewport(1440, 960)
  await probe(ui, fixture, fixture.workspaces[0], 'cross-A-after-filter-cancel', restoredMarkers)
  await probe(ui, fixture, fixture.workspaces[1], 'cross-B-after-filter-cancel', [globalPref.prefer, crossPref.prefer])
  report('cross-workspace-and-cancel.json', { entryId: card.entry_id, revision: card.revision, selection, preview, previewLayout, originalMeter, newMeter, cancelled: true })
}

const root = newRun()
console.log(`Evidence: ${root}`)
const legacy = product(args.legacy ?? lane)
const candidate = args.product ? product(args.product) : legacy
const integrated = Boolean(args.product)
const check = (name, details) => {
  checks.push({ name, details }); writeJson(join(root, 'checks.json'), checks); console.log(`Observed ${name}`)
}
const checks = []
const outcome = (status, details) => writeJson(join(root, 'outcome.json'), { status, legacy, candidate, checks, ...details })
let stage = 'source'
try {
  const a = prepareProfile(root, 'source', [group, other], legacy, 'en')
  const db = prepareProfile(root, 'sqlite-destination', [target, unrelated], candidate, 'en')
  const jsonl = prepareProfile(root, 'jsonl-destination', [target, unrelated], candidate, 'en')
  const fixtureRows = [a, db, jsonl].flatMap(f => f.workspaces)
  assert.equal(new Set(fixtureRows.map(w => w.id)).size, fixtureRows.length)
  assert.equal(new Set(fixtureRows.map(w => w.path)).size, fixtureRows.length)
  const download = await runDesktop(a, 'source', port, async ui => {
    await probe(ui, a, a.workspaces[0], 'source-open-A', [])
    await openPanel(ui)
    for (const pref of prefs) await createPreference(ui, a, pref, true)
    await createPreference(ui, a, globalPref, false)
    await ui.screenshot('source-preferences')
    await probe(ui, a, a.workspaces[0], 'source-A', restoredMarkers)
    await probe(ui, a, a.workspaces[1], 'source-B', [globalPref.prefer])
    await openPanel(ui)
    return exportPackage(ui, a)
  })
  const source = readStore(a)
  assert.equal(source.schema, 3, '--legacy must link to a real v3 Taste product checkout')
  assert.equal(source.integrity, 'ok')
  assert.equal(source.entries.length, 3)
  assert.equal(source.revisions.length, 3)
  const [owner] = [...new Set(source.entries.filter(row => row.scope === 'workspace').map(row => row.repo_key))]
  assert(owner && source.entries.filter(row => row.scope === 'workspace').every(row => row.repo_key === owner))
  assert.equal(owner, 'repo_' + createHash('sha256').update(`local:${a.workspaces[0].path}`).digest('hex').slice(0, 16), 'Legacy group must come from the plain folder, not its ancestor Git metadata')
  writeJson(join(root, 'source-before.json'), source)
  check('real v3 Desktop created two locked pinned A cards and a global control; only A injects both cards')

  const opsText = readFileSync(download, 'utf8')
  const ops = parseLines(opsText)
  assert.deepEqual(ops.map(o => [o.entryId, o.revision]).sort(), source.entries.map(e => [e.entry_id, e.revision]).sort())
  assert(ops.every(o => o.kind === 'weir-taste-op' && o.formatVersion === 1 && o.entity === 'entry'))
  assert(fixtureRows.every(w => !opsText.includes(w.path) && !opsText.includes(w.id)), 'No local path or DSH workspace registration may travel in JSONL')
  writeJson(join(root, 'source-export.json'), { file: download, sha256: sha256(download), operations: ops.length, format: 1 })
  const cold = transferClosed(a, db, root)
  check('source quit cleanly; destination received only identical closed SQLite bytes; separate JSONL destination starts empty')
  assert(!existsSync(jsonl.db))

  for (const [leg, fixture] of [['sqlite', db], ['jsonl', jsonl]]) {
    stage = leg
    const first = await runDesktop(fixture, 'restore', port, async ui => {
      if (leg === 'jsonl') {
        await openPanel(ui)
        await loadPackage(ui, download)
      }
      const beforeA = await probe(ui, fixture, fixture.workspaces[0], `${leg}-before-A`, [globalPref.prefer])
      const beforeB = await probe(ui, fixture, fixture.workspaces[1], `${leg}-before-B`, [globalPref.prefer])
      const imported = readStore(fixture)
      ui.report('before-association.json', imported)
      assert.equal(imported.integrity, 'ok')
      assert.deepEqual(entryFacts(imported), entryFacts(source), 'Restore must preserve all entry IDs and revision numbers')
      if (leg === 'sqlite') assert.deepEqual(imported.revisions, source.revisions, 'Migration must preserve original revision IDs and snapshots')
      // A v1 JSONL op contains the current revision number, not the revision ID/history.
      // The import establishes local history, which must remain byte-for-byte stable afterwards.
      else assert.equal(imported.revisions.length, source.entries.length)
      assert(imported.device && source.device && (leg === 'sqlite' ? imported.device === source.device : imported.device !== source.device))
      await openPanel(ui)
      if (!integrated) {
        assert.equal(imported.schema, 3)
        await openSync(ui)
        const surface = await ui.cdp.evaluate(`(() => { const dialog = document.querySelector(${JSON.stringify(sync)}); return { text: dialog.innerText, controls: [...dialog.querySelectorAll('button')].map(b => b.ariaLabel ?? b.innerText) }; })()`)
        ui.report('baseline-data-sync.json', surface)
        assert(!surface.text.includes(group) && !/associat|link workspace/i.test(surface.controls.join(' ')), 'Baseline changed: no longer characterize it as missing the association surface')
        await ui.screenshot('baseline-data-sync-no-association')
        return { imported, beforeA, beforeB }
      }
      assert.equal(imported.schema, 4, 'Integrated product must have the v3→v4 owner migration')
      await associate(ui, leg === 'sqlite' ? 2 : 1)
      const associated = readStore(fixture)
      ui.report('after-association.json', associated)
      assert.deepEqual(associated.entries, imported.entries, 'Local association must not rewrite entries')
      assert.deepEqual(associated.revisions, imported.revisions, 'Local association must not change the restored revision history')
      await probe(ui, fixture, fixture.workspaces[0], `${leg}-associated-A`, restoredMarkers, beforeA)
      await probe(ui, fixture, fixture.workspaces[1], `${leg}-associated-B`, [globalPref.prefer], beforeB)
      check(`${leg}: the existing A session now injects both workspace cards after one UI association; B stays global-only`)
      return { imported, beforeA, beforeB }
    })
    check(`${leg}: same IDs/revisions, independently restored; before any association both destinations inject only global`, { schema: first.imported.schema, sessionA: first.beforeA, sessionB: first.beforeB })
    await runDesktop(fixture, 'restart', port, async ui => {
      // Fresh sessions after a cold reboot prove the profile binding, not a
      // remembered session projection from the pre-association turns.
      await probe(ui, fixture, fixture.workspaces[0], `${leg}-restart-A`, integrated ? restoredMarkers : [globalPref.prefer])
      await probe(ui, fixture, fixture.workspaces[1], `${leg}-restart-B`, [globalPref.prefer])
      const reopened = readStore(fixture)
      ui.report('after-restart.json', reopened)
      assert.deepEqual(reopened.entries, first.imported.entries)
      assert.deepEqual(reopened.revisions, first.imported.revisions)
      await openPanel(ui)
      await openSync(ui)
      await ui.screenshot('data-sync-after-restart')
      if (integrated && leg === 'sqlite') {
        await closeSync(ui)
        await crossWorkspaceAndCancel(ui, fixture)
        check('A→B UI creation and filter preserve A runtime scope; Escape cancels occupied-target replacement with no write')
      }
    })
    check(`${leg}: cold restart ${integrated ? 'keeps single association effective in A only' : 'does not make the old path-keyed cards effective'}`)
  }
  assert.deepEqual(digest(a), cold, 'Destinations must not change the closed source SQLite file')
  if (integrated) outcome('PASS', {})
  else {
    const missing = 'Needs integrated v3→v4 owner migration, registry-backed local workspace resolution, and a real Data & Sync pending-group/target/confirm surface. Baseline v3 restores the cards but cannot associate them to the relocated plain folder.'
    outcome('BLOCKED', { missing })
    console.log(`BLOCKED: ${missing}`)
    process.exitCode = 2
  }
} catch (error) {
  outcome('FAIL', { stage, error: error.stack })
  throw error
}
