// 示波表缓冲与显示交付引擎（本地模拟）。
//
// 它通过 BoardClient 操作真实运行的 bench/board.mjs：
//   - 描述符状态先由板卡寄存器回读构成证据，再归一化为世代/完成区间视图；
//   - 帧抽取的样点通过 board read 从 RAM 取得；
//   - 注记把候选原始范围与样点副本写入只增账本，缓冲复用/重启都不能覆盖；
//   - 导出在 BufferPool 租约下读板卡并出具回执；子范围与整块两种锁法的
//     缺段清单、同意记录、缺口台账都在这里闭合；
//   - resolveMark(sequence) 用“当时真正读到的描述符 + 触摸绑定的屏扫描版本
//     + 导出回执”回答同一笔标记的具体范围，并可在缓冲被新世代复用后重查。

import { createHash } from 'node:crypto'
import {
  completedFromRemaining,
  descriptorViewFromHalf,
} from './descriptors.mjs'
import {
  generateLoadSamples,
  partitionRanges,
} from './samples.mjs'
import { createDisplayFrame, frameSummary, resolveTouch } from './screen.mjs'
import { Ledger } from './ledger.mjs'
import { BufferPool, NoFreeBuffer } from './buffer-pool.mjs'

const sha256 = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const bytesEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])

export class ConsentRequiredError extends Error {
  constructor(disclosureId, requiredKey, disclosure) {
    super(`CONSENT_REQUIRED:${requiredKey}`)
    this.name = 'ConsentRequiredError'
    this.code = 'consent-required'
    this.disclosureId = disclosureId
    this.requiredKey = requiredKey
    this.disclosure = disclosure
  }
}

export class UnknownMarkError extends Error {
  constructor(sequence) {
    super(`unknown-mark:${sequence}`)
    this.name = 'UnknownMarkError'
    this.code = 'unknown-mark'
  }
}

export class ScopeEngine {
  constructor({ board, contract, ledger = null, touchPixelWidth = 8 } = {}) {
    if (!board) throw new Error('ScopeEngine 需要 BoardClient')
    if (!contract) throw new Error('ScopeEngine 需要 contract（data/contract.json）')
    this.board = board
    this.contract = contract
    this.ledger = ledger ?? new Ledger()
    this.touchPixelWidth = touchPixelWidth ?? contract.display?.touchPixelWidth ?? 8

    this.frames = new Map()
    this.touches = new Map()
    this.telemetry = []
    this.evidence = []
    this.gaps = []
    this.disclosures = new Map()
    this.receipts = new Map()
    this.liveSessions = new Map()

    this.dmaHalves = []
    this.pool = null
    this.activeHalfIndex = 0
    this.frameVersion = contract.display?.frame ?? 19
    this.triggerSetting = null
    this.lastAt = 0
    this.initialized = false

    this.receiptCounter = 0
    this.disclosureCounter = 0
    this.gapCounter = 0
    this.evidenceCounter = 0
    this.liveCounter = 0
  }

  // 服务重启后从 JSONL 账本恢复历史记录（工作副本可变，租约状态仍以当前板卡为准）。
  loadHistory(ledger) {
    for (const [id, record] of ledger.marks) this.ledger.marks.set(id, structuredClone(record))
    for (const [id, record] of ledger.receipts) this.receipts.set(id, structuredClone(record))
    for (const [id, record] of ledger.disclosures) this.disclosures.set(id, structuredClone(record))
    for (const session of ledger.liveSessions.values()) this.liveSessions.set(session.id, structuredClone(session))
  }

  logEvidence(kind, reply, at = this.lastAt) {
    const entry = {
      seq: ++this.evidenceCounter,
      at,
      kind,
      boot: reply?.boot ?? null,
      tick: reply?.tick ?? null,
      reply: structuredClone(reply ?? null),
    }
    this.evidence.push(entry)
    return entry
  }

  async readReg(name, at = this.lastAt) {
    const reply = await this.board.regRead(name)
    this.logEvidence('reg-read', { name, ...reply }, at)
    return reply.value
  }

  async writeRegRead(name, value, at = this.lastAt) {
    const written = await this.board.regWrite(name, value)
    this.logEvidence('reg-write', { name, value, ...written }, at)
    const readback = await this.board.regRead(name)
    this.logEvidence('reg-read-readback', { name, ...readback }, at)
    return readback.value
  }

  async readSamples(start, end, at = this.lastAt) {
    const reply = await this.board.readRam(start, end - start)
    this.logEvidence('read-ram', { offset: start, count: end - start, ...reply }, at)
    if (!Array.isArray(reply.bytes) || reply.bytes.length !== end - start) {
      throw new Error(`board-read-length-mismatch:${start}:${end}`)
    }
    return reply.bytes
  }

  async readAllRegs(at = this.lastAt) {
    const names = ['half', 'generation', 'remaining', 'frame', 'trigger']
    const reads = []
    const regs = {}
    for (const name of names) {
      const value = await this.readReg(name, at)
      regs[name] = value
      reads.push({ name, value })
    }
    return { regs, reads, boot: this.evidence.at(-1)?.boot ?? null, tick: this.evidence.at(-1)?.tick ?? null }
  }

