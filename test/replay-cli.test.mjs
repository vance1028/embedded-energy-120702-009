import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { REPO_ROOT } from '../lib/board-client.mjs'

function runReplayCli(args) {
  const child = spawn(process.execPath, ['bench/replay.mjs', ...args], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  return { child, stdout: () => stdout, stderr: () => stderr, exit: once(child, 'exit') }
}

test('replay CLI（默认 subrange）退出 0，JSON 报告含 mark-41 三源答案且核验全过', { timeout: 90000 }, async () => {
  const run = runReplayCli(['--json'])
  const [code] = await run.exit
  assert.equal(code, 0, `replay 异常退出:\n${run.stderr().slice(-3000)}`)
  const report = JSON.parse(run.stdout())
  assert.equal(report.strategy, 'subrange')
  assert.ok(report.verification.ok, JSON.stringify(report.verification.checks.filter(c => !c.ok), null, 2))
  const claim = report.markClaim41
  assert.deepEqual(claim.scanVersion.candidateRanges, [[0, 7], [8, 15]])
  assert.equal(claim.scanVersion.boundFrame, 19)
  assert.ok(claim.exportReceipts.some(r => r.strategy === 'subrange' && r.totalBytes === 19))
  assert.ok(claim.exportReceipts.some(r => r.kind === 'raw-pin' && r.totalBytes === 16))
  assert.equal(claim.reconciliation.recheck.match, true)
  assert.equal(report.timelineSteps.some(s => s.type === 'request:mark'), true)
  assert.equal(report.timelineSteps.some(s => s.type === 'request:live'), true)
  assert.equal(report.timelineSteps.some(s => s.type === 'request:take'), true)
})

test('replay CLI --strategy whole 演示独占/阻断/释放并全部核验通过', { timeout: 90000 }, async () => {
  const run = runReplayCli(['--json', '--strategy', 'whole'])
  const [code] = await run.exit
  assert.equal(code, 0, `whole replay 异常退出:\n${run.stderr().slice(-3000)}`)
  const report = JSON.parse(run.stdout())
  assert.ok(report.verification.ok, JSON.stringify(report.verification.checks.filter(c => !c.ok), null, 2))
  assert.equal(report.wholeBranch.receipt.totalBytes, 64)
  assert.equal(report.wholeBranch.triggerWhileLeased.blocked.code, 'no-free-buffer')
  assert.equal(report.wholeBranch.finalRecheck.match, true)
})
