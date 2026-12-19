#!/usr/bin/env node
// Release orchestrator for weir-harness (docs/contributing/releasing.md).
//
//   node scripts/release.mjs <X.Y.Z> [--dry-run] [--skip-it]
//
// Sequence: release preconditions → native Desktop evidence when required →
// CHANGELOG and manifest writes → check, unit and integration gates → commit → tag.
// npm publication runs only through GitHub Actions after main and the tag are pushed.
// --no-publish is accepted as a deprecated no-op.
// --dry-run computes everything in memory, still runs the gates, and never
// writes files, commits, tags, or publishes.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireUpgradeEvidence } from './release-upgrade-evidence.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CHANGELOG = join(ROOT, 'CHANGELOG.md')
const MANIFEST = join(ROOT, 'plugins/weir-harness/package.json')

// ---------- pure logic (unit-tested) ----------
export const USAGE = 'usage: node scripts/release.mjs <X.Y.Z> [--dry-run] [--skip-it]'

export function parseReleaseArgs(args) {
  const flags = new Set(args.filter(a => a.startsWith('--')))
  return {
    versionArg: args.find(a => !a.startsWith('--')),
    dryRun: flags.has('--dry-run'),
    skipIt: flags.has('--skip-it'),
    warnings: flags.has('--no-publish')
      ? ['--no-publish is deprecated and has no effect; npm publication runs only through GitHub Actions.']
      : [],
  }
}

export function releaseCompletion(tag, { dryRun = false } = {}) {
  const handoff = [
    '  git push origin main',
    `  git push origin ${tag}`,
    'GitHub Actions will publish the npm package with OIDC Trusted Publishing and create the GitHub Release.',
  ]
  if (dryRun) {
    return [
      'dry-run complete: all gates green. No files were written and no commit or tag was created.',
      `A real run would create the release commit and tag ${tag}, then hand off to GitHub:`,
      ...handoff,
    ].join('\n')
  }
  return [
    `release ${tag} prepared: release commit and tag created.`,
    'Push the release to GitHub:',
    ...handoff,
  ].join('\n')
}

export function parseVersion(input) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(input ?? '').trim())
  if (!m) throw new Error(`invalid version "${input}": releases use exact X.Y.Z (no range, no prerelease)`)
  return { major: +m[1], minor: +m[2], patch: +m[3], text: `${+m[1]}.${+m[2]}.${+m[3]}` }
}

export function finalizeChangelog(text, version, date) {
  const head = /^## \[Unreleased\]\s*$/m.exec(text)
  if (!head) throw new Error('CHANGELOG has no "## [Unreleased]" section')
  const rest = text.slice(head.index + head[0].length)
  const next = /^## \[/m.exec(rest)
  const body = (next ? rest.slice(0, next.index) : rest).trim()
  if (!body) throw new Error('CHANGELOG Unreleased section is empty — nothing to release')
  const tail = next ? rest.slice(next.index) : ''
  return text.slice(0, head.index)
    + '## [Unreleased]\n\n'
    + `## [${version}] - ${date}\n\n`
    + body + '\n\n'
    + tail.replace(/^\n+/, '')
}

export function bumpManifestVersion(text, version) {
  if (!/"version"\s*:\s*"[^"]+"/.test(text)) throw new Error('manifest has no "version" field')
  return text.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${version}"`)
}

export function today(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

// ---------- shell helpers ----------

function pnpmCommand() {
  if (process.env.WEIR_PNPM) return { cmd: process.execPath, base: [process.env.WEIR_PNPM] }
  const bundled = join(homedir(), '.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
  if (existsSync(bundled)) return { cmd: process.execPath, base: [bundled] }
  return { cmd: 'pnpm', base: [] }
}

function run(cmd, args, label) {
  console.log(`\n=== ${label}: ${cmd} ${args.join(' ')}`)
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit' })
}

function runPnpm(args, label) {
  const { cmd, base } = pnpmCommand()
  run(cmd, [...base, ...args], label)
}

function gitClean() {
  const out = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim()
  return out === ''
}

// ---------- main ----------

export async function main(argv) {
  const { versionArg, dryRun, skipIt, warnings } = parseReleaseArgs(argv.slice(2))
  if (!versionArg) {
    console.error(USAGE)
    return 2
  }
  for (const warning of warnings) console.warn(`warning: ${warning}`)
  const version = parseVersion(versionArg).text
  const tag = `v${version}`

  // 1. preconditions
  if (!gitClean()) throw new Error('worktree is not clean — commit or stash everything before releasing')
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', tag], { cwd: ROOT, stdio: 'pipe' })
    throw new Error(`tag ${tag} already exists`)
  } catch (e) {
    if (e.status !== 1) throw e // status 1 = tag absent, as required
  }

  // 2. Compute the release in memory, then check evidence before any writes.
  const currentManifest = readFileSync(MANIFEST, 'utf8')
  const previous = JSON.parse(currentManifest).version
  if (typeof previous !== 'string' || parseVersion(previous).text !== previous || previous === version) {
    throw new Error('Expected a distinct X.Y.Z version in the current release manifest')
  }
  const manifest = bumpManifestVersion(currentManifest, version)
  const changelog = finalizeChangelog(readFileSync(CHANGELOG, 'utf8'), version, today())
  const evidence = process.env.WEIR_UPGRADE_EVIDENCE
  const historical = version === '2.7.5' || (previous === '2.7.6' && version === '3.0.0')
  if (historical || evidence !== undefined) {
    const { digest, integrity, fresh } = requireUpgradeEvidence(evidence, {
      version, previous, product: dirname(MANIFEST), manifest,
    })
    const proof = fresh ? 'fresh install on DSH 0.3.0-rc.1' : 'upgrade matrix'
    console.log(`\n=== precheck: native Desktop ${proof} verified (sha256:${digest}; tarball ${integrity})`)
  } else {
    console.log('\n=== precheck: native Desktop evidence not required')
  }
  console.log(`release ${tag}: CHANGELOG finalized, manifest bumped to ${version}${dryRun ? ' (dry-run: not writing)' : ''}`)

  // 3. write (skipped in dry-run)
  if (!dryRun) {
    writeFileSync(CHANGELOG, changelog)
    writeFileSync(MANIFEST, manifest)
  }

  // 4. gates (always run, even in dry-run)
  runPnpm(['--filter', 'weir-harness', 'run', 'check'], 'gate: static check')
  runPnpm(['--filter', 'weir-harness', 'test'], 'gate: unit tests')
  if (skipIt) console.log('\n=== gate: integration tests SKIPPED (--skip-it)')
  else runPnpm(['--filter', 'weir-test-harness', 'run', 'test:integration'], 'gate: integration tests')

  if (dryRun) {
    console.log(`\n${releaseCompletion(tag, { dryRun: true })}`)
    return 0
  }

  // 5. commit + tag (lightweight, matching existing tag convention)
  run('git', ['add', 'CHANGELOG.md', 'plugins/weir-harness/package.json'], 'stage release files')
  run('git', ['commit', '-m', `chore: release ${tag}`], 'release commit')
  run('git', ['tag', tag], 'tag')

  console.log(`\n${releaseCompletion(tag)}`)
  return 0
}

const invokedAsScript = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1])
if (invokedAsScript) {
  main(process.argv).then(code => process.exit(code), err => { console.error(`\nrelease aborted: ${err.message}`); process.exit(1) })
}
