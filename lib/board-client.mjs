// 模拟板卡（bench/board.mjs）的 newline-JSON TCP 客户端与子进程拉起助手。
// 示波器引擎通过它“真正”读寄存器、读 RAM 样点、写描述符寄存器与新波形，
// 而不是在进程内假装板卡状态。

import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export class BoardError extends Error {
  constructor(message, reply) {
    super(message)
    this.name = 'BoardError'
    this.code = 'board-error'
    this.reply = reply
  }
}

export class BoardClient {
  constructor(socket, { timeoutMs = 8000 } = {}) {
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    this.lines = createInterface({ input: socket, crlfDelay: Infinity })
    this.lines.on('line', line => this.#onLine(line))
    socket.on('error', () => this.#failAll(new BoardError('board-socket-error')))
    socket.on('close', () => {
      this.closed = true
      this.#failAll(new BoardError('board-connection-closed'))
    })
  }

  static async connect(port, options = {}) {
    const socket = connect(Number(port), '127.0.0.1')
    await once(socket, 'connect', { signal: AbortSignal.timeout(options.timeoutMs ?? 5000) })
    return new BoardClient(socket, options)
  }

  #failAll(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  #onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok) pending.resolve(message)
    else pending.reject(new BoardError(message.error ?? 'board-error', message))
  }

  request(op, fields = {}) {
    const id = ++this.nextId
    const payload = JSON.stringify({ id, op, ...fields }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new BoardError(`board-timeout:${op}`))
        }
      }, this.timeoutMs)
      const pending = {
        timer,
        resolve: value => resolve(value),
        reject: error => reject(error),
      }
      this.pending.set(id, pending)
      this.socket.write(payload, error => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new BoardError(`board-write-failed:${op}`, { cause: error.message }))
        }
      })
    })
  }

  inspect() {
    return this.request('inspect')
  }

  advance(delta) {
    return this.request('advance', { delta })
  }

  regRead(name) {
    return this.request('reg-read', { name })
  }

  regWrite(name, value) {
    return this.request('reg-write', { name, value })
  }

  inject(name, value) {
    return this.request('inject', { name, value })
  }

  readRam(offset, count) {
    return this.request('read', { area: 'ram', offset, count })
  }

  writeRam(offset, bytes) {
    return this.request('write', { area: 'ram', offset, bytes })
  }

  close() {
    this.closed = true
    try {
      this.lines.close()
    } catch {
      /* ignore */
    }
    this.socket.destroy()
  }
}

// 拉起一个独立的 bench/board.mjs 进程（端口 0 = 动态端口），等待其打印端口行。
export async function spawnBoard(options = {}) {
  const { port = 0, dataDir = 'data', cwd = REPO_ROOT, timeoutMs = 8000, stdio = 'inherit' } = options
  const boardScript = path.join(cwd, 'bench', 'board.mjs')
  const child = spawn(process.execPath, [boardScript, String(port), dataDir], {
    cwd,
    stdio: ['ignore', 'pipe', stdio],
  })
  const stdoutLines = createInterface({ input: child.stdout })
  const [line] = await once(stdoutLines, 'line', { signal: AbortSignal.timeout(timeoutMs) })
  const info = JSON.parse(line)
  const client = await BoardClient.connect(info.port, { timeoutMs })
  let stopped = false
  return {
    child,
    client,
    port: info.port,
    boot: 1,
    async stop() {
      if (stopped) return
      stopped = true
      client.close()
      stdoutLines.close()
      if (child.exitCode === null) {
        const exited = once(child, 'exit').catch(() => {})
        child.kill()
        await exited
      }
    },
  }
}
