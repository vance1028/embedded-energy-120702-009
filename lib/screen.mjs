// 屏上帧（扫描版本）与触摸命中。
//
// 关键不变量：
//  1. 每一帧抽取都保留“原样点索引区间” buckets[].rawRange、量程 range 与相对触发位置
//     trigger.relative；帧是构建时刻的快照，之后板卡 RAM 被复用也不会改变帧。
//  2. 触摸来自独立屏上帧：触摸报告携带 frame 版本，命中必须绑定该扫描版本，
//     不能因为“新的翻页命令已接收但旧帧仍在扫描”就改绑到更新的帧。
//  3. 整数触摸像素可能正好落在相邻抽取桶的列边界上；边界归属有歧义时，
//     resolveTouch 返回所有可能桶（候选原始范围），由注记层全部保存，绝不只猜一个。

import { bucketsFromRanges, mergeRanges } from './samples.mjs'

export const DEFAULT_TOUCH_PIXEL_WIDTH = 8

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

// samples 是与 window=[start,end) 对齐的原始码值数组（来自板卡 RAM 的真实回读）。
export function createDisplayFrame(options) {
  const {
    version,
    at = 0,
    window: windowRange,
    bucketRanges,
    range = 0,
    triggerIndex = null,
    samples,
    touchPixelWidth = DEFAULT_TOUCH_PIXEL_WIDTH,
  } = options
  if (!Array.isArray(windowRange) || windowRange.length !== 2) throw new Error('frame-window-required')
  const [start, end] = windowRange
  if (end <= start) throw new Error('frame-window-empty')
  if (!Array.isArray(bucketRanges) || bucketRanges.length === 0) throw new Error('bucket-ranges-required')

  const getSample = globalIndex => {
    const local = globalIndex - start
    if (local < 0 || local >= samples.length) throw new Error(`sample-out-of-window:${globalIndex}`)
    return samples[local]
  }
  const buckets = bucketsFromRanges(bucketRanges, getSample)
  const length = end - start
  const trigger = triggerIndex === null || triggerIndex === undefined
    ? null
    : Object.freeze({
        index: triggerIndex,
        relative: triggerIndex >= start && triggerIndex < end
          ? Number(((triggerIndex - start) / length).toFixed(6))
          : null,
        inWindow: triggerIndex >= start && triggerIndex < end,
      })

  return deepFreeze({
    kind: 'display-frame',
    version,
    at,
    window: Object.freeze([start, end]),
    // 量程设置（契约 display.range，单位约定为满幅电流安培数；保留原值是硬要求）。
    range,
    rangeUnit: 'A-fullscale',
    codeScale: Number((range / 255).toFixed(8)),
    trigger,
    buckets,
    touchMapping: Object.freeze({
      mode: 'closed-boundary-columns',
      pixelWidth: touchPixelWidth,
      bucketCount: buckets.length,
    }),
  })
}

// 把触摸像素解析为候选桶。
// 像素坐标空间 [0, pixelWidth] 连续映射到帧窗口；桶列在像素空间首尾相接，
// 整数像素恰好位于列边界时，相邻两个桶都作为候选返回。
export function resolveTouch(frame, pixel) {
  const mapping = frame.touchMapping
  const W = mapping.pixelWidth
  const B = frame.buckets.length
  const p = Number(pixel)
  if (!Number.isFinite(p) || p < 0 || p > W) throw new Error(`touch-pixel-out-of-grid:${pixel}`)

  const windowLength = frame.window[1] - frame.window[0]
  const mappedRawCoordinate = Number((frame.window[0] + (p * windowLength) / W).toFixed(6))

  const candidates = []
  frame.buckets.forEach((bucket, index) => {
    const pixelLo = (index * W) / B
    const pixelHi = ((index + 1) * W) / B
    const onBoundary = p === pixelLo || p === pixelHi
    // 闭区间命中：边界点同时属于左右两列，保留歧义。
    if (p >= pixelLo && p <= pixelHi) {
      candidates.push(
        Object.freeze({
          bucketIndex: bucket.index,
          rawRange: Object.freeze([...bucket.rawRange]),
          pixelSpan: Object.freeze([Number(pixelLo.toFixed(6)), Number(pixelHi.toFixed(6))]),
          onBoundary,
          reason: onBoundary ? 'touch-on-bucket-boundary' : 'inside-bucket-column',
        }),
      )
    }
  })

  const candidateRanges = candidates.map(c => [...c.rawRange])
  return Object.freeze({
    pixel: p,
    mappedRawCoordinate,
    candidates,
    candidateRanges: Object.freeze(candidateRanges),
    unionRanges: mergeRanges(candidateRanges),
  })
}

// 帧的轻量摘要（API/报告用，不含每桶全部统计也可）。
export function frameSummary(frame) {
  return {
    version: frame.version,
    at: frame.at,
    window: [...frame.window],
    range: frame.range,
    trigger: frame.trigger ? { ...frame.trigger } : null,
    touchMapping: { ...frame.touchMapping },
    buckets: frame.buckets.map(b => ({
      index: b.index,
      rawRange: [...b.rawRange],
      min: b.min,
      max: b.max,
      avg: b.avg,
      peak: b.peak,
      count: b.count,
    })),
  }
}
