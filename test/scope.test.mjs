import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnBoard } from '../lib/board-client.mjs'
import { ScopeEngine, ConsentRequiredError } from '../lib/scope-engine.mjs'
import { Ledger } from '../lib/ledger.mjs'
import { parseDescriptor, completedFromRemaining } from '../lib/descriptors.mjs'
import { createDisplayFrame, resolveTouch } from '../lib/screen.mjs'
import { generateLoadSamples, partitionRanges, mergeRanges } from '../lib/samples.mjs'
import { loadFixture, runShiftScenario, verifyScenario } from '../lib/scenario.mjs'

const dataDir = path.resolve('data')

async function withEngine(fn, { ledger = null } = {}) {
  const board = await spawnBoard({ dataDir: 'data' })
  try {
    const { contract, shift } = await loadFixture(dataDir)
    const engine = new ScopeEngine({ board: board.client, contract, ledger })
    await engine.init()
    return await fn({ board, engine, contract, shift })
  } finally {
    await board.stop()
  }
}

// ---------------- 描述符方言 ----------------

test('旧描述符只有起始指针与剩余样点；新描述符带世代与完成区间', () => {
  const legacy = parseDescriptor([0, 32])
  assert.equal(legacy.dialect, 'legacy')
  assert.equal(legacy.start, 0)
  assert.equal(legacy.remaining, 32)
  assert.equal(legacy.generation, null)
  assert.equal(legacy.completed, null)

  const scalarNew = parseDescriptor([0, 2, 32], { halfBytes: 64 })
  assert.equal(scalarNew.dialect, 'new-scalar')
  assert.equal(scalarNew.generation, 2)
  assert.deepEqual(scalarNew.completed, { from: 0, to: 32, count: 32 })

  const explicitNew = parseDescriptor([64, 2, 64, 24], { halfBytes: 64 })
  assert.equal(explicitNew.dialect, 'new')
  assert.deepEqual(explicitNew.completed, { from: 0, to: 24, count: 24 })

  const fullNew = parseDescriptor([0, 3, 64, 0, 64])
  assert.deepEqual(fullNew.completed, { from: 0, to: 64, count: 64 })

  const objectNew = parseDescriptor({ start: 64, generation: 3, remaining: 40, completed: [0, 24] })
  assert.equal(objectNew.dialect, 'new')
  assert.equal(objectNew.generation, 3)
  assert.equal(objectNew.completed.count, 24)

  assert.deepEqual(completedFromRemaining(0, 64), { from: 0, to: 64, count: 64 })
  assert.deepEqual(completedFromRemaining(64, 64), { from: 0, to: 0, count: 0 })
  assert.throws(() => parseDescriptor([1]), error => error.code === 'bad-descriptor')
  assert.throws(() => parseDescriptor({ start: 0 }), error => error.code === 'bad-descriptor')
})

// ---------------- 帧抽取与触摸候选 ----------------

test('帧抽取保留索引区间、量程与相对触发位置；边界像素返回多个候选桶', async () => {
  const contract = JSON.parse(await readFile(path.join(dataDir, 'contract.json'), 'utf8'))
  const initial = await readFile(path.join(dataDir, 'initial.bin'))
  const samples = [...initial.subarray(0, 32)]
  const frame = createDisplayFrame({
    version: 19,
    window: [0, 32],
    bucketRanges: contract.display.buckets,
    range: contract.display.range,
    triggerIndex: 30,
    samples,
    touchPixelWidth: 8,
  })
  assert.equal(frame.range, 2)
  assert.equal(frame.trigger.index, 30)
  assert.ok(Math.abs(frame.trigger.relative - 30 / 32) < 1e-9)
  assert.equal(frame.buckets[0].rawRange[0], 0)
  assert.equal(frame.buckets[0].rawRange[1], 7)
  assert.equal(frame.buckets[0].peak, 77) // data/initial.bin 中教学负载大脉冲峰值

  const atBoundary = resolveTouch(frame, 2)
  assert.deepEqual(atBoundary.candidateRanges, [[0, 7], [8, 15]])
  assert.equal(atBoundary.candidates.length, 2)
  assert.ok(atBoundary.candidates.every(c => c.onBoundary))
  assert.deepEqual(atBoundary.unionRanges, [[0, 15]])
  assert.equal(atBoundary.mappedRawCoordinate, 8)

  assert.deepEqual(resolveTouch(frame, 1).candidateRanges, [[0, 7]])
  assert.deepEqual(resolveTouch(frame, 4).candidateRanges, [[8, 15], [16, 23]])
  assert.deepEqual(resolveTouch(frame, 6).candidateRanges, [[16, 23], [24, 31]])
  assert.throws(() => resolveTouch(frame, 9), /out-of-grid/)
  assert.deepEqual(mergeRanges([[8, 15], [0, 7]]), [[0, 15]])
  assert.deepEqual(partitionRanges(64, 88, 8), [[64, 71], [72, 79], [80, 87]])
})

test('合成负载波形确定可重复且含大幅度脉冲', () => {
  const a = generateLoadSamples({ generation: 4, count: 64, seed: 123 })
  const b = generateLoadSamples({ generation: 4, count: 64, seed: 123 })
  assert.deepEqual(a, b)
  assert.equal(a.length, 64)
  assert.ok(Math.max(...a) >= 70)
  assert.ok(a.every(v => Number.isInteger(v) && v >= 0 && v <= 255))
})

// ---------------- 账本持久化（重启不覆盖来源） ----------------

