// DMA 双缓冲内存池与导出租约。
//
// 两个半区各占 halfBytes（与板卡 RAM 布局一致：半区 i 的 RAM 起始偏移 = i*halfBytes）。
// 导出有两种锁法：
//  - range：只钉住足以证实注记的子区间（可与其余区域的连续读取并存）；
//  - half ：整块半区排他移交给导出端（DMA 轮换不能再回收该半区，下一帧可能缺段）。
// 注记/回执里的样点是复制出来的不可变副本；租约只刻画板卡缓冲在办理期间的占用。

export class LeaseConflict extends Error {
  constructor(message) {
    super(message)
    this.name = 'LeaseConflict'
    this.code = 'lease-conflict'
  }
}

export class NoFreeBuffer extends Error {
  constructor(message, blockers) {
    super(message)
    this.name = 'NoFreeBuffer'
    this.code = 'no-free-buffer'
    this.blockers = blockers
  }
}

let leaseCounter = 0

export class BufferPool {
  constructor(halves) {
    this.halves = halves.map(h => ({ ...h, exclusiveLease: null, pins: [] }))
    this.leases = new Map()
  }

  getHalf(index) {
    const half = this.halves[index]
    if (!half) throw new LeaseConflict(`未知半区:${index}`)
    return half
  }

  acquire(options) {
    const { mode, halfIndex, range = null, owner = 'export', markId = null, receiptId = null, strategy = mode, at = 0 } = options
    const half = this.getHalf(halfIndex)
    const id = `lease-${++leaseCounter}`
    const lease = Object.freeze({
      id,
      mode, // 'range' | 'half'
      strategy, // 'subrange' | 'whole'
      owner,
      halfIndex,
      start: half.start,
      capacity: half.capacity,
      // range 模式下为半区局部/全局样点区间 [lo, hi)（与 RAM 偏移同坐标）。
      range: range ? Object.freeze([...range]) : Object.freeze([half.start, half.start + half.capacity]),
      markId,
      receiptId,
      at,
      releasedAt: null,
    })

    if (mode === 'half') {
      if (half.exclusiveLease && !half.exclusiveLease.releasedAt) {
        throw new LeaseConflict(`半区 ${halfIndex} 已被 ${half.exclusiveLease.id} 整块占用`)
      }
      half.exclusiveLease = lease
    } else if (mode === 'range') {
      half.pins.push(lease)
    } else {
      throw new LeaseConflict(`未知租约模式:${mode}`)
    }
    this.leases.set(id, lease)
    return lease
  }

  release(leaseId) {
    const lease = this.leases.get(leaseId)
    if (!lease) return null
    if (lease.releasedAt !== null) return lease
    const released = { ...lease, releasedAt: Date.now() }
    this.leases.set(leaseId, released)
    const half = this.halves[lease.halfIndex]
    if (lease.mode === 'half') {
      if (half.exclusiveLease?.id === leaseId) half.exclusiveLease = null
    } else {
      half.pins = half.pins.filter(p => p.id !== leaseId)
    }
    return released
  }

  // 新触发需要一整代缓冲（从半区 0 基址重启 DMA）。存在未释放的整块租约或
  // 未释放的子区间钉住时，不能取得可用内存——这正是“下一帧可能出现缺口”的来源。
  canStartGeneration() {
    const blockers = []
    for (const half of this.halves) {
      if (half.exclusiveLease && !half.exclusiveLease.releasedAt) {
        blockers.push({ halfIndex: half.index, kind: 'exclusive-half', leaseId: half.exclusiveLease.id, receiptId: half.exclusiveLease.receiptId })
      }
      for (const pin of half.pins) blockers.push({ halfIndex: half.index, kind: 'range-pin', leaseId: pin.id, range: pin.range })
    }
    return { ok: blockers.length === 0, blockers }
  }

  snapshot() {
    return {
      halves: this.halves.map(h => ({
        index: h.index,
        start: h.start,
        capacity: h.capacity,
        generation: h.generation,
        remaining: h.remaining,
        completed: Math.max(0, h.capacity - h.remaining),
        exclusiveLease: h.exclusiveLease && !h.exclusiveLease.releasedAt ? h.exclusiveLease.id : null,
        pins: h.pins.map(p => ({ id: p.id, range: p.range, markId: p.markId })),
      })),
      activeLeases: [...this.leases.values()]
        .filter(l => l.releasedAt === null)
        .map(l => ({ id: l.id, mode: l.mode, halfIndex: l.halfIndex, range: [...l.range], markId: l.markId, receiptId: l.receiptId })),
    }
  }
}