  async init() {
    const inspect = await this.board.inspect()
    this.logEvidence('inspect', inspect, 0)
    const bootInfo = await this.readAllRegs(0)
    this.boot = bootInfo.boot
    this.boardTick = bootInfo.tick

    this.dmaHalves = (this.contract.dma?.descriptors ?? []).map((row, index) => ({
      index,
      start: Number(row[0]),
      generation: Number(row[1]),
      remaining: Number(row[2]),
      capacity: Number(this.contract.dma?.halfBytes ?? 64),
    }))
    if (this.dmaHalves.length === 0) throw new Error('contract.dma.descriptors 为空')
    this.pool = new BufferPool(this.dmaHalves)

    this.activeHalfIndex = Number(bootInfo.regs.half ?? 0)
    this.frameVersion = Number(bootInfo.regs.frame ?? this.contract.display?.frame ?? 19)
    this.triggerSetting = bootInfo.regs.trigger ?? this.contract.display?.trigger ?? null

    await this.buildFrame(this.frameVersion, {
      at: 0,
      sourceHalfIndex: this.activeHalfIndex,
      bucketRanges: this.contract.display?.buckets ?? null,
      triggerIndex: this.triggerSetting,
    })
    this.initialized = true
    return this.state()
  }

  halfForSampleIndex(index) {
    return this.dmaHalves.find(h => index >= h.start && index < h.start + h.capacity) ?? this.dmaHalves[0]
  }

  async buildFrame(version, { at = this.lastAt, sourceHalfIndex = this.activeHalfIndex, bucketRanges = null, triggerIndex = null } = {}) {
    const half = this.dmaHalves[sourceHalfIndex] ?? this.dmaHalves[0]
    const completed = completedFromRemaining(half.remaining, half.capacity)
    const windowStart = half.start
    const windowEnd = half.start + completed.count
    if (windowEnd <= windowStart) {
      // 刚武装、完成区间为空时，帧仍以整半区几何构建（样点为缓冲现状）。
      const fallbackEnd = half.start + half.capacity
      const samples = await this.readSamples(half.start, fallbackEnd, at)
      const ranges = bucketRanges ?? partitionRanges(half.start, fallbackEnd, 8)
      const frame = createDisplayFrame({
        version, at, window: [half.start, fallbackEnd], bucketRanges: ranges,
        range: this.contract.display?.range ?? 0, triggerIndex, samples, touchPixelWidth: this.touchPixelWidth,
      })
      this.frames.set(version, frame)
      return frame
    }
    const samples = await this.readSamples(windowStart, windowEnd, at)
    const ranges = bucketRanges ?? partitionRanges(windowStart, windowEnd, 8)
    const frame = createDisplayFrame({
      version, at, window: [windowStart, windowEnd], bucketRanges: ranges,
      range: this.contract.display?.range ?? 0, triggerIndex, samples, touchPixelWidth: this.touchPixelWidth,
    })
    this.frames.set(version, frame)
    for (const session of this.liveSessions.values()) {
      if (session.status === 'active') session.deliveredFrames.push(version)
    }
    return frame
  }

  // ---- 时间线设备来件 -------------------------------------------------

  async applyDmaReport(fields, at) {
    this.lastAt = at
    const halfIndex = Number(fields.half)
    const generation = Number(fields.generation)
    const remaining = Number(fields.remaining)
    const readback = {}
    readback.half = await this.writeRegRead('half', halfIndex, at)
    readback.generation = await this.writeRegRead('generation', generation, at)
    readback.remaining = await this.writeRegRead('remaining', remaining, at)

    const half = this.dmaHalves[halfIndex]
    if (half) {
      half.generation = generation
      half.remaining = remaining
    }
    this.activeHalfIndex = halfIndex
    const view = descriptorViewFromHalf(half ?? { index: halfIndex, start: halfIndex * 64, capacity: 64, generation, remaining })
    const step = { at, device: 'dma', fields: { half: halfIndex, generation, remaining }, readback, descriptor: view }
    this.telemetry.push(step)
    return step
  }

  async applyScreenReport(fields, at) {
    this.lastAt = at
    const entry = { at, device: 'screen', fields: { ...fields } }
    if (fields.requested !== undefined && fields.requested !== null) {
      this.pendingPage = { frame: Number(fields.requested), at }
      entry.pendingPage = this.pendingPage
    }
    if (fields.actual !== undefined && fields.actual !== null) {
      const actual = Number(fields.actual)
      const readbackFrame = await this.writeRegRead('frame', actual, at)
      this.frameVersion = readbackFrame
      entry.readbackFrame = readbackFrame
      if (!this.frames.has(actual)) {
        // 旧帧仍在扫描时 actual 可能就是已建帧；新 actual（如 20）按当前 DMA 状态构建。
        const frame = await this.buildFrame(actual, { at })
        entry.frame = frameSummary(frame)
      } else {
        entry.frameVersion = actual
      }
    }
    this.telemetry.push(entry)
    return entry
  }