test('Ledger append-only JSONL 可重放，注记来源跨“重启”保留', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scope-ledger-'))
  const ledger = await Ledger.open(dir)
  const mark = {
    id: 'mark-41', sequence: 41, at: 18,
    sourceRanges: [[0, 15]],
    pinnedSamples: [{ rawRange: [0, 15], bytes: [2, 4, 77, 33], sha256: 'abc' }],
  }
  await ledger.append('mark', mark)
  const reopened = await Ledger.open(dir)
  const restored = reopened.getMark(41)
  assert.ok(restored)
  assert.equal(restored.id, 'mark-41')
  assert.deepEqual(restored.sourceRanges, [[0, 15]])
  assert.deepEqual(restored.pinnedSamples[0].bytes, [2, 4, 77, 33])
})

// ---------------- 真实板卡：脚本全流程（子范围策略） ----------------

test('班次脚本 mark-41 经真实板卡办理，15 项不变量全部通过', { timeout: 90000 }, async () => {
  await withEngine(async ({ engine, shift }) => {
    const initial = await readFile(path.join(dataDir, 'initial.bin'))
    const result = await runShiftScenario(engine, shift, { strategy: 'subrange', runCycles: 3 })
    const verification = verifyScenario({ engine, result, initialBytes: initial })
    if (!verification.ok) {
      assert.fail('核验失败:\n' + verification.checks.filter(c => !c.ok).map(c => `✗ ${c.name} ${JSON.stringify(c.detail)}`).join('\n'))
    }
    const endClaim = result.claimAtEnd
    assert.equal(endClaim.markId, 'mark-41')
    assert.equal(endClaim.scanVersion.boundFrame, 19)
    assert.deepEqual(endClaim.scanVersion.candidateRanges, [[0, 7], [8, 15]])
    assert.equal(endClaim.currentBoard.regs.generation, 3) // t=41 新世代回读
    assert.equal(result.cycles.length, 3)
    assert.ok(result.cycles.every(c => c.recheck.match && c.readbackMatches))
  })
})

// ---------------- 整块策略 / 同意闸门 / 内存回收 ----------------

test('whole 策略：缺同意被拒、独占阻断新触发、释放后可重复办理', { timeout: 90000 }, async () => {
  await withEngine(async ({ engine, shift }) => {
    const result = await runShiftScenario(engine, shift, { strategy: 'whole', runCycles: 0 })

    const receipt = [...engine.receipts.values()].find(r => r.markId === 'mark-41' && r.strategy === 'whole')
    assert.ok(receipt, '应有整块回执')
    assert.equal(receipt.totalBytes, 64)
    assert.deepEqual(receipt.deliveries[0].span, [0, 64])
    assert.equal(receipt.leaseHeld, true)
    assert.ok(receipt.consents.some(c => c.for === 'acceptGap' && c.accepted))
    assert.ok(engine.gaps.some(g => g.kind === 'exclusive-half-rotation-blocked' && g.status === 'open'))

    // 新的计划未经同意不得执行（CONSENT_REQUIRED）。
    const disclosure = await engine.planTake({ id: 'take-gate', at: 500, mark: 41, radius: 10 })
    await assert.rejects(
      () => engine.executeExport(disclosure.id, 'subrange'),
      error => error instanceof ConsentRequiredError && error.code === 'consent-required' && error.requiredKey === 'acceptSubset',
    )

    // 整块租约持有期间，新触发拿不到内存。
    await assert.rejects(
      () => engine.triggerCycle({ at: 501 }),
      error => error.code === 'no-free-buffer' && Array.isArray(error.blockers) && error.blockers.some(b => b.kind === 'exclusive-half'),
    )

    // 释放后缓冲回到池中，新触发在真实板卡上写入并读回一致。
    await engine.releaseExport(receipt.id)
    const trigger = await engine.triggerCycle({ at: 502, seed: 777 })
    assert.equal(trigger.readbackMatches, true)
    assert.equal(trigger.ramOffset, 0)

    const cycles = await engine.runRepeatCycles(2)
    assert.equal(cycles.length, 2)
    assert.ok(cycles.every(c => c.recheck.match && c.readbackMatches))

    // mark-41 的不可变来源在整块复制与多轮复用后仍可重查。
    const claim = await engine.resolveMark(41)
    assert.equal(claim.reconciliation.recheck.match, true)
    const pin = engine.ledger.getMark(41).pinnedSamples[0].bytes
    const initial = await readFile(path.join(dataDir, 'initial.bin'))
    assert.deepEqual(pin, [...initial.subarray(0, 16)])
  })
})

test('子范围策略不阻断轮换：take 后立即可以新触发且板卡 RAM 被新波形复用', { timeout: 90000 }, async () => {
  await withEngine(async ({ engine, shift }) => {
    await runShiftScenario(engine, shift, { strategy: 'subrange', runCycles: 0 })
    const mark41 = engine.ledger.getMark(41)
    const pinBefore = [...mark41.pinnedSamples[0].bytes]
    const trigger = await engine.triggerCycle({ at: 200, seed: 4242 })
    assert.equal(trigger.readbackMatches, true)
    // 板卡 RAM[0..16] 已被新波形覆盖（与原脉冲不同），但账本钉选副本不变。
    const nowRam = await engine.board.readRam(0, 16)
    assert.notDeepEqual(nowRam.bytes, pinBefore)
    assert.deepEqual(engine.ledger.getMark(41).pinnedSamples[0].bytes, pinBefore)
    const claim = await engine.resolveMark(41)
    assert.equal(claim.reconciliation.recheck.match, true)
  })
})
