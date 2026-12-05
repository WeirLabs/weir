import { randomUUID } from 'node:crypto'
import { TasteContractError, canonicalText } from './contracts.js'

const columns = {
  caseId: 'case_id', rootSessionId: 'root_session_id', callId: 'call_id', workspaceKey: 'workspace_key',
  questions: 'questions_json', proposedAnswers: 'proposed_answers_json', finalAnswers: 'final_answers_json',
  rationale: 'rationale', citedEntryIds: 'cited_entry_ids_json', state: 'state', graceMs: 'grace_ms',
  graceDeadlineAt: 'grace_deadline_at', feedbackState: 'feedback_state', correctionNote: 'correction_note',
  createdAt: 'created_at', updatedAt: 'updated_at',
}
const mutableFields = ['state', 'graceDeadlineAt', 'finalAnswers', 'feedbackState', 'correctionNote']
const names = Object.values(columns)
const encode = (column, value) => column.endsWith('_json') && value !== null ? JSON.stringify(value) : value
const decode = row => row ? Object.fromEntries(Object.entries(columns).map(([key, column]) => [key,
  column.endsWith('_json') ? JSON.parse(row[column]) : row[column]])) : null
const get = (db, caseId) => decode(db.prepare('SELECT * FROM auto_answer_cases WHERE case_id=?').get(caseId))

export class TasteAutoAnswerStore {
  constructor(database) { this.database = database }

  createCase({ rootSessionId, callId, workspaceKey = '', questions, proposedAnswers, rationale, citedEntryIds, graceMs }, { guard } = {}) {
    const id = canonicalText(rootSessionId, 'rootSessionId', 128)
    const call = callId == null ? null : canonicalText(callId, 'callId', 256)
    return this.database.write(db => {
      if (guard && !guard()) return null
      const now = Date.now()
      const row = { caseId: randomUUID(), rootSessionId: id, callId: call, workspaceKey, questions, proposedAnswers,
        finalAnswers: null, rationale, citedEntryIds, state: 'grace_countdown', graceMs, graceDeadlineAt: now + graceMs,
        feedbackState: 'none', correctionNote: null, createdAt: now, updatedAt: now }
      const result = db.prepare(`INSERT INTO auto_answer_cases (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
        ON CONFLICT(root_session_id, call_id) DO NOTHING`)
        .run(...Object.entries(columns).map(([key, column]) => encode(column, row[key])))
      if (!result.changes) throw new TasteContractError('CASE_CONFLICT', 'A card already exists for this question call.')
      return row
    })
  }

  getCase(caseId) { return get(this.database.db, canonicalText(caseId, 'caseId', 128)) }

  caseForCall({ rootSessionId, callId }) {
    return decode(this.database.db.prepare('SELECT * FROM auto_answer_cases WHERE root_session_id=? AND call_id=?').get(
      canonicalText(rootSessionId, 'rootSessionId', 128), canonicalText(callId, 'callId', 256)))
  }

  listCases({ rootSessionId, limit = 100 } = {}) {
    const filter = rootSessionId === undefined ? [] : [canonicalText(rootSessionId, 'rootSessionId', 128)]
    if (!Number.isSafeInteger(limit) || limit < 0) throw new TasteContractError('INVALID_INPUT', 'limit must be a nonnegative integer.')
    return this.database.db.prepare(`SELECT * FROM auto_answer_cases ${filter.length ? 'WHERE root_session_id=?' : ''}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...filter, Math.min(200, limit)).map(decode)
  }

  // The guard and side effects run under the same serialized transaction as the
  // transition; losing a race must not count an application or any feedback.
  transitionCase(caseId, expectedStates, patch, { guard, effect } = {}) {
    const id = canonicalText(caseId, 'caseId', 128)
    return this.database.write(db => {
      const current = get(db, id)
      if (!current || !expectedStates.includes(current.state) || (guard && !guard(current))) return null
      const fields = mutableFields.filter(key => Object.hasOwn(patch, key))
      const assignments = fields.map(key => `${columns[key]}=?`)
      const values = fields.map(key => encode(columns[key], patch[key]))
      // An immediate click and the creation can share a wall-clock millisecond.
      const updatedAt = Math.max(Date.now(), current.updatedAt + 1)
      db.prepare(`UPDATE auto_answer_cases SET ${[...assignments, 'updated_at=?'].join(', ')} WHERE case_id=?`)
        .run(...values, updatedAt, id)
      effect?.(db, current)
      return get(db, id)
    })
  }

  recoverInterruptedCases() { return this.database.write(recoverInterruptedCases) }
}

// Also called inside the schema-open transaction, before the connection is exposed.
export function recoverInterruptedCases(db) {
  return Number(db.prepare(`UPDATE auto_answer_cases SET state='interrupted', grace_deadline_at=NULL,
    final_answers_json=NULL, updated_at=MAX(updated_at+1, ?) WHERE state IN ('grace_countdown', 'held')`).run(Date.now()).changes)
}
