import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readAuditTail } from '../src/shared/terminal-evidence.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from './helpers.js'
import { createAudit } from '../src/shared/audit.js'

describe('shared audit channel', () => {
  it('emits a cordis event and mirrors a JSONL line to .weir/audit.jsonl', async () => {
    const emitted = []
    const ctx = { emit: (type, record) => emitted.push({ type, record }) }
    const cwd = mkdtempSync(join(tmpdir(), 'weir-audit-'))
    try {
      const audit = createAudit(ctx)
      const receipt = audit({ id: 's1', header: { cwd } }, 'test-event', { foo: 'bar' })

      expect(emitted).toHaveLength(1)
      expect(emitted[0].type).toBe('weir/test-event')
      expect(emitted[0].record.session).toBe('s1')
      expect(emitted[0].record.data).toEqual({ foo: 'bar' })

      expect((await receipt).ok).toBe(true)
      const lines = readFileSync(join(cwd, '.weir', 'audit.jsonl'), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(1)
      const record = JSON.parse(lines[0])
      expect(record.type).toBe('weir/test-event')
      expect(record.session).toBe('s1')
      expect(record.data).toEqual({ foo: 'bar' })
      expect(typeof record.time).toBe('number')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('anchors the JSONL mirror at an explicit root instead of the session cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weir-audit-root-'))
    const cwd = mkdtempSync(join(tmpdir(), 'weir-audit-cwd-'))
    try {
      const audit = createAudit({ emit: () => {} })
      await audit({ id: 's9', header: { cwd } }, 'worktree/open', { lane: 'a-001' }, { root })
      const record = JSON.parse(readFileSync(join(root, '.weir', 'audit.jsonl'), 'utf8').trim())
      expect(record.type).toBe('weir/worktree/open')
      expect(record.data).toEqual({ lane: 'a-001' })
      expect(() => readFileSync(join(cwd, '.weir', 'audit.jsonl'))).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('stays silent when the session has no cwd', () => {
    const emitted = []
    const audit = createAudit({ emit: (type, record) => emitted.push({ type, record }) })
    audit({ id: 's2', header: {} }, 'no-cwd', { a: 1 })
    expect(emitted).toHaveLength(1) // cordis emit still fires; file is skipped
  })

  it('never throws on emit or file failures', () => {
    const audit = createAudit({
      emit: () => {
        throw new Error('bus down')
      },
    })
    // cwd pointing at a path that cannot be created (a file as directory)
    audit({ id: 's3', header: { cwd: '/dev/null/impossible' } }, 'resilient', { b: 2 })
    audit(undefined, 'resilient-too')
  })

  it('snapshots non-JSON payloads to null instead of throwing', () => {
    const emitted = []
    const audit = createAudit({ emit: (type, record) => emitted.push({ type, record }) })
    const circular = {}
    circular.self = circular
    audit({ id: 's4', header: {} }, 'circular', circular)
    expect(emitted[0].record.data).toBeNull()
  })
})

it('limits observation work, counts failures without recursion and reserves space for supervision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-audit-pressure-'))
  let emits = 0
  let accessed = false
  const audit = createAudit({ emit() { if (++emits === 1) audit(null, 'nested', {}, { root }) } })
  try {
    const skipped = await audit(null, 'large', { raw: 'x'.repeat(300000), get content() { accessed = true } }, { root })
    expect(accessed).toBe(false)
    expect(emits).toBe(1)
    expect(skipped.ok).toBe(false)
    const attempts = Array.from({ length: 130 }, (_, n) => audit(null, 'test', { n }, { root }))
    const critical = audit(null, 'supervision/settle', { kind: 'settle', childId: 'c', status: 'completed' }, { root })
    expect((await critical).ok).toBe(true)
    expect((await Promise.all(attempts)).filter(r => !r.ok).length > 0).toBe(true)
    expect(audit.stats().dropped > 0).toBe(true)
    expect(audit.stats().recursive).toBe(1)
    expect(JSON.parse(readFileSync(join(root, '.weir', 'audit.jsonl'), 'utf8').trim().split('\n').at(-1)).type).toBe('weir/supervision/settle')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('does not recreate a missing workspace when the delayed writer runs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'weir-audit-missing-'))
  try {
    const audit = createAudit({ emit() {} })
    const result = await audit(null, 'test', {}, { root: join(cwd, 'gone') })
    expect(result.ok).toBe(false)
    expect(audit.stats().failed).toBe(1)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

it('confirms independent ordered lines without committing an unterminated predecessor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-audit-break-'))
  mkdirSync(join(root, '.weir'))
  const file = join(root, '.weir', 'audit.jsonl')
  const audit = createAudit({ emit() {} })
  const session = { id: 'p', header: { cwd: root } }
  try {
    for (const fragment of ['{"kind":"terminate"}', '{"kind":"resu']) {
      const prior = Buffer.from('{"keep":true}\n' + fragment)
      writeFileSync(file, prior)
      const done = await Promise.all(['spawn', 'seal'].map(kind => audit(session, `supervision/${kind}`, { kind })))
      expect(done.map(row => row.ok)).toEqual([true, true])
      const tail = await readAuditTail(file)
      expect(tail.records.map(row => row.data?.kind ?? row)).toEqual([{ keep: true }, 'spawn', 'seal'])
      expect(tail.partial).toBe(true)
      expect(readFileSync(file).subarray(0, prior.length).equals(prior)).toBe(true)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('does not confirm a record too large to read back with both line boundaries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-audit-limit-'))
  try {
    const audit = createAudit({ emit() {} })
    await audit(null, 'test', {}, { root })
    const overhead = JSON.stringify({ time: Date.now(), session: null, type: 'weir/test', data: '' }).length
    const receipt = await audit(null, 'test', 'x'.repeat(256 * 1024 - overhead), { root })
    expect(receipt.ok).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
