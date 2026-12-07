#!/usr/bin/env node
// 场景回放与交付核验：
//   node bench/replay.mjs [--data data] [--strategy subrange|whole] [--cycles 3] [--json]
//
// 会拉起独立的模拟板进程，加载 data/contract.json（办理约束）与 data/shift.json
// （独立观测与申请），按现场时间办理 mark/live/take，并对 mark-41 的领取答案
// 做不变量核验。默认子范围策略对应脚本末态 gen3 复用半区 0 的证据链；
// --strategy whole 额外演示整块独占 → 新触发被拒/缺段 → 释放后重复办理。

import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnBoard, REPO_ROOT } from '../lib/board-client.mjs'
import { ScopeEngine } from '../lib/scope-engine.mjs'
import { loadFixture, runShiftScenario, verifyScenario } from '../lib/scenario.mjs'

function parseArgs(argv) {
  const args = { data: path.join(REPO_ROOT, 'data'), strategy: 'subrange', cycles: null, json: false, out: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') args.json = true
    else if (a === '--strategy') args.strategy = argv[++i]
    else if (a === '--data') args.data = argv[++i]
    else if (a === '--cycles') args.cycles = Number(argv[++i])
    else if (a === '--out') args.out = argv[++i]
    else if (a === '--help' || a === '-h') args.help = true
  }
  return args
}

const HELP = `用法: node bench/replay.mjs [选项]
  --data <目录>      板卡/契约/班次数据目录（默认 data）
  --strategy <mode>  subrange（默认，仅锁注记子范围）| whole（整块移交导出端）
  --cycles <n>       脚本后的重复办理周期数（subrange 默认 3，whole 默认 2）
  --json              stdout 输出完整 JSON 报告
  --out <文件>       额外把报告写入文件（默认 runtime/replay-report.json）
`

async function exerciseWholeBranch(engine) {
  const receipt = [...engine.receipts.values()].find(r => r.markId === 'mark-41' && r.strategy === 'whole')
  if (!receipt) throw new Error('whole 策略未生成 mark-41 整块回执')

  let blocked = null
  try {
    await engine.triggerCycle({ at: 1000 })
  } catch (error) {
    blocked = { code: error.code ?? error.name, message: error.message, blockers: error.blockers ?? null }
  }
  const blockedGap = engine.gaps.find(g => g.kind === 'trigger-blocked-no-free-memory') ?? null

  const released = await engine.releaseExport(receipt.id)
  const cycles = await engine.runRepeatCycles(2)
  const claim = await engine.resolveMark(41)

  return {
    receipt: {
      id: receipt.id,
      totalBytes: receipt.totalBytes,
      span: receipt.deliveries[0].span,
      leaseHeldAtExecution: true,
      leaseId: receipt.leaseId,
      consentFor: receipt.consents.map(c => c.for),
      gaps: receipt.gapIds,
    },
    triggerWhileLeased: { blocked, gap: blockedGap ? { id: blockedGap.id, description: blockedGap.description, blockers: blockedGap.blockers } : null },
    release: released,
    cycles,
    finalRecheck: claim.reconciliation.recheck,
    currentRegs: claim.currentBoard.regs,
  }
}

function verifyWholeBranch({ engine, branch, initialBytes }) {
  const checks = []
  const check = (name, ok, detail = null) => checks.push({ name, ok: Boolean(ok), detail })
  const mark41 = engine.ledger.getMark(41)

  check('整块回执出货 64 字节、覆盖半区 [0,64)', branch.receipt.totalBytes === 64 &&
    JSON.stringify(branch.receipt.span) === JSON.stringify([0, 64]), branch.receipt)
  check('整块路径在执行前取得 acceptGap 同意', branch.receipt.consentFor.includes('acceptGap'), branch.receipt.consentFor)
  check('租约持有期间新触发因无可用缓冲被拒绝（no-free-buffer）',
    branch.triggerWhileLeased.blocked?.code === 'no-free-buffer' &&
    branch.triggerWhileLeased.blocked.blockers?.some(b => b.kind === 'exclusive-half'),
    branch.triggerWhileLeased.blocked)
  check('缺段被登记为 live 通道的开放缺口', Boolean(branch.triggerWhileLeased.gap), branch.triggerWhileLeased.gap)
  check('释放整块租约后重复周期全部重查一致', branch.cycles.length === 2 &&
    branch.cycles.every(c => c.recheck.match && c.readbackMatches), branch.cycles)
  check('mark-41 原始 16 字节脉冲副本在整块/复用后仍与初始镜像一致',
    JSON.stringify(mark41.pinnedSamples[0].bytes) === JSON.stringify([...initialBytes.subarray(0, 16)]),
    mark41.pinnedSamples[0].bytes)
  check('最终 mark-41 领取重查通过', branch.finalRecheck.match === true, branch.finalRecheck)
  return { ok: checks.every(c => c.ok), checks }
}

