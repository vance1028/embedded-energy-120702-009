// 只增账本：注记来源与导出回执一经交付即不可变。
//
// 持久化采用 append-only JSONL：引擎重启后重放即可重建。任何新帧、新世代、
// 缓冲复用都只追加新记录，绝不改写或覆盖已交付的 mark / receipt。

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

export class Ledger {
  constructor({ dir = null } = {}) {
    this.dir = dir
    this.entries = []
    this.marks = new Map()
    this.receipts = new Map()
    this.disclosures = new Map()
    this.consents = []
    this.liveSessions = new Map()
    this.seq = 0
  }

  static async open(dir) {
    const ledger = new Ledger({ dir })
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'ledger.jsonl')
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return ledger
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const entry = JSON.parse(trimmed)
      ledger.#replay(entry)
    }
    return ledger
  }

  #replay(entry) {
    this.entries.push(entry)
    this.seq = Math.max(this.seq, entry.seq ?? 0)
    const { kind, record } = entry
    if (kind === 'mark') this.marks.set(record.id, record)
    else if (kind === 'receipt') this.receipts.set(record.id, record)
    else if (kind === 'disclosure') this.disclosures.set(record.id, record)
    else if (kind === 'consent') this.consents.push(record)
    else if (kind === 'live') this.liveSessions.set(record.id, record)
  }

  async append(kind, record) {
    const frozen = deepFreeze(structuredClone(record))
    const entry = { seq: ++this.seq, kind, record: frozen }
    this.#replay(entry)
    if (this.dir) {
      await mkdir(this.dir, { recursive: true })
      await appendFile(path.join(this.dir, 'ledger.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
    }
    return frozen
  }

  getMark(idOrSequence) {
    if (this.marks.has(idOrSequence)) return this.marks.get(idOrSequence)
    return this.marks.get(`mark-${idOrSequence}`) ?? null
  }

  getReceipt(id) {
    return this.receipts.get(id) ?? null
  }

  marksFor(markId) {
    return [...this.receipts.values()].filter(r => r.markId === markId)
  }

  snapshot() {
    return {
      seq: this.seq,
      marks: [...this.marks.values()].map(m => ({ id: m.id, sequence: m.sequence, at: m.at })),
      receipts: [...this.receipts.values()].map(r => ({ id: r.id, markId: r.markId, strategy: r.strategy, totalBytes: r.totalBytes, status: r.status })),
      disclosures: [...this.disclosures.values()].map(d => ({ id: d.id, markId: d.markId, status: d.status })),
      consents: this.consents.length,
      liveSessions: [...this.liveSessions.values()].map(s => ({ id: s.id, status: s.status, allowsGap: s.allowsGap })),
    }
  }
}
