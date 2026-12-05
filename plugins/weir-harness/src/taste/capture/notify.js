import { randomUUID } from 'node:crypto'

const kinds = ['trial_created', 'trial_promoted', 'locked_suggestion']

export class TasteNotificationFeed {
  #notifications = []
  #onNotify
  #closed = false

  constructor({ onNotify } = {}) { this.#onNotify = onNotify }

  record({ kind, entryId, summary }) {
    if (this.#closed || !kinds.includes(kind)) return null
    const record = { notificationId: randomUUID(), kind, entryId, summary, createdAt: Date.now(), acknowledged: false }
    this.#notifications.unshift(record)
    if (this.#notifications.length > 50) this.#notifications.pop()
    try { this.#onNotify?.({ ...record }) } catch { /* Observation cannot undo committed taste. */ }
    return { ...record }
  }

  list({ unacknowledgedOnly = false } = {}) {
    return this.#notifications.filter(item => unacknowledgedOnly !== true || !item.acknowledged).map(item => ({ ...item }))
  }

  ack(notificationId) {
    const record = this.#notifications.find(item => item.notificationId === notificationId)
    if (record) record.acknowledged = true
    return { notificationId, acknowledged: Boolean(record) }
  }

  close() {
    this.#closed = true
    this.#notifications.length = 0
    this.#onNotify = undefined
  }
}