export async function runReplay(options = {}) {
  const args = { data: path.join(REPO_ROOT, 'data'), strategy: 'subrange', cycles: null, ...options }
  const dataDir = path.resolve(args.data)
  const strategy = args.strategy === 'whole' ? 'whole' : 'subrange'
  const cycles = args.cycles ?? (strategy === 'subrange' ? 3 : 0)

  const board = await spawnBoard({ dataDir })
  try {
    const { contract, shift } = await loadFixture(dataDir)
    const initialBytes = await readFile(path.join(dataDir, 'initial.bin'))
    const engine = new ScopeEngine({ board: board.client, contract })
    await engine.init()

    // whole 策略的重复周期在 exerciseWholeBranch 中于“拒绝触发→释放租约”之后办理；
    // 场景时间线阶段不能提前跑周期，否则会正确地撞上未释放的整块租约。
    const scenarioCycles = strategy === 'subrange' ? cycles : 0
    const result = await runShiftScenario(engine, shift, { strategy, runCycles: scenarioCycles })
    let verification
    let wholeBranch = null
    if (strategy === 'subrange') {
      verification = verifyScenario({ engine, result, initialBytes })
    } else {
      wholeBranch = await exerciseWholeBranch(engine)
      verification = verifyWholeBranch({ engine, branch: wholeBranch, initialBytes })
    }
    const claim = result.finalClaim
    const report = {
      title: 'DMA 双缓冲示波表 — 缓冲与显示交付场景回放',
      generatedAt: new Date().toISOString(),
      dataDir,
      strategy,
      board: { port: board.port, boot: engine.boot ?? null },
      timelineSteps: result.steps,
      markClaim41: claim,
      wholeBranch,
      verification,
    }
    return { report, verification, engine, result, board }
  } finally {
    await board.stop()
  }
}

function printHuman(report) {
  const line = '─'.repeat(72)
  console.log(line)
  console.log(`DMA 双缓冲场景回放  strategy=${report.strategy}  board=127.0.0.1:${report.board.port}`)
  console.log(line)
  const claim = report.markClaim41
  console.log(`标记 #41（触摸序列 41）`)
  console.log(`  扫描版本 : 帧 ${claim.scanVersion.boundFrame}（触摸像素 ${claim.scanVersion.touchPixel}；` +
    `翻页请求帧 ${claim.scanVersion.evidence.pendingPage?.frame ?? '-'}，帧20 实际完成于 t=26）`)
  console.log(`  量程     : ${claim.scanVersion.frame.range} A-fullscale；触发位置 index=${claim.scanVersion.frame.trigger?.index} ` +
    `relative=${claim.scanVersion.frame.trigger?.relative}`)
  console.log(`  候选桶   : ${claim.scanVersion.candidateRanges.map(r => `[${r[0]},${r[1]}]`).join(' ')}`)
  console.log(`  权威范围 : ${claim.scanVersion.authoritativeRanges.map(r => `[${r[0]},${r[1]}]`).join(' ')}（闭区间原样点索引）`)
  console.log(`  描述符   : gen=${claim.descriptorAtMark.generation} half=${claim.descriptorAtMark.halfIndex} ` +
    `start=${claim.descriptorAtMark.start} remaining=${claim.descriptorAtMark.remaining} completed=${JSON.stringify(claim.descriptorAtMark.completed)}`)
  for (const r of claim.exportReceipts) {
    console.log(`  导出回执 : ${r.id} [${r.strategy}] ${r.totalBytes}B ` +
      r.deliveries.map(d => `RAM[${d.offset},${d.span[1]})`).join(',') +
      (r.leaseHeld ? '（租约持有中）' : ''))
  }
  for (const g of claim.gaps) console.log(`  缺段台账 : ${g.id} ${g.channel}/${g.kind} ${g.range ? JSON.stringify(g.range) : ''} ${g.status}`)
  console.log(`  重查     : ${claim.reconciliation.recheck.match ? 'PASS' : 'FAIL'}（${claim.reconciliation.recheck.checked} 个钉选区间 sha256 对照）`)
  console.log(`  当前板卡 : gen=${claim.currentBoard.regs.generation} half=${claim.currentBoard.regs.half} remaining=${claim.currentBoard.regs.remaining}（领取时实时回读）`)
  if (report.wholeBranch) {
    const w = report.wholeBranch
    console.log(`  整块分支 : 独占回执 ${w.receipt.id} ${w.receipt.totalBytes}B；租期内触发被拒=${w.triggerWhileLeased.blocked?.code ?? 'no'}；释放后周期 ${w.cycles.length} 个全部重查通过`)
  }
  console.log(line)
  console.log('核验项：')
  for (const c of report.verification.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}`)
  console.log(line)
  console.log(report.verification.ok ? '全部核验通过 ✅' : '存在核验失败 ❌')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(HELP)
    return
  }
  const { report } = await runReplay(args)
  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    printHuman(report)
  }
  const outFile = args.out ?? path.join(REPO_ROOT, 'runtime', 'replay-report.json')
  try {
    await mkdir(path.dirname(outFile), { recursive: true })
    await writeFile(outFile, JSON.stringify(report, null, 2), 'utf8')
    if (!args.json) console.log(`完整报告已写入 ${path.relative(REPO_ROOT, outFile)}`)
  } catch (error) {
    console.error('报告写入失败:', error.message)
  }
  if (!report.verification.ok) process.exitCode = 1
}

const invokedPath = process.argv[1] && path.resolve(process.argv[1])
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('replay 失败:', error)
    process.exit(1)
  })
}
