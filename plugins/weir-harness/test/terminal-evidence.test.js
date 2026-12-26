import { describe, expect, it } from './helpers.js'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditFilePathOf, readAuditTail, readChildFinalText } from '../src/shared/terminal-evidence.js'

describe('auditFilePathOf', () => {
  it('returns null when the session carries no cwd', () => {
    expect(auditFilePathOf(undefined)).toBeNull()
    expect(auditFilePathOf({})).toBeNull()
    expect(auditFilePathOf({ header: {} })).toBeNull()
  })

  it('returns null for a non-string or empty cwd', () => {
    expect(auditFilePathOf({ header: { cwd: 42 } })).toBeNull()
    expect(auditFilePathOf({ header: { cwd: null } })).toBeNull()
    expect(auditFilePathOf({ header: { cwd: '' } })).toBeNull()
  })

  it('joins the audit JSONL path under the session cwd', () => {
    expect(auditFilePathOf({ header: { cwd: '/tmp/work' } })).toBe(join('/tmp/work', '.weir', 'audit.jsonl'))
  })
})

describe('readAuditTail', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'terminal-evidence-'))

  mkdirSync(join(tmp, '.weir'))
  const file = join(tmp, '.weir', 'audit.jsonl')
  it('returns [] when the file is missing', async () => {
    expect((await readAuditTail(file)).records).toEqual([])
  })

  it('returns [] for null/empty paths', async () => {
    expect((await readAuditTail(null)).records).toEqual([])
    expect((await readAuditTail('')).records).toEqual([])
  })

  it('returns [] for an empty file', async () => {
    writeFileSync(file, '')
    expect((await readAuditTail(file)).records).toEqual([])
  })

  it('parses records and skips blank and malformed lines', async () => {
    writeFileSync(file, `${JSON.stringify({ a: 1 })}\n\nnot-json\n${JSON.stringify({ b: 2 })}\n`)
    expect((await readAuditTail(file)).records).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('does not promote a parseable but unterminated final line or invalid UTF-8 to evidence', async () => {
    for (const suffix of [Buffer.from('{"status":"completed"}'), Buffer.from([123, 34, 255, 34, 58, 49, 125, 10])]) {
      writeFileSync(file, Buffer.concat([Buffer.from('{"keep":true}\n'), suffix]))
      const tail = await readAuditTail(file)
      expect(tail.partial).toBe(true)
      expect(tail.records).toEqual([{ keep: true }])
    }
  })
  it('drops a partial first line inside the tail window', async () => {
    // A record larger than the maxBytes window: the read starts mid-record, so
    // the leading partial line must be discarded rather than surfaced.
    const big = 'x'.repeat(400)
    writeFileSync(file, `${JSON.stringify({ big })}\n${JSON.stringify({ tail: true })}\n`)
    const records = (await readAuditTail(file, 64)).records
    expect(records).toEqual([{ tail: true }])
  })

  it('truncates to the maxBytes window', async () => {
    writeFileSync(file, `${JSON.stringify({ n: 1 })}\n${JSON.stringify({ n: 2 })}\n${JSON.stringify({ n: 3 })}\n`)
    const lineBytes = Buffer.byteLength(`${JSON.stringify({ n: 3 })}\n`)
    // Window starts 3 bytes into the middle record, so its partial head is
    // dropped and only the last record survives.
    const records = (await readAuditTail(file, lineBytes + 3)).records
    expect(records).toEqual([{ n: 3 }])
  })
})

it('rejects a dangling mirror and invalid byte budgets, not confirmed absence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-invalid-'))
  mkdirSync(join(root, '.weir'))
  const file = join(root, '.weir', 'audit.jsonl')
  for (const size of [Infinity, '42', 0, -1, 1.5]) expect((await readAuditTail(file, size)).code).toBe('INVALID')
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'missing'), file)
    expect((await readAuditTail(file)).code).toBe('UNAVAILABLE')
  }
})
describe('readChildFinalText', () => {
  const sessionQueryOf = (events) => ({ readSession: async () => ({ events }) })

  it('returns the last assistant/message text', async () => {
    const sessionQuery = sessionQueryOf([
      { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'question' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final answer' }] } } },
    ])
    expect(await readChildFinalText(sessionQuery, 'child-1')).toBe('final answer')
  })

  it('skips assistant messages with non-array content', async () => {
    const sessionQuery = sessionQueryOf([
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'earlier' }] } } },
      { type: 'assistant/message', data: { message: { content: 'string-content' } } },
    ])
    expect(await readChildFinalText(sessionQuery, 'child-1')).toBe('earlier')
  })

  it('returns null when no assistant message matches', async () => {
    const sessionQuery = sessionQueryOf([
      { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } },
    ])
    expect(await readChildFinalText(sessionQuery, 'child-1')).toBeNull()
  })

  it('returns null for an unreadable session', async () => {
    const sessionQuery = { readSession: async () => undefined }
    expect(await readChildFinalText(sessionQuery, 'child-1')).toBeNull()
  })
})

it('caps oversized tail requests and cancellation does not cancel another subscriber', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weir-budget-'))
  mkdirSync(join(root, '.weir'))
  const file = join(root, '.weir', 'audit.jsonl')
  writeFileSync(file, '{"old":true}\n' + 'x'.repeat(300000) + '\n{"last":true}\n{"broken":')
  const abort = new AbortController()
  const pending = readAuditTail(file, undefined, abort.signal)
  const active = readAuditTail(file, 1024 * 1024)
  abort.abort()
  expect((await pending).code).toBe('CANCELLED')
  const result = await active
  expect(result.records).toEqual([{ last: true }])
  expect(result.partial).toBe(true)
  expect((await readAuditTail(join(root, 'other'))).code).toBe('INVALID')
})
