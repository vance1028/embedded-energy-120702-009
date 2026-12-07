// 把 data/shift.json 的独立观测事件与申请（mark/live/take）按现场时间 at
// 排序后，通过 ScopeEngine 的公开 API 办理一遍。bench/replay.mjs 与测试共用，
// 保证“脚本场景”和“实时服务”走的是同一套办理路径。

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { REPO_ROOT } from './board-client.mjs'

export async function loadFixture(dataDir = path.join(REPO_ROOT, 'data')) {
  const [contract, shift] = await Promise.all([
    readFile(path.join(dataDir, 'contract.json'), 'utf8').then(text => JSON.parse(text)),
    readFile(path.join(dataDir, 'shift.json'), 'utf8').then(text => JSON.parse(text)),
  ])
  return { dataDir, contract, shift }
}

// 合并事件与申请，按 at 排序；同一时刻事件先于申请（触摸 17 < 标记 18 已由 at 保证）。
export function buildTimeline(shift) {
  const items = [
    ...shift.events.map(event => ({ kind: 'event', at: event.at, device: event.device, fields: event.fields, raw: event })),
    ...shift.requests.map(request => ({ kind: 'request', at: request.at, request })),
  ]
  return items.sort((a, b) => a.at - b.at || (a.kind === 'event' && b.kind === 'request' ? -1 : 1))
}

export async function runShiftScenario(engine, shift, options = {}) {
  const { strategy = 'subrange', runCycles = 3 } = options
  const timeline = buildTimeline(shift)
  const steps = []

  for (const item of timeline) {
    if (item.kind === 'event') {
      let output
      if (item.device === 'dma') output = await engine.applyDmaReport(item.fields, item.at)
      else if (item.device === 'screen') output = await engine.applyScreenReport(item.fields, item.at)
      else if (item.device === 'touch') output = engine.ingestTouch({ ...item.fields, at: item.at })
      else if (item.device === 'export') output = engine.recordExportTelemetry(item.fields, item.at)
      else output = { skipped: true, device: item.device }
      steps.push({ at: item.at, type: `event:${item.device}`, output: summarize(output) })
    } else {
      const req = item.request
      let output
      if (req.id === 'mark') output = await engine.handleMarkRequest(req)
      else if (req.id === 'live') output = await engine.handleLiveRequest(req)
      else if (req.id === 'take') output = await engine.handleTakeRequest(req, { strategy })
      else output = { skipped: true, request: req.id }
      steps.push({ at: req.at, type: `request:${req.id}`, output: summarize(output) })
    }
  }

  const claimAtEnd = await engine.resolveMark(41)
  const cycles = runCycles > 0 ? await engine.runRepeatCycles(runCycles) : []
  const finalClaim = await engine.resolveMark(41)

  return { steps, claimAtEnd, cycles, finalClaim }
}

// 去掉大块字节数组，只保留可序列化摘要（报告/日志用；完整证据在 claim 中按需取）。
function summarize(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(summarize)
  const out = {}
  for (const [key, v] of Object.entries(value)) {
    if (key === 'bytes') {
      out[key] = { length: Array.isArray(v) ? v.length : 0, sha256: undefined, preview: Array.isArray(v) ? v.slice(0, 16) : null }
    } else if (key === 'pinnedSamples' && Array.isArray(v)) {
      out[key] = v.map(p => ({ rawRange: p.rawRange, span: p.span, bytesLength: p.bytes?.length, sha256: p.sha256 }))
    } else if (key === 'deliveries' && Array.isArray(v)) {
      out[key] = v.map(d => ({ offset: d.offset, span: d.span, length: d.length, sha256: d.sha256, bytesPreview: Array.isArray(d.bytes) ? d.bytes.slice(0, 24) : undefined }))
    } else if (key === 'frame' && v && typeof v === 'object' && 'buckets' in v) {
      out[key] = { version: v.version, window: v.window, range: v.range, trigger: v.trigger, buckets: v.buckets.map(b => ({ index: b.index, rawRange: b.rawRange, peak: b.peak })) }
    } else if (key === 'disclosure' && v && typeof v === 'object' && 'plans' in v) {
      out[key] = { id: v.id, status: v.status, anchor: v.anchor, radius: v.radius, budget: v.budget, plans: Object.fromEntries(Object.entries(v.plans).map(([k, p]) => [k, { lockedBytes: p.lockedBytes, deliveries: p.deliveries, consentKey: p.consentKey }])) }
    } else if (typeof v === 'object') {
      out[key] = summarize(v)
    } else {
      out[key] = v
    }
  }
  return out
}

