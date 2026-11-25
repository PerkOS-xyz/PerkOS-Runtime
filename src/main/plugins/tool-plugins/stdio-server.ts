import { spawn } from 'node:child_process'
import { agentEnvironment } from '../../core/agent-env'
import type { SeatTools } from './seat'

const LIMIT = 512 * 1024
type Message = { id?: string | number; method: string; params?: unknown }

export function openStdioServer({ argv: [command, ...args], folder, ready }: SeatTools['servers'][string], signal: AbortSignal) {
  signal.throwIfAborted()
  const env = agentEnvironment()
  const child = spawn(command, args, {
    cwd: folder, env: env.env, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true,
  })
  const pending = new Map<number, { finish(value: unknown): void; fail(error: Error): void }>()
  let sequence = 0
  let buffer = ''
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    for (const call of pending.values()) call.fail(new Error('The desk plugin MCP process stopped.'))
    if (child.pid !== undefined) {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch { /* The child has already exited. */ }
    }
  }
  const closed = new Promise<void>(resolve => child.once('close', () => {
    stop()
    env.dispose()
    signal.removeEventListener('abort', stop)
    resolve()
  }))
  child.on('error', stop)
  child.stdin.on('error', stop)
  signal.addEventListener('abort', stop, { once: true })
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk
    let end: number
    while ((end = buffer.indexOf('\n')) !== -1) {
      if (end > LIMIT) return stop()
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      try {
        const result = JSON.parse(line)
        pending.get(result?.id)?.finish(result)
      } catch { /* Ignore non-protocol output. */ }
    }
    if (buffer.length > LIMIT) stop()
  })
  return {
    close: () => { stop(); return closed },
    async forward(message: Message) {
      await ready()
      signal.throwIfAborted()
      if (stopped) throw new Error('The desk plugin MCP process stopped.')
      if (message.id === undefined) {
        child.stdin.write(JSON.stringify(message) + '\n')
        return undefined
      }
      const id = ++sequence
      return new Promise<unknown>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); pending.delete(id) }
        const timer = setTimeout(stop, 120_000).unref()
        pending.set(id, {
          finish: value => { cleanup(); resolve({ ...value as object, id: message.id }) },
          fail: error => { cleanup(); reject(error) },
        })
        child.stdin.write(JSON.stringify({ ...message, id }) + '\n')
      })
    },
  }
}