  ingestTouch(report) {
    const { frame: frameVersion, pixel, sequence, at = this.lastAt } = report
    this.lastAt = at
    const frame = this.frames.get(Number(frameVersion))
    if (!frame) throw new Error(`unknown-screen-frame:${frameVersion}`)
    const resolution = resolveTouch(frame, pixel)
    const record = Object.freeze({
      sequence: Number(sequence),
      at,
      frameVersion: frame.version,
      pixel: Number(pixel),
      mappedRawCoordinate: resolution.mappedRawCoordinate,
      candidates: resolution.candidates,
      candidateRanges: resolution.candidateRanges,
      unionRanges: resolution.unionRanges,
    })
    this.touches.set(record.sequence, record)
    this.telemetry.push({ at, device: 'touch', fields: { frame: frameVersion, pixel, sequence }, resolution })
    return record
  }

  recordExportTelemetry(fields, at) {
    this.lastAt = at
    const entry = { at, device: 'export', fields: { ...fields } }
    const received = Number(fields.receivedBytes)
    if (Number.isInteger(received)) {
      const correlated = [...this.receipts.values()].find(
        r => r.kind === 'raw-pin' && r.totalBytes === received && !r.telemetryCorrelated,
      )
      if (correlated) {
        correlated.telemetryCorrelated = true
        entry.correlatedReceiptId = correlated.id
      }
    }
    this.telemetry.push(entry)
    return entry
  }

  // ---- 请求：屏注 -----------------------------------------------------

