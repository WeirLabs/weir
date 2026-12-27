import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lastOfRole, textChunks, toolCallChunks } from '../mock-kit.js'
import { WEIR_BUILTIN_SKILLS } from '../../../weir-harness/src/capabilities/skill-builtin-migration.js'

export default ['OFF', 'LEAK', 'HOST', 'OFFICE', 'MIGRATION'].map(mode => ({
  id: `skill-composition-${mode.toLowerCase()}`,
  prompt: 'Probe preset skill composition.',
  env: { WEIR_IT_SKILL_COMPOSITION: mode },
  decide(options) {
    if (!options.tools?.some(tool => tool.name === 'skill_composition_probe') || lastOfRole(options, 'tool') ||
        options.messages?.some(message => message.content?.some?.(block => block.text?.includes('Verify skill composition.')))) return textChunks('composition verified')
    return toolCallChunks('skill_composition_probe', {})
  },
  observe(obs) { return { compositionProbeServed: obs.toolNames.includes('skill_composition_probe') } },
  assert(run) {
    let report
    try { report = JSON.parse(readFileSync(join(run.ws, `skill-composition-${mode.toLowerCase()}.json`), 'utf8')) } catch {}
    if (mode === 'OFFICE' && report?.officeUnavailable) {
      const { missing, providers, registered, complete, tools } = report.officeUnavailable
      const verified = report.mode === mode && report.officeVersion === 4 && !report.error && run.code === 0 &&
        report.created === 'weir-it-selection' && !report.roster?.broken && report.builtinMigration?.ok === true &&
        registered === false && complete === true && JSON.stringify(missing) === '["office"]' &&
        Array.isArray(providers) && !providers.includes('dsh-office') &&
        Array.isArray(report.inventory) && !report.inventory.some(c => c?.provider === 'dsh-office') &&
        ['host', 'preset', 'agent'].every(key => tools?.[key]?.listed === 0 && tools[key].missing === 3)
      if (!verified) return run.check('independent Office absence evidence is complete', false)
      run.skip('optional Office capability unavailable in this environment', `missing=${JSON.stringify(missing)} providers=${JSON.stringify(providers)}`)
      return
    }
    run.check('real preset agents.create succeeds', report?.created === 'weir-it-selection' && !report?.roster?.broken && !report?.error, JSON.stringify(report))
    if (mode === 'MIGRATION') {
      const reason = report?.migration?.inventoryError ?? ''
      run.check('migration check rejects the corrupted builtin root with a visible reason', reason.includes('Weir builtin skill migration check failed') && reason.includes('missing skills: debugging'), JSON.stringify(report?.migration))
      run.check('provider status exposes the migration failure', report?.migration?.status?.error?.includes('Weir builtin skill migration check failed') === true, JSON.stringify(report?.migration?.status))
      const served = report?.migration?.live?.all ?? []
      run.check('fail closed serves neither builtin nor fixture skills', !served.some(name => WEIR_BUILTIN_SKILLS.includes(name) || name === 'selected-fixture'), JSON.stringify(report?.migration?.live))
      run.check('no invalid preset diagnostic', !`${run.stdout} ${run.stderr}`.includes('agent-preset/invalid'))
      run.check('headless exits cleanly', run.code === 0 || run.code === null, `code=${run.code}`)
      return
    }
    run.check('first-run builtin migration check passes on the real bundle', report?.builtinMigration?.ok === true, JSON.stringify(report?.builtinMigration))
    const labeled = WEIR_BUILTIN_SKILLS.map(name => report?.inventory?.find(c => c.name === name))
    run.check('all 11 builtin skills keep the pre-migration name/source/rank labels', labeled.every(c => c && c.scope === 'weir-builtin' && c.source === 'custom' && c.rank === 300), JSON.stringify(labeled))
    // The recorded Office trace predates RC1's single bundled skill.
    const legacyOffice = mode === 'OFFICE' && report?.officeVersion === undefined
    const selected = legacyOffice ? 'office-docx' : mode === 'OFFICE' ? 'office' : 'selected-fixture'
    const unselected = legacyOffice ? 'office-pptx' : 'unselected-fixture'
    const leaks = mode === 'LEAK' || mode === 'HOST'
    for (const surface of ['model', 'slash']) {
      run.check(`${surface}: selected is visible`, report?.live?.[surface]?.includes(selected), JSON.stringify(report?.live))
      for (const state of ['empty', 'live', 'cold', 'revoked']) run.check(`${state} ${surface}: unselected ${leaks ? 'leaks in control' : 'is denied'}`, report?.[state]?.[surface]?.includes(unselected) === leaks, JSON.stringify(report?.[state]))
    }
    const liveOffice = mode === 'OFFICE' && report?.officeVersion === 4
    const load = report?.loads?.[selected]
    const loaded = liveOffice ? load?.loaded === true : typeof load?.content === 'string'
    run.check('selected loader succeeds', loaded, JSON.stringify(report?.loads))
    run.check('unselected loader matches composition', liveOffice ? report?.loads?.[unselected]?.denied === true : leaks ? typeof report?.loads?.[unselected]?.content === 'string' : report?.loads?.[unselected]?.error?.includes(legacyOffice ? 'not available for model invocation' : 'unknown or no longer available'), JSON.stringify(report?.loads))
    run.check('real pre-step slash consumer respects selection', report?.consumer?.includes(selected) && report?.consumer?.includes(unselected) === leaks, JSON.stringify(report?.consumer))
    run.check('host-only filesystem visibility matches control', report?.global?.model?.includes('unselected-fixture') === (mode === 'HOST'), JSON.stringify(report?.global))
    run.check('catalog excludes unselected in OFF composition', leaks || (report?.catalog?.includes(selected) && !report.catalog.includes(unselected)), JSON.stringify(report?.catalog))
    if (mode === 'OFFICE') {
      const bundled = report?.inventory?.filter(c => c.provider === 'dsh-office' && c.source === 'bundled').map(c => c.name).sort()
      const expected = legacyOffice ? ['office-docx', 'office-pptx', 'office-xlsx'] : ['office']
      run.check('all raw host Office candidates are bundled inventory entries', JSON.stringify(bundled) === JSON.stringify(expected), JSON.stringify(bundled))
      const denied = (state, name) => report?.[state]?.all?.some(c => c.name === name && c.invocation.modelInvocable === false && c.invocation.userInvocable === false)
      run.check('unselected Office shadow denies both invocation paths', legacyOffice
        ? expected.slice(1).every(name => denied('live', name))
        : denied('empty', selected) && denied('revoked', selected))
      run.check('selected Office definition loads its validated body', loaded && (liveOffice || load.content.length > 0), JSON.stringify(load))
      if ([3, 4].includes(report?.officeVersion)) {
        const docs = report.documentTools
        const expectedTools = ['document_convert', 'document_recalculate', 'document_render']
        if (report.officeVersion === 4) {
          run.check('native slash delivery opens both gates', JSON.stringify(docs?.slash) === JSON.stringify(expectedTools) && docs.slashDenials.length === 0, JSON.stringify(docs))
          run.check('selection and reselection without delivery deny both gates', docs?.reselected?.length === 0 &&
            [docs.selectedDenials, docs.reselectedDenials].every(names => JSON.stringify(names) === JSON.stringify(expectedTools)), JSON.stringify(docs))
          run.check('original Python environment survives the loader', load?.environment === true)
          run.check('next requests follow slash, reselection and tool delivery', docs?.reselectedRequest?.length === 0 &&
            [docs.slashRequest, docs.loadedRequest].every(names => JSON.stringify(names) === JSON.stringify(expectedTools)), JSON.stringify(docs))
        }
        run.check('document tools are hidden before Office loads', docs?.empty?.length === 0 && docs?.selected?.length === 0, JSON.stringify(docs))
        run.check('successful bundled Office load activates all three document tools', JSON.stringify(docs?.loaded) === JSON.stringify(expectedTools), JSON.stringify(docs))
        run.check('revocation immediately hides activated document tools', docs?.revoked?.length === 0, JSON.stringify(docs))
        run.check('successful custom office load cannot expose document tools', docs?.customLoaded === true && docs?.custom?.length === 0, JSON.stringify(docs))
        run.check('execution guards allow bundled Office and deny revoked and custom selections', docs?.loadedDenials?.length === 0
          && [docs.revokedDenials, docs.customDenials].every(names => JSON.stringify(names) === JSON.stringify(expectedTools)), JSON.stringify(docs))
      }
    }
    run.check('no invalid preset diagnostic', !`${run.stdout} ${run.stderr}`.includes('agent-preset/invalid'))
    run.check('headless exits cleanly', run.code === 0 || run.code === null, `code=${run.code}`)
  },
}))
