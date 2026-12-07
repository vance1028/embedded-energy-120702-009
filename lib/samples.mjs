// 教学实验负载的合成电流样点。
// 样点为 8bit 电流码（0..255），大幅度负载切换表现为快速上升、指数衰减的脉冲。
// 固定种子的生成器保证“新触发”可重复产生不同但确定的波形，供重复办理使用。

export function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function addPulse(bytes, pulse) {
  const { at, width, peak } = pulse
  for (let k = 0; k < width; k++) {
    const i = at + k
    if (i < 0 || i >= bytes.length) continue
    const t = width <= 1 ? 1 : k / (width - 1)
    // 前 35% 快速上升，之后按指数衰减；叠一点负载纹波。
    const shape = t < 0.35 ? Math.pow(t / 0.35, 1.7) : Math.exp(-(t - 0.35) * 3.1)
    bytes[i] = clampByte(bytes[i] + peak * shape + (k % 3 === 0 ? 2 : 0))
  }
}

// 生成一整代（或一个半区）的样点。count=128 对应两个 64B 半区；count=64 为一个半区。
export function generateLoadSamples(options = {}) {
  const {
    generation = 1,
    count = 128,
    seed = generation * 7919 + 104729,
    pulseAt,
    pulsePeak,
    pulseWidth,
  } = options
  const rnd = mulberry32(seed)
  const base = 2 + Math.floor(rnd() * 4)
  const bytes = new Array(count)
  for (let i = 0; i < count; i++) {
    bytes[i] = clampByte(base + Math.round(rnd() * 3) + (i % 7 === 0 ? 1 : 0))
  }
  const mainAt = pulseAt ?? 6 + Math.floor(rnd() * 10)
  addPulse(bytes, {
    at: mainAt,
    width: pulseWidth ?? 14 + Math.floor(rnd() * 10),
    peak: pulsePeak ?? 72 + Math.floor(rnd() * 55),
  })
  // 整代 128 点时，第二个半区安排一个较小的后续脉冲（教学负载的第二次切换）。
  if (count >= 128 && generation % 2 === 0) {
    addPulse(bytes, { at: 64 + 4 + Math.floor(rnd() * 10), width: 14, peak: 42 + Math.floor(rnd() * 25) })
  }
  return bytes
}

// 把 [start, end) 切成宽度 width 的等宽桶，返回闭区间 [lo, hi]（与契约 buckets 同形）。
export function partitionRanges(start, end, width = 8) {
  const ranges = []
  for (let s = start; s < end; s += width) {
    ranges.push([s, Math.min(end - 1, s + width - 1)])
  }
  return ranges
}

export function summarize(values) {
  if (!values.length) return { count: 0, min: null, max: null, avg: null, peak: null }
  let min = Infinity
  let max = -Infinity
  let sum = 0
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
    sum += v
  }
  return { count: values.length, min, max, avg: Number((sum / values.length).toFixed(3)), peak: max }
}

// 依据显式原始索引区间生成抽取桶；getSample(globalIndex) 返回原始码值。
export function bucketsFromRanges(ranges, getSample) {
  return ranges.map(([start, end], index) => {
    const values = []
    for (let i = start; i <= end; i++) values.push(getSample(i))
    return Object.freeze({ index, rawRange: Object.freeze([start, end]), ...summarize(values) })
  })
}

// 合并相邻/重叠的闭区间候选，例如 [0,7] 与 [8,15] 合并为 [0,15]。
export function mergeRanges(ranges) {
  const sorted = ranges
    .map(([s, e]) => [Math.min(s, e), Math.max(s, e)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  return merged.map(([s, e]) => Object.freeze([s, e]))
}

export function sha256Hex(bytes) {
  // 延迟引入 node:crypto 不影响纯模块测试环境。
  return import('node:crypto').then(({ createHash }) =>
    createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
  )
}
