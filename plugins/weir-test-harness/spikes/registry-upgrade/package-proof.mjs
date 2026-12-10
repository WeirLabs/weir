import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const name = 'weir-harness'
const published = {
  '2.7.3': 'sha512-PfaqunGdayFR3IqeeqbHB+FovSwyEB2MRkB8h5meYK+WVfhKoOxSwsQCEXRIcydyKsKCQd8cK2Va4oae2tWARg==',
  '2.7.4': 'sha512-rZGA92+ewXiGPp1186IZ4Auc8DBAgy5u8S1EWO7hFYYFRyVJezIZlHJJznK5VH8Rftu99PWXGQoMxKIUZe9O6Q==',
}
const hash = (algorithm, bytes, encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding)

function contents(root) {
  assert(lstatSync(root).isDirectory(), 'Expected a real package directory')
  const files = {}
  function walk(dir, relative = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const key = relative + entry.name
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path, key + '/')
      else {
        assert(entry.isFile(), `Unexpected non-file package member: ${key}`)
        files[key] = hash('sha256', readFileSync(path))
      }
    }
  }
  walk(root)
  return files
}

export async function pinPackage({ root, registry, version, integrity, metadata }) {
  const spec = metadata.versions?.[version]
  assert(spec?.name === name && spec.version === version, `Missing exact ${name}@${version} registry metadata`)
  const { dist } = spec
  const expected = published[version] ?? integrity
  assert.match(expected ?? '', /^sha512-[A-Za-z0-9+/]{86}==$/, `Supply an independently pinned SHA-512 integrity for ${name}@${version}`)
  if (integrity) assert.equal(integrity, expected, 'Pin disagrees with the published artifact')
  assert.equal(dist.integrity, expected, 'Registry advertised a different integrity than the pin')
  const url = new URL(`${name}/-/${name}-${version}.tgz`, registry)
  assert.equal(dist.tarball, url.href, 'Exact-version tarball must come from the selected registry')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  assert(response.ok, `Could not read pinned tarball: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(`sha512-${hash('sha512', bytes, 'base64')}`, expected, 'Tarball bytes do not match pinned integrity')
  const dir = join(root, 'pinned', version)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const archive = join(dir, `${name}.tgz`)
  writeFileSync(archive, bytes, { flag: 'wx' })
  execFileSync('/usr/bin/tar', ['-xf', archive, '-C', dir], { cwd: dir, timeout: 10_000 })
  const extracted = join(dir, 'package')
  const manifest = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, version)
  const files = contents(extracted)
  return { url: url.href, integrity: expected, files }
}

export function checkPackage(installed, expected) {
  const files = contents(installed)
  for (const [path, digest] of Object.entries(expected.files)) assert.equal(files[path], digest, `Installed package differs at ${path}`)
  assert.equal(Object.keys(files).length, Object.keys(expected.files).length, 'Installed package contains unpinned files')
  return { integrity: expected.integrity, fileCount: Object.keys(files).length }
}
