// DMA 描述符编解码。
//
// 旧版 DMA 描述符只回写两个标量：起始指针 start 与剩余样点数 remaining：
//   [start, remaining] 或 { start, remaining }
//
// 新版描述符额外提供活动世代 generation 与“实际完成的区间” completed：
//   [start, generation, remaining, completedFrom, completedTo?]
//   或 { start, generation, remaining, completed: [from,to] | {from,to} | count }
//
// 本模拟的板卡（bench/board.mjs）只暴露标量寄存器 half/generation/remaining，
// 因此引擎会把“真正读到的寄存器回读”与契约里的半区几何（halfBytes）组合成
// DescriptorView；completed 表示当前世代内已经完成的样点区间（半区局部下标）。

export class DescriptorError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DescriptorError'
    this.code = 'bad-descriptor'
  }
}

function asInterval(value) {
  if (Array.isArray(value)) {
    if (value.length === 1) return { from: 0, to: Number(value[0]), count: Number(value[0]) }
    const [from, to] = value.map(Number)
    return { from, to, count: Math.max(0, to - from) }
  }
  if (value && typeof value === 'object') {
    const from = Number(value.from ?? value.start ?? 0)
    const to = Number(value.to ?? value.end ?? value.count ?? 0)
    return { from, to, count: Number.isInteger(value.count) ? value.count : Math.max(0, to - from) }
  }
  if (Number.isInteger(value)) return { from: 0, to: value, count: value }
  return null
}

// remaining 是当前传输段尚未写完的样点数（倒计时），半区容量 halfBytes。
// 已实际完成的区间长度 = halfBytes - remaining。
export function completedFromRemaining(remaining, halfBytes) {
  const done = Math.max(0, Math.min(halfBytes, halfBytes - Number(remaining)))
  return { from: 0, to: done, count: done }
}

export function parseDescriptor(raw, options = {}) {
  const halfBytes = options.halfBytes ?? 64
  if (raw === null || typeof raw !== 'object') throw new DescriptorError('描述符必须是数组或对象')

  if (Array.isArray(raw)) {
    if (raw.every(v => !Number.isSafeInteger(v))) throw new DescriptorError('描述符字段必须是整数')
    if (raw.length === 2) {
      const [start, remaining] = raw
      return Object.freeze({
        dialect: 'legacy',
        start,
        generation: null,
        remaining,
        completed: null,
        raw: Object.freeze([...raw]),
      })
    }
    if (raw.length >= 3) {
      const [start, generation, remaining, c0, c1] = raw
      let completed = null
      if (c0 !== undefined) {
        completed = asInterval(c1 === undefined ? c0 : [c0, c1])
      } else {
        completed = completedFromRemaining(remaining, halfBytes)
      }
      return Object.freeze({
        dialect: raw.length >= 5 || c0 !== undefined ? 'new' : 'new-scalar',
        start,
        generation,
        remaining,
        completed: Object.freeze(completed),
        raw: Object.freeze([...raw]),
      })
    }
    throw new DescriptorError('无法识别的描述符数组长度')
  }

  const { start, remaining, generation = null, completed: completedRaw = null } = raw
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(remaining)) {
    throw new DescriptorError('对象描述符缺少 start/remaining 整数')
  }
  const completed = completedRaw ? asInterval(completedRaw) : completedFromRemaining(remaining, halfBytes)
  return Object.freeze({
    dialect: generation === null && !completedRaw ? 'legacy' : 'new',
    start,
    generation: Number.isSafeInteger(generation) ? generation : null,
    remaining,
    completed: Object.freeze(completed),
    raw: Object.freeze({ ...raw }),
  })
}

// 由半区运行时状态构造引擎实际使用的描述符视图（证据仍来自板卡寄存器回读）。
export function descriptorViewFromHalf(half, { dialect = 'new' } = {}) {
  const completed = completedFromRemaining(half.remaining, half.capacity)
  return Object.freeze({
    dialect,
    halfIndex: half.index,
    start: half.start,
    generation: half.generation,
    remaining: half.remaining,
    capacity: half.capacity,
    completed,
    // 板卡 RAM 中的字节区间（样点按 1 字节/样点存放，下标即 RAM 偏移）。
    ramInterval: Object.freeze({ offset: half.start, length: completed.count }),
  })
}
