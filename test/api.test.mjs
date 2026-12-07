import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnBoard } from '../lib/board-client.mjs'
import { ScopeEngine } from '../lib/scope-engine.mjs'
import { createScopeHttpServer } from '../bench/server.mjs'
import { loadFixture } from '../lib/scenario.mjs'

test('HTTP API 全链路：state→touch/mark→plan/take→claim→trigger→静态面板', { timeout: 60000 }, async () => {
  const board = await spawnBoard({ dataDir: 'data' })
  let server
  try {
    const { contract } = await loadFixture('data')
    const engine = new ScopeEngine({ board: board.client, contract })
    await engine.init()
    server = createScopeHttpServer(engine)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const base = `http://127.0.0.1:${server.address().port}`

    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.ok, true)

    const state = await (await fetch(`${base}/api/state`)).json()
    assert.equal(state.ok, true)
    assert.equal(state.frames[0].version, 19)
    assert.equal(state.regs.generation, 2)
    assert.ok(Array.isArray(state.ram) && state.ram.length === 128)

    // 直接在帧 19 像素 2 处标注（边界歧义 → 两个候选桶）。
    const markResponse = await fetch(`${base}/api/mark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frame: 19, pixel: 2, includeRaw: true }),
    })
    assert.equal(markResponse.status, 200)
    const markData = await markResponse.json()
    assert.equal(markData.ok, true)
    const sequence = markData.mark.sequence
    assert.deepEqual(markData.mark.touchResolution.candidateRanges, [[0, 7], [8, 15]])
    assert.deepEqual(markData.mark.sourceRanges, [[0, 15]])

    // 计划两种锁法。
    const plan = await (await fetch(`${base}/api/export/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mark: sequence, radius: 10 }),
    })).json()
    assert.equal(plan.ok, true)
    assert.equal(plan.disclosure.plans.subrange.lockedBytes, 19)
    assert.equal(plan.disclosure.plans.whole.lockedBytes, 64)

    // 带显式同意执行子范围导出。
    const take = await (await fetch(`${base}/api/export/take`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mark: sequence, radius: 10, strategy: 'subrange',
        consents: { acceptSubset: true, acceptGap: true },
      }),
    })).json()
    assert.equal(take.ok, true, take.error ?? take.message)
    assert.equal(take.receipt.strategy, 'subrange')
    assert.equal(take.receipt.totalBytes, 19)
    assert.equal(take.receipt.leaseHeld, false)
    assert.ok(take.disclosure.consents.some(c => c.for === 'acceptSubset'))

    // 领取答案三源闭合且重查通过。
    const claimResponse = await fetch(`${base}/api/marks/${sequence}/claim`)
    assert.equal(claimResponse.status, 200)
    const claim = (await claimResponse.json()).claim
    assert.equal(claim.scanVersion.boundFrame, 19)
    assert.equal(claim.reconciliation.recheck.match, true)
    assert.ok(claim.exportReceipts.some(r => r.kind === 'raw-pin' && r.totalBytes === 16))

    // 新触发在真实板卡上取得内存并读回一致。
    const trigger = await (await fetch(`${base}/api/trigger`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json()
    assert.equal(trigger.ok, true)
    assert.equal(trigger.trigger.readbackMatches, true)
    assert.ok(trigger.trigger.generation >= 3)

    // 未知标记 404。
    const missing = await fetch(`${base}/api/marks/999999/claim`)
    assert.equal(missing.status, 404)

    // 静态面板与脚本。
    const index = await (await fetch(`${base}/`)).text()
    assert.match(index, /DMA 双缓冲/)
    const appjs = await (await fetch(`${base}/app.js`)).text()
    assert.match(appjs, /\/api\/demo\/shift/)
    const css = await (await fetch(`${base}/styles.css`)).text()
    assert.match(css, /--series-1/)
  } finally {
    await new Promise(resolve => server?.close(resolve))
    await board.stop()
  }
})

test('HTTP 412：未给同意时整块导出被拒绝并返回缺段说明', { timeout: 60000 }, async () => {
  const board = await spawnBoard({ dataDir: 'data' })
  let server
  try {
    const { contract } = await loadFixture('data')
    const engine = new ScopeEngine({ board: board.client, contract })
    await engine.init()
    // 先造一笔标记。
    engine.ingestTouch({ frame: 19, pixel: 2, sequence: 555 })
    await engine.handleMarkRequest({ id: 'm555', at: 18, frame: 19, touch: 555, includeRaw: true })
    server = createScopeHttpServer(engine)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`

    // 直接调用 take 且不传同意、也没有 live 会话 → whole 缺少 acceptGap 站立同意。
    const response = await fetch(`${base}/api/export/take`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mark: 555, radius: 10, strategy: 'whole', consents: {} }),
    })
    assert.equal(response.status, 412)
    const body = await response.json()
    assert.equal(body.error, 'consent-required')
    assert.equal(body.requiredKey, 'acceptGap')
    assert.ok(body.disclosure.plans.whole.continuousImpact.liveGap)
  } finally {
    await new Promise(resolve => server?.close(resolve))
    await board.stop()
  }
})