// 对脚本场景做不变量核验，返回 {ok, checks[]}；replay CLI 与测试共用。
export function verifyScenario({ engine, result, initialBytes = null }) {
  const checks = []
  const check = (name, ok, detail = null) => checks.push({ name, ok: Boolean(ok), detail })

  const claim = result.finalClaim
  const endClaim = result.claimAtEnd
  const mark41 = engine.ledger.getMark(41)

  check('标记 41 已建立且不可变 id 正确', mark41?.id === 'mark-41', mark41?.id)
  check('触摸像素 2 在帧 19 边界上产生两个候选桶',
    JSON.stringify(mark41?.touchResolution.candidateRanges) === JSON.stringify([[0, 7], [8, 15]]),
    mark41?.touchResolution.candidateRanges)
  check('候选并集保存为原始范围 [0,15]（16 样点）',
    JSON.stringify(mark41?.sourceRanges) === JSON.stringify([[0, 15]]),
    mark41?.sourceRanges)
  check('触摸绑定扫描版本 19，而非已请求未完成的帧 20',
    claim.scanVersion.boundFrame === 19 &&
    claim.scanVersion.evidence.screenTelemetry.some(e => e.fields?.requested === 20 && e.fields?.actual === 19) &&
    claim.scanVersion.screenTimeline.some(e => e.fields?.actual === 20),
    { bound: claim.scanVersion.boundFrame, timeline: claim.scanVersion.screenTimeline })
  check('帧 19 保留量程 2 与相对触发位置 30/32',
    claim.scanVersion.frame.range === 2 &&
    claim.scanVersion.frame.trigger?.index === 30 &&
    Math.abs(claim.scanVersion.frame.trigger.relative - 30 / 32) < 1e-9,
    claim.scanVersion.frame.trigger)
  check('注记来源样点是办理时从板卡真实读取的 16 字节脉冲',
    mark41?.pinnedSamples[0]?.bytes.length === 16 &&
    mark41.pinnedSamples[0].bytes[6] === 77,
    mark41?.pinnedSamples[0]?.bytes)
  if (initialBytes) {
    const pin = mark41.pinnedSamples[0].bytes
    const expected = [...initialBytes.subarray(0, 16)]
    check('注记副本与 data/initial.bin 的 RAM 脉冲逐字节一致',
      JSON.stringify(pin) === JSON.stringify(expected), pin)
  }
  check('标记证据包含真实板卡寄存器回读（boot/tick）',
    claim.descriptorEvidence?.reads?.length >= 5 && claim.descriptorEvidence.boot === 1,
    { boot: claim.descriptorEvidence?.boot, reads: claim.descriptorEvidence?.reads?.map(r => [r.name, r.value]) })

  const takeReceipt = [...engine.receipts.values()].find(r => r.markId === 'mark-41' && r.kind === 'export' && r.strategy === 'subrange')
  check('take 出具子范围导出回执 [0,19) 共 19 字节',
    takeReceipt?.totalBytes === 19 &&
    JSON.stringify(takeReceipt.deliveries[0].span) === JSON.stringify([0, 19]),
    takeReceipt && { id: takeReceipt.id, totalBytes: takeReceipt.totalBytes, span: takeReceipt.deliveries[0].span })
  check('导出回执覆盖并逐字节重查注记来源（sha256 一致）',
    claim.reconciliation.recheck.match === true && claim.reconciliation.recheck.checked === 1,
    claim.reconciliation.rechecks)
  check('子范围方案显式登记导出侧高分辨前史缺失 [19,64) 并取得 acceptSubset 同意',
    claim.gaps.some(g => g.kind === 'subset-high-res-prehistory' && JSON.stringify(g.range) === JSON.stringify([19, 64])) &&
    engine.ledger.consents.some(c => c.for === 'acceptSubset' && c.accepted),
    claim.gaps)
  check('t=34 导出观测 receivedBytes=16 与注记原始副本回执关联',
    engine.telemetry.some(t => t.device === 'export' && t.fields?.receivedBytes === 16 && t.correlatedReceiptId),
    engine.telemetry.filter(t => t.device === 'export'))
  check('时间线末态描述符为新世代 gen3/half0/remaining64（下一触发已取得复用内存）',
    endClaim.currentBoard.regs.generation === 3 &&
    endClaim.currentBoard.regs.half === 0 &&
    endClaim.currentBoard.regs.remaining === 64,
    endClaim.currentBoard.regs)
  check('重复办理周期全部重查一致且板卡读回与写入波形一致',
    result.cycles.length === 3 &&
    result.cycles.every(c => c.recheck.match && c.readbackMatches),
    result.cycles)
  check('三轮新触发后板卡世代已推进且 RAM 被新波形复用，mark-41 仍可对照原标记重查',
    claim.currentBoard.regs.generation === 6 &&
    result.finalClaim.reconciliation.recheck.match === true &&
    result.finalClaim.scanVersion.authoritativeRanges[0][0] === 0,
    { regs: claim.currentBoard.regs, recheck: result.finalClaim.reconciliation.recheck })

  return { ok: checks.every(c => c.ok), checks }
}