  async handleMarkRequest(req) {
    this.lastAt = Number(req.at ?? this.lastAt)
    const sequence = Number(req.touch ?? req.sequence)
    let touch = this.touches.get(sequence)
    if (!touch && req.pixel !== undefined) {
      touch = this.ingestTouch({ frame: req.frame, pixel: req.pixel, sequence, at: req.at })
    }
    if (!touch) throw new Error(`mark 找不到触摸候选:${sequence}`)
    const frameVersion = Number(req.frame ?? touch.frameVersion)
    if (frameVersion !== touch.frameVersion) {
      throw new Error(`mark 帧版本与触摸来源不一致: request=${frameVersion} touch=${touch.frameVersion}`)
    }
    const frame = this.frames.get(frameVersion)
    if (!frame) throw new Error(`mark 引用的帧不存在:${frameVersion}`)

    // 标记办理时刻“真正读到”的描述符与屏寄存器（原始回读全部入证据链）。
    const regInfo = await this.readAllRegs(this.lastAt)
    const sourceHalf = this.halfForSampleIndex(touch.unionRanges[0][0])
    const descriptor = descriptorViewFromHalf(sourceHalf)

    // 保存候选的原始范围；候选并集作为注记的权威来源区间，并复制真实样点。
    const sourceRanges = touch.unionRanges.map(r => [...r])
    const pinnedSamples = []
    for (const [lo, hiInclusive] of sourceRanges) {
      const bytes = await this.readSamples(lo, hiInclusive + 1, this.lastAt)
      pinnedSamples.push(Object.freeze({
        rawRange: Object.freeze([lo, hiInclusive]),
        span: Object.freeze([lo, hiInclusive + 1]),
        bytes: Object.freeze([...bytes]),
        sha256: sha256(bytes),
      }))
    }

    const mark = {
      id: `mark-${sequence}`,
      sequence,
      kind: 'annotation',
      at: this.lastAt,
      requestId: req.id ?? null,
      includeRaw: req.includeRaw !== false,
      operator: req.operator ?? 'operator',
      source: {
        frameVersion,
        touchSequence: sequence,
        pixel: touch.pixel,
        mappedRawCoordinate: touch.mappedRawCoordinate,
      },
      scan: {
        frame: frameSummary(frame),
        scanVersionEvidence: this.#scanVersionEvidence(frameVersion),
      },
      touchResolution: {
        candidates: touch.candidates.map(c => ({ ...c, rawRange: [...c.rawRange], pixelSpan: [...c.pixelSpan] })),
        candidateRanges: touch.candidateRanges.map(r => [...r]),
        unionRanges: sourceRanges,
      },
      sourceRanges,
      pinnedSamples: pinnedSamples.map(p => ({ ...p, bytes: [...p.bytes] })),
      descriptor,
      descriptorEvidence: { regs: regInfo.regs, reads: regInfo.reads, boot: regInfo.boot, tick: regInfo.tick },
    }
    const saved = await this.ledger.append('mark', mark)

    let rawReceipt = null
    if (mark.includeRaw) {
      rawReceipt = await this.#issueReceipt({
        kind: 'raw-pin',
        markId: saved.id,
        strategy: 'pin-copy',
        at: this.lastAt,
        deliveries: pinnedSamples.map(p => ({ offset: p.span[0], span: [...p.span], bytes: [...p.bytes] })),
        note: '屏注 includeRaw：候选原始范围的全分辨副本随注记交付',
        descriptor,
        frameVersion,
      })
    }
    return { mark: saved, rawReceipt }
  }

  #scanVersionEvidence(frameVersion) {
    const screenEvents = this.telemetry.filter(t => t.device === 'screen')
    return {
      boundFrame: frameVersion,
      screenTelemetry: screenEvents.map(e => ({ at: e.at, fields: e.fields, readbackFrame: e.readbackFrame ?? null })),
      pendingPage: this.pendingPage ?? null,
      rule: '触摸绑定其报告携带的扫描帧版本；翻页命令的 requested 版本不得改写该绑定',
    }
  }

  // ---- 请求：延长实时显示 ---------------------------------------------

  async handleLiveRequest(req) {
    this.lastAt = Number(req.at ?? this.lastAt)
    const id = req.id ?? `live-${++this.liveCounter}`
    const session = {
      id,
      kind: 'live-extension',
      at: this.lastAt,
      observer: req.observer ?? 'observer',
      allowsGap: req.allowsGap === true || this.contract.continuous?.acceptGap === true,
      status: 'active',
      deliveredFrames: [...this.frames.keys()].sort((a, b) => a - b),
      consent: {
        party: 'observer',
        acceptsGap: req.allowsGap === true,
        source: req.allowsGap === true ? 'request.live.allowsGap' : 'contract.continuous.acceptGap',
        at: this.lastAt,
      },
    }
    this.liveSessions.set(session.id, session)
    await this.ledger.append('live', session)
    const latest = this.frames.get(this.frameVersion) ?? [...this.frames.values()].at(-1)
    return { session: structuredClone(session), frame: latest ? frameSummary(latest) : null }
  }

  // ---- 请求：导出（计划 → 说明缺段 → 同意 → 执行） --------------------

  async planTake(req) {
    this.lastAt = Number(req.at ?? this.lastAt)
    const sequence = Number(req.mark ?? req.markSequence)
    const mark = this.ledger.getMark(sequence) ?? this.ledger.marks.get(`mark-${sequence}`)
    if (!mark) throw new UnknownMarkError(sequence)

    const radius = Number(req.radius ?? 0)
    const anchor = Number(mark.source.mappedRawCoordinate)
    const targetHalf = this.halfForSampleIndex(mark.sourceRanges[0][0])
    const hStart = targetHalf.start
    const hEnd = targetHalf.start + targetHalf.capacity

    const lo = Math.max(hStart, Math.round(anchor - radius))
    const hiInclusive = Math.min(hEnd - 1, Math.round(anchor + radius))
    const windowSpan = [lo, hiInclusive + 1]
    const halfSpan = [hStart, hEnd]
    const completed = completedFromRemaining(targetHalf.remaining, targetHalf.capacity)
    const completedSpan = [hStart, hStart + completed.count]

    const outsideWindow = []
    if (windowSpan[0] > completedSpan[0]) outsideWindow.push([completedSpan[0], windowSpan[0]])
    if (windowSpan[1] < completedSpan[1]) outsideWindow.push([windowSpan[1], completedSpan[1]])
    const lostRanges = outsideWindow.map(([s, e]) => [s, e - 1]) // 闭区间展示
    const lostBytes = outsideWindow.reduce((n, [s, e]) => n + (e - s), 0)

    const budget = this.contract.export?.windowBytes ?? null
    const withinBudget = budget === null || windowSpan[1] - windowSpan[0] <= budget && hEnd - hStart <= budget

    const disclosure = {
      id: `disclosure-${++this.disclosureCounter}`,
      at: this.lastAt,
      requestId: req.id ?? `take-${sequence}`,
      markId: mark.id,
      sequence,
      radius,
      anchor,
      targetHalfIndex: targetHalf.index,
      budget,
      withinWindowBudget: withinBudget,
      status: 'awaiting-consent',
      consents: [],
      plans: {
        subrange: {
          strategy: 'subrange',
          title: '只锁足以证实注记的子范围',
          consentKey: 'acceptSubset',
          consentClause: 'contract.export.acceptSubset',
          lock: { mode: 'range', halfIndex: targetHalf.index, range: windowSpan },
          deliveries: [{ span: windowSpan, length: windowSpan[1] - windowSpan[0] }],
          lockedBytes: windowSpan[1] - windowSpan[0],
          continuousImpact: { blocksRotation: false, keepsPartialContinuousRead: true, liveGap: null },
          exporterTradeoff: {
            kind: 'subset-high-res-prehistory-lost-on-reuse',
            lostRanges,
            lostBytes,
            completedSpan,
            description: `仅导出锚点半径 ${radius} 的子区间 ${windowSpan.map(i => i).join('..')}；半区内未锁定的 ${lostBytes} 个已完成样点 ${lostRanges.map(r => `[${r[0]},${r[1]}]`).join(',') || '（无）'} 在缓冲被新世代复用后不可重取，导出端需接受子集。`,
          },
        },
        whole: {
          strategy: 'whole',
          title: '整块已填充缓冲移交给导出端',
          consentKey: 'acceptGap',
          consentClause: 'contract.continuous.acceptGap + request.live.allowsGap',
          lock: { mode: 'half', halfIndex: targetHalf.index, range: halfSpan },
          deliveries: [{ span: halfSpan, length: hEnd - hStart }],
          lockedBytes: hEnd - hStart,
          continuousImpact: {
            blocksRotation: true,
            keepsPartialContinuousRead: false,
            liveGap: {
              channel: 'live',
              kind: 'next-frame-gap',
              range: { halfIndex: targetHalf.index, span: halfSpan, note: '导出租约未释放前 DMA 轮换无法回收该半区，下一帧缺少该区间' },
              description: `半区 ${targetHalf.index}（RAM [${hStart},${hEnd})）被导出独占；实时侧已保留此前明确标识的帧，下一帧实际可能出现缺口 [${halfSpan[0]},${halfSpan[1]})。`,
            },
          },
          exporterTradeoff: null,
        },
      },
    }
    this.disclosures.set(disclosure.id, disclosure)
    await this.ledger.append('disclosure', { ...disclosure, consents: [] })
    return disclosure
  }

  async agreeDisclosure(disclosureId, consent) {
    const disclosure = this.disclosures.get(disclosureId)
    if (!disclosure) throw new Error(`unknown-disclosure:${disclosureId}`)
    const record = {
      id: `consent-${this.ledger.consents.length + 1}-${disclosureId}`,
      disclosureId,
      at: consent.at ?? this.lastAt,
      for: consent.for,
      party: consent.party ?? 'party',
      accepted: consent.accepted !== false,
      source: consent.source ?? 'operator-explicit',
      ranges: consent.ranges ?? [],
      note: consent.note ?? '缺段已说明并经同意后继续',
    }
    disclosure.consents.push(record)
    disclosure.status = record.accepted ? 'consented' : 'refused'
    await this.ledger.append('consent', record)
    return record
  }

  async handleTakeRequest(req, options = {}) {
    const strategy = options.strategy ?? req.strategy ?? 'subrange'
    const disclosure = await this.planTake(req)
    const plan = disclosure.plans[strategy]
    if (!plan) throw new Error(`unknown-strategy:${strategy}`)
    const inline = options.consents ?? req.consents ?? {}
    const inlineAgreed = inline[plan.consentKey] ?? inline[strategy]
    const standing = strategy === 'subrange'
      ? this.contract.export?.acceptSubset === true
      : this.contract.continuous?.acceptGap === true && [...this.liveSessions.values()].some(s => s.allowsGap)
    const agreed = inlineAgreed ?? standing
    if (agreed) {
      const ranges = strategy === 'subrange'
        ? plan.exporterTradeoff.lostRanges
        : [plan.continuousImpact.liveGap.range.span]
      await this.agreeDisclosure(disclosure.id, {
        for: plan.consentKey,
        party: strategy === 'subrange' ? 'export' : 'observer',
        accepted: true,
        source: inlineAgreed !== undefined ? 'inline-consent' : plan.consentClause,
        ranges,
        at: req.at,
      })
    }
    const receipt = await this.executeExport(disclosure.id, strategy)
    return { disclosure: this.disclosures.get(disclosure.id), receipt }
  }

  async #issueReceipt({ kind, markId, strategy, at, deliveries, note = null, descriptor = null, frameVersion = null }) {
    const receiptId = `receipt-${++this.receiptCounter}`
    const measured = []
    for (const d of deliveries) {
      const bytes = d.bytes ?? await this.readSamples(d.offset ?? d.span[0], (d.offset ?? d.span[0]) + d.span[1] - d.span[0], at)
      measured.push({
        area: 'ram',
        offset: d.offset ?? d.span[0],
        span: [...d.span],
        length: d.span[1] - d.span[0],
        bytes: [...bytes],
        sha256: sha256(bytes),
      })
    }
    const receipt = {
      id: receiptId,
      kind: kind ?? 'export',
      status: 'delivered',
      at,
      markId,
      frameVersion,
      strategy,
      note,
      deliveries: measured,
      totalBytes: measured.reduce((n, d) => n + d.length, 0),
      leaseId: null,
      leaseHeld: false,
      gapIds: [],
      consents: [],
      descriptor: descriptor ? structuredClone(descriptor) : null,
      descriptorReads: null,
      telemetryCorrelated: false,
    }
    this.receipts.set(receiptId, receipt)
    await this.ledger.append('receipt', receipt)
    return receipt
  }

  async executeExport(disclosureId, strategy) {
    const disclosure = this.disclosures.get(disclosureId)
    if (!disclosure) throw new Error(`unknown-disclosure:${disclosureId}`)
    const useStrategy = strategy ?? disclosure.selectedStrategy ?? 'subrange'
    const plan = disclosure.plans[useStrategy]
    if (!plan) throw new Error(`unknown-strategy:${useStrategy}`)
    const consent = disclosure.consents.find(c => c.accepted && c.for === plan.consentKey)
    if (!consent) throw new ConsentRequiredError(disclosureId, plan.consentKey, disclosure)

    const mark = this.ledger.getMark(disclosure.markId)
    if (!mark) throw new UnknownMarkError(disclosure.sequence)

    const receiptId = `receipt-${++this.receiptCounter}`
    const lease = this.pool.acquire({
      mode: plan.lock.mode,
      halfIndex: plan.lock.halfIndex,
      range: plan.lock.range,
      owner: 'export',
      markId: mark.id,
      receiptId,
      strategy: useStrategy,
      at: disclosure.at,
    })

    // 真正从板卡 RAM 读取出货区间（证据链含原始回读）。
    const deliveries = []
    for (const d of plan.deliveries) {
      const bytes = await this.readSamples(d.span[0], d.span[1], disclosure.at)
      deliveries.push({
        area: 'ram',
        offset: d.span[0],
        span: [...d.span],
        length: d.length,
        bytes: [...bytes],
        sha256: sha256(bytes),
      })
    }
    const regInfo = await this.readAllRegs(disclosure.at)

    const gapIds = []
    if (useStrategy === 'subrange') {
      for (const [lo, hiInclusive] of plan.exporterTradeoff.lostRanges) {
        const gap = {
          id: `gap-${++this.gapCounter}`,
          at: disclosure.at,
          channel: 'export',
          kind: 'subset-high-res-prehistory',
          markId: mark.id,
          receiptId,
          range: Object.freeze([lo, hiInclusive + 1]),
          description: `子范围导出未覆盖的已填充样点 [${lo},${hiInclusive}]，缓冲复用后不可重取`,
          disclosed: true,
          consentedBy: consent.id,
          status: 'accepted-subset-loss',
        }
        this.gaps.push(gap)
        gapIds.push(gap.id)
      }
      // 子范围锁在复制出货后即可释放；不可变回执副本本身就是来源保护。
      this.pool.release(lease.id)
    } else {
      const gap = {
        id: `gap-${++this.gapCounter}`,
        at: disclosure.at,
        channel: 'live',
        kind: 'exclusive-half-rotation-blocked',
        markId: mark.id,
        receiptId,
        halfIndex: plan.lock.halfIndex,
        range: Object.freeze([...plan.lock.range]),
        description: plan.continuousImpact.liveGap.description,
        disclosed: true,
        consentedBy: consent.id,
        status: 'open',
      }
      this.gaps.push(gap)
      gapIds.push(gap.id)
    }

    const receipt = {
      id: receiptId,
      kind: 'export',
      status: 'delivered',
      at: disclosure.at,
      requestId: disclosure.requestId,
      markId: mark.id,
      sequence: mark.sequence,
      frameVersion: mark.source.frameVersion,
      strategy: useStrategy,
      radius: disclosure.radius,
      anchor: disclosure.anchor,
      disclosureId,
      leaseId: lease.id,
      leaseHeld: useStrategy === 'whole',
      deliveries,
      totalBytes: deliveries.reduce((n, d) => n + d.length, 0),
      gapIds,
      consents: disclosure.consents.map(c => ({ ...c })),
      descriptor: descriptorViewFromHalf(this.dmaHalves[plan.lock.halfIndex]),
      descriptorEvidence: { regs: regInfo.regs, reads: regInfo.reads, boot: regInfo.boot, tick: regInfo.tick },
      telemetryCorrelated: false,
    }
    this.receipts.set(receiptId, receipt)
    await this.ledger.append('receipt', receipt)
    return receipt
  }

  async releaseExport(receiptId) {
    const receipt = this.receipts.get(receiptId) ?? this.ledger.getReceipt(receiptId)
    if (!receipt) throw new Error(`unknown-receipt:${receiptId}`)
    if (receipt.leaseId && this.pool?.leases.has(receipt.leaseId)) {
      this.pool.release(receipt.leaseId)
    }
    if (this.receipts.has(receiptId)) receipt.leaseHeld = false
    for (const gap of this.gaps.filter(g => g.receiptId === receiptId && g.status === 'open')) {
      gap.status = 'resolved'
      gap.resolvedAt = this.lastAt
    }
    await this.ledger.append('export-release', { receiptId, at: this.lastAt })
    return { id: receiptId, released: true, leaseId: receipt.leaseId ?? null }
  }

  // ---- 新触发：在真实板卡上取得并写入可用内存，可重复办理 -------------

  async triggerCycle(options = {}) {
    this.lastAt = Number(options.at ?? this.lastAt + 1)
    const gate = this.pool.canStartGeneration()
    if (!gate.ok) {
      const gap = {
        id: `gap-${++this.gapCounter}`,
        at: this.lastAt,
        channel: 'acquisition',
        kind: 'trigger-blocked-no-free-memory',
        range: null,
        blockers: structuredClone(gate.blockers),
        description: '导出租约未释放，DMA 双缓冲没有可回收的完整缓冲，新触发无法取得内存',
        disclosed: true,
        status: 'blocked',
      }
      this.gaps.push(gap)
      throw new NoFreeBuffer('新触发没有可用 DMA 内存（存在未释放的导出租约）', gate.blockers)
    }

    const currentGen = Math.max(...this.dmaHalves.map(h => h.generation ?? 1))
    const generation = Number(options.generation ?? currentGen + 1)
    const half0 = this.dmaHalves[0]
    const seed = options.seed ?? generation * 7919 + 13
    const waveform = generateLoadSamples({ generation, count: half0.capacity, seed })

    const writeReply = await this.board.writeRam(half0.start, waveform)
    this.logEvidence('write-ram', { offset: half0.start, count: waveform.length, ...writeReply }, this.lastAt)
    if (writeReply.powered === false) throw new Error('board-powered-off-during-write')

    // 读回真实板卡字节作为帧样点（而不是直接用生成数组）。
    const readback = await this.readSamples(half0.start, half0.start + half0.capacity, this.lastAt)
    const readbackMatches = bytesEqual(readback, waveform)

    // DMA 完成本半区填充：描述符回写新世代与完成状态。
    half0.generation = generation
    half0.remaining = 0
    await this.writeRegRead('half', 0, this.lastAt)
    await this.writeRegRead('generation', generation, this.lastAt)
    await this.writeRegRead('remaining', 0, this.lastAt)
    this.activeHalfIndex = 0

    this.frameVersion += 1
    const frame = await this.buildFrame(this.frameVersion, {
      at: this.lastAt,
      sourceHalfIndex: 0,
      bucketRanges: partitionRanges(half0.start, half0.start + half0.capacity, 8),
      triggerIndex: this.triggerSetting,
    })

    return {
      generation,
      frameVersion: frame.version,
      frame: frameSummary(frame),
      descriptor: descriptorViewFromHalf(half0),
      ramOffset: half0.start,
      ramBytes: half0.capacity,
      readbackMatches,
      pulsePeak: Math.max(...waveform),
    }
  }

  async runRepeatCycles(count = 3) {
    const results = []
    const pixels = [2, 4, 6]
    for (let i = 0; i < count; i++) {
      const at = this.lastAt + 10 + i
      const trigger = await this.triggerCycle({ seed: 9101 + i * 17, at })
      const pixel = pixels[i % pixels.length]
      const sequence = 901 + i
      const touch = this.ingestTouch({ frame: trigger.frameVersion, pixel, sequence, at: at + 1 })
      const markOut = await this.handleMarkRequest({
        id: `mark-r${i + 1}`, at: at + 2, frame: trigger.frameVersion, touch: sequence, includeRaw: true,
      })
      const takeOut = await this.handleTakeRequest(
        { id: `take-r${i + 1}`, at: at + 3, mark: sequence, radius: 8 },
        { strategy: 'subrange' },
      )
      const claim = await this.resolveMark(sequence)
      results.push({
        cycle: i + 1,
        generation: trigger.generation,
        frameVersion: trigger.frameVersion,
        pixel,
        candidates: touch.candidateRanges.map(r => [...r]),
        markId: markOut.mark.id,
        pinnedBytes: markOut.mark.pinnedSamples.reduce((n, p) => n + p.bytes.length, 0),
        receiptId: takeOut.receipt.id,
        deliveredBytes: takeOut.receipt.totalBytes,
        recheck: claim.reconciliation.recheck,
        readbackMatches: trigger.readbackMatches,
      })
    }
    return results
  }

  // ---- 同一笔标记的领取答案：三源证据 join ------------------------------

  async resolveMark(idOrSequence) {
    const mark = this.ledger.getMark(idOrSequence)
    if (!mark) throw new UnknownMarkError(idOrSequence)
    const receipts = [...this.receipts.values()].filter(r => r.markId === mark.id)

    // 领取时对板卡的最新真实读取（用于证明缓冲已被新世代复用，而注记来源不变）。
    const currentRegs = await this.readAllRegs(this.lastAt)
    const currentDescriptor = descriptorViewFromHalf(this.dmaHalves[0])

    const rechecks = mark.pinnedSamples.map(pin => {
      const cover = receipts
        .flatMap(r => r.deliveries.map(d => ({ receipt: r, d })))
        .find(({ d }) => d.offset <= pin.span[0] && d.offset + d.length >= pin.span[1])
      let match = false
      let hashMatch = false
      if (cover) {
        const slice = cover.d.bytes.slice(pin.span[0] - cover.d.offset, pin.span[1] - cover.d.offset)
        match = bytesEqual(slice, pin.bytes)
        hashMatch = sha256(slice) === pin.sha256
      }
      return {
        rawRange: [...pin.rawRange],
        span: [...pin.span],
        pinnedSha256: pin.sha256,
        coveredBy: cover ? { receiptId: cover.receipt.id, strategy: cover.receipt.strategy, offset: cover.d.offset, length: cover.d.length } : null,
        byteMatch: match,
        shaMatch: hashMatch,
      }
    })

    const relevantGaps = this.gaps.filter(g => g.markId === mark.id || receipts.some(r => r.id === g.receiptId))
    const deliveredRanges = receipts.flatMap(r => r.deliveries.map(d => ({
      receiptId: r.id,
      strategy: r.strategy,
      offset: d.offset,
      span: [...d.span],
      length: d.length,
      sha256: d.sha256,
    })))

    return {
      markId: mark.id,
      sequence: mark.sequence,
      at: mark.at,
      // 1) 屏扫描版本（触摸实际绑定的帧，而非后来请求的帧）。
      scanVersion: {
        boundFrame: mark.source.frameVersion,
        touchPixel: mark.source.pixel,
        mappedRawCoordinate: mark.source.mappedRawCoordinate,
        frame: mark.scan.frame,
        // 注记交付时刻冻结的扫描证据（当时只到 t=12：requested=20 而 actual=19）。
        evidence: mark.scan.scanVersionEvidence,
        // 领取时可补充完整屏扫描时间线（帧 20 于 t=26 实际完成），但绑定不变。
        screenTimeline: this.telemetry
          .filter(t => t.device === 'screen')
          .map(e => ({ at: e.at, fields: { ...e.fields }, readbackFrame: e.readbackFrame ?? null })),
        candidateRanges: mark.touchResolution.candidateRanges.map(r => [...r]),
        authoritativeRanges: mark.sourceRanges.map(r => [...r]),
      },
      // 2) 办理时真正读到的描述符（原始寄存器回读 + 归一化视图）。
      descriptorAtMark: mark.descriptor,
      descriptorEvidence: mark.descriptorEvidence,
      // 3) 导出回执（实际出货区间、哈希、租约与缺段同意）。
      exportReceipts: receipts.map(r => ({
        id: r.id,
        kind: r.kind,
        strategy: r.strategy,
        at: r.at,
        status: r.status,
        leaseHeld: r.leaseHeld,
        totalBytes: r.totalBytes,
        deliveries: r.deliveries.map(d => ({ offset: d.offset, span: [...d.span], length: d.length, sha256: d.sha256 })),
        gapIds: [...r.gapIds],
        consents: r.consents.map(c => ({ id: c.id, for: c.for, party: c.party, accepted: c.accepted, source: c.source, ranges: c.ranges })),
      })),
      exportTelemetry: this.telemetry.filter(t => t.device === 'export'),
      gaps: relevantGaps.map(g => ({ id: g.id, channel: g.channel, kind: g.kind, range: g.range ? [...g.range] : null, status: g.status, description: g.description, consentedBy: g.consentedBy ?? null })),
      reconciliation: {
        authoritativeRanges: mark.sourceRanges.map(r => [...r]),
        deliveredRanges,
        rechecks,
        recheck: { match: rechecks.every(r => r.byteMatch && r.shaMatch), checked: rechecks.length },
        immutableSource: {
          pinnedSamples: mark.pinnedSamples.map(p => ({ rawRange: [...p.rawRange], bytesLength: p.bytes.length, sha256: p.sha256 })),
          ledgerEntries: this.ledger.entries.filter(e => e.kind === 'mark' && e.record.id === mark.id).length,
        },
      },
      // 领取时刻板卡现状：用于证明复用/重启后来源仍可对照。
      currentBoard: {
        boot: currentRegs.boot,
        tick: currentRegs.tick,
        regs: currentRegs.regs,
        descriptor: currentDescriptor,
        note: '当前描述符可能已属于更新世代；标记范围以历史证据与不可变副本为准',
      },
    }
  }

  async state() {
    const regInfo = await this.readAllRegs(this.lastAt)
    let ram = null
    try {
      const ramBytes = (this.contract.dma?.halfBytes ?? 64) * (this.contract.dma?.halves ?? 2)
      const reply = await this.board.readRam(0, ramBytes)
      this.logEvidence('read-ram-state', { offset: 0, count: reply.bytes?.length, ...reply }, this.lastAt)
      ram = reply.bytes
    } catch {
      ram = null
    }
    return {
      ok: true,
      at: this.lastAt,
      boot: regInfo.boot,
      tick: regInfo.tick,
      regs: regInfo.regs,
      contract: {
        dma: this.contract.dma,
        display: this.contract.display,
        export: this.contract.export,
        continuous: this.contract.continuous,
      },
      pool: this.pool?.snapshot() ?? null,
      frames: [...this.frames.values()].map(frameSummary),
      currentFrameVersion: this.frameVersion,
      touches: [...this.touches.values()].map(t => ({ sequence: t.sequence, frameVersion: t.frameVersion, pixel: t.pixel, candidateRanges: t.candidateRanges.map(r => [...r]), unionRanges: t.unionRanges.map(r => [...r]) })),
      marks: [...this.ledger.marks.values()].map(m => ({ id: m.id, sequence: m.sequence, at: m.at, frameVersion: m.source.frameVersion, sourceRanges: m.sourceRanges })),
      receipts: [...this.receipts.values()].map(r => ({ id: r.id, markId: r.markId, kind: r.kind, strategy: r.strategy, totalBytes: r.totalBytes, leaseHeld: r.leaseHeld, status: r.status })),
      gaps: this.gaps,
      consents: this.ledger.consents,
      liveSessions: [...this.liveSessions.values()].map(s => ({ id: s.id, status: s.status, allowsGap: s.allowsGap, startedAt: s.at, deliveredFrames: s.deliveredFrames })),
      telemetry: this.telemetry,
      evidenceCount: this.evidenceCounter,
      ram,
    }
  }
}

export { NoFreeBuffer }
