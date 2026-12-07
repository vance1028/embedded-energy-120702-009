#!/usr/bin/env node
// 示波表交付 HTTP 服务（零依赖，node:http）。
//
//   node bench/server.mjs [port] [dataDir]
//   默认端口 7561，自动拉起一个动态端口的模拟板进程。
//
// 提供新触发 / 屏注 / 延长实时显示 / 导出计划-同意-回执 / 领取答案，
// 并托管 web/ 下的本地显示屏面板。所有办理都经由 lib/scope-engine.mjs，
// 与 bench/replay.mjs、测试是同一套核心路径。

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnBoard, REPO_ROOT } from '../lib/board-client.mjs'
import { ScopeEngine, ConsentRequiredError } from '../lib/scope-engine.mjs'
import { Ledger } from '../lib/ledger.mjs'
import { NoFreeBuffer } from '../lib/buffer-pool.mjs'
import { loadFixture } from '../lib/scenario.mjs'

export const WEB_DIR = path.join(REPO_ROOT, 'web')
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

async function readBody(req, limit = 1_048_576) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('body-too-large'), { code: 'body-too-large', status: 413 })
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('invalid-json'), { code: 'invalid-json', status: 400 })
  }
}

export function createScopeHttpServer(engine, { touchSequencer = null, demoRunner = null } = {}) {
  let touchSeq = touchSequencer ?? (() => {
    let n = 10000
    return () => ++n
  })()

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const { pathname } = url
    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, service: 'dma-scope-annotation', time: Date.now() })
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, await engine.state())
      }

      if (req.method === 'POST' && pathname === '/api/trigger') {
        const body = await readBody(req)
        const result = await engine.triggerCycle({
          generation: body.generation,
          seed: body.seed,
          at: body.at,
        })
        return sendJson(res, 200, { ok: true, trigger: result })
      }

      if (req.method === 'POST' && pathname === '/api/live') {
        const body = await readBody(req)
        const session = await engine.handleLiveRequest({
          id: body.id ?? `live-api-${Date.now().toString(36)}`,
          at: body.at,
          observer: body.observer ?? 'observer',
          allowsGap: body.allowsGap ?? true,
        })
        return sendJson(res, 200, { ok: true, ...session })
      }

      if (req.method === 'POST' && pathname === '/api/touch') {
        const body = await readBody(req)
        const sequence = Number(body.sequence ?? touchSeq())
        const touch = engine.ingestTouch({
          frame: body.frame,
          pixel: body.pixel,
          sequence,
          at: body.at,
        })
        return sendJson(res, 200, { ok: true, touch })
      }

      if (req.method === 'POST' && pathname === '/api/mark') {
        const body = await readBody(req)
        let touchSequence = body.touchSequence ?? body.touch ?? null
        if (touchSequence == null) {
          touchSequence = Number(body.sequence ?? touchSeq())
          engine.ingestTouch({ frame: body.frame, pixel: body.pixel, sequence: touchSequence, at: body.at })
        }
        const result = await engine.handleMarkRequest({
          id: body.id ?? `mark-api-${touchSequence}`,
          at: body.at,
          frame: body.frame,
          touch: touchSequence,
          includeRaw: body.includeRaw !== false,
          operator: body.operator ?? 'operator',
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (req.method === 'GET' && pathname === '/api/marks') {
        const state = await engine.state()
        return sendJson(res, 200, { ok: true, marks: state.marks })
      }

      const claimMatch = pathname.match(/^\/api\/marks\/([^/]+)\/claim$/)
      if (req.method === 'GET' && claimMatch) {
        const claim = await engine.resolveMark(decodeURIComponent(claimMatch[1]))
        return sendJson(res, 200, { ok: true, claim })
      }

      if (req.method === 'POST' && pathname === '/api/export/plan') {
        const body = await readBody(req)
        const disclosure = await engine.planTake({
          id: body.id ?? `take-plan-${Date.now().toString(36)}`,
          at: body.at,
          mark: body.mark ?? body.markId,
          radius: body.radius ?? 10,
        })
        return sendJson(res, 200, { ok: true, disclosure })
      }

      if (req.method === 'POST' && pathname === '/api/export/agree') {
        const body = await readBody(req)
        const consent = await engine.agreeDisclosure(body.disclosureId, body)
        return sendJson(res, 200, { ok: true, consent })
      }

      if (req.method === 'POST' && pathname === '/api/export/take') {
        const body = await readBody(req)
        const result = await engine.handleTakeRequest(
          {
            id: body.id ?? `take-api-${Date.now().toString(36)}`,
            at: body.at,
            mark: body.mark ?? body.markId,
            radius: body.radius ?? 10,
            strategy: body.strategy ?? 'subrange',
          },
          { strategy: body.strategy ?? 'subrange', consents: body.consents ?? {} },
        )
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (req.method === 'POST' && pathname === '/api/export/release') {
        const body = await readBody(req)
        const result = await engine.releaseExport(body.receiptId)
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (req.method === 'GET' && pathname === '/api/exports') {
        const state = await engine.state()
        return sendJson(res, 200, { ok: true, receipts: state.receipts })
      }

      if (req.method === 'POST' && pathname === '/api/demo/shift') {
        if (typeof demoRunner !== 'function') {
          return sendJson(res, 501, { ok: false, error: 'demo-runner-unavailable' })
        }
        const body = await readBody(req).catch(() => ({}))
        const result = await demoRunner({
          strategy: body.strategy ?? 'subrange',
          cycles: body.cycles ?? 3,
        })
        return sendJson(res, 200, {
          ok: true,
          markSequence: 41,
          steps: result.steps.length,
          cycles: result.cycles.length,
          verification: result.verification ?? null,
        })
      }

      // 静态面板
      if (req.method === 'GET' || req.method === 'HEAD') {
        let rel = pathname === '/' ? '/index.html' : pathname
        const filePath = path.join(WEB_DIR, path.normalize(rel).replace(/^\/+/, ''))
        if (!filePath.startsWith(WEB_DIR)) {
          res.writeHead(403); return res.end('forbidden')
        }
        try {
          const data = await readFile(filePath)
          const ext = path.extname(filePath)
          res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' })
          return res.end(req.method === 'HEAD' ? undefined : data)
        } catch {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          return res.end('not found')
        }
      }

      return sendJson(res, 404, { ok: false, error: 'unknown-route', path: pathname })
    } catch (error) {
      return handleError(res, error)
    }
  })
  return server
}

function handleError(res, error) {
  if (error instanceof ConsentRequiredError) {
    return sendJson(res, 412, { ok: false, error: error.code, requiredKey: error.requiredKey, disclosure: error.disclosure })
  }
  if (error instanceof NoFreeBuffer) {
    return sendJson(res, 409, { ok: false, error: error.code, message: error.message, blockers: error.blockers })
  }
  const status = error.status ?? (error.code === 'unknown-mark' || error.code === 'unknown-frame' || error.code === 'unknown-disclosure' || error.code === 'unknown-receipt' ? 404
    : error.code === 'lease-conflict' ? 409
    : error.code === 'board-error' ? 502 : 400)
  if (!res.headersSent) {
    return sendJson(res, status, { ok: false, error: error.code ?? error.name, message: error.message, ...(error.reply ? { boardError: error.reply.error } : {}) })
  }
  res.end()
}

async function main() {
  const port = Number(process.argv[2] ?? 7561)
  const dataDir = process.argv[3] ?? 'data'
  const board = await spawnBoard({ port: 0, dataDir })
  const { contract, shift } = await loadFixture(dataDir)
  const ledgerDir = path.join(REPO_ROOT, 'runtime', 'scope-ledger')
  const ledger = await Ledger.open(ledgerDir)
  const engine = new ScopeEngine({ board: board.client, contract, ledger })
  engine.loadHistory(ledger)
  await engine.init()

  const { runShiftScenario } = await import('../lib/scenario.mjs')
  const server = createScopeHttpServer(engine, {
    demoRunner: async ({ strategy, cycles }) => runShiftScenario(engine, shift, { strategy, runCycles: cycles }),
  })
  server.listen(port, '127.0.0.1', () => {
    const address = server.address()
    console.log(JSON.stringify({ port: address.port, boardPort: board.port, ledger: ledgerDir }))
  })

  const shutdown = async () => {
    server.close()
    await board.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const invokedPath = process.argv[1] && path.resolve(process.argv[1])
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('scope server 启动失败:', error)
    process.exit(1)
  })
}
