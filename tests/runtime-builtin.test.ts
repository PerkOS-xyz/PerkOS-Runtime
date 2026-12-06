import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEvent, RuntimeStatus } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Chats } from '../src/main/core/chats'
import { downloadVerified } from '../src/main/core/download'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as builtin from '../src/main/plugins/runtime-builtin'
import { SMALLEST_MODEL } from '../src/main/plugins/runtime-builtin/catalog'
import { BuiltinEngine, unsupportedReason } from '../src/main/plugins/runtime-builtin/engine'
import { sse } from '../src/main/core/sse'

let dir: string
let server: Server | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-builtin-'))
})

afterEach(async () => {
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

const PAYLOAD = Buffer.from('a pinned file used to test the verified download, long enough to resume halfway')
const SHA = createHash('sha256').update(PAYLOAD).digest('hex')

/** Serves PAYLOAD with Range support and counts the bytes it sends. */
async function fileServer(): Promise<{ url: string; sent: () => number }> {
  let sent = 0
  server = createServer((request, response) => {
    const range = /bytes=(\d+)-/.exec(request.headers.range ?? '')
    const start = range === null ? 0 : Number(range[1])
    const body = PAYLOAD.subarray(start)
    response.writeHead(range === null ? 200 : 206, { 'content-length': body.length })
    sent += body.length
    response.end(body)
  })
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server?.address() as AddressInfo).port}/file`, sent: () => sent }
}

describe('downloadVerified', () => {
  it('keeps a file only when its checksum matches', async () => {
    const { url } = await fileServer()
    const dest = join(dir, 'ok.bin')
    await downloadVerified({ url, sha256: SHA }, dest)
    expect(readFileSync(dest)).toEqual(PAYLOAD)

    const bad = join(dir, 'bad.bin')
    await expect(downloadVerified({ url, sha256: '0'.repeat(64) }, bad)).rejects.toThrow('did not match its checksum')
    expect(existsSync(bad)).toBe(false)
    expect(existsSync(`${bad}.part`)).toBe(false)
  })

  it('resumes a partial download instead of starting over', async () => {
    const { url, sent } = await fileServer()
    const dest = join(dir, 'resume.bin')
    const half = Math.floor(PAYLOAD.length / 2)
    writeFileSync(`${dest}.part`, PAYLOAD.subarray(0, half))
    const seen: number[] = []
    await downloadVerified({ url, sha256: SHA }, dest, done => seen.push(done))
    expect(readFileSync(dest)).toEqual(PAYLOAD)
    expect(sent()).toBe(PAYLOAD.length - half)
    expect(seen.at(-1)).toBe(PAYLOAD.length)
  })

  it('reuses a verified cached file and replaces one whose checksum changed', async () => {
    const { url, sent } = await fileServer()
    const dest = join(dir, 'cached.bin')
    const file = { url, sha256: SHA }
    writeFileSync(dest, PAYLOAD)
    await downloadVerified(file, dest)
    expect(sent()).toBe(0)

    writeFileSync(dest, Buffer.alloc(PAYLOAD.length))
    await downloadVerified(file, dest)
    expect(readFileSync(dest)).toEqual(PAYLOAD)
    expect(sent()).toBe(PAYLOAD.length)
  })
})

describe('sse', () => {
  it('yields data lines and stops at [DONE]', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': keep-alive\ndata: {"a":1}\n\nda'))
        controller.enqueue(encoder.encode('ta: {"b":2}\n\ndata: [DONE]\n\ndata: {"c":3}\n'))
        controller.close()
      },
    })
    const events: unknown[] = []
    for await (const event of sse(body)) events.push(event)
    expect(events).toEqual([{ a: 1 }, { b: 2 }])
  })
})

describe('runtime-builtin', () => {
  const address = 'https://huggingface.co/owner/repo/resolve/main/example.gguf'
  const commit = 'a'.repeat(40)
  const headers = { 'x-repo-commit': commit, 'x-linked-size': String(PAYLOAD.length), 'x-linked-etag': '"' + SHA + '"' }

  async function customRuntime() {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(builtin, { dataDir: dir, computer: () => ({ platform: 'darwin', arch: 'arm64', memory: 16 * 1024 ** 3 }) })
    return { ctx, runtime: ctx.runtimes.get('builtin')! }
  }

  it('pins a custom model from HEAD redirects, reloads it, and removes it through the model delete path', async () => {
    const cdn = 'https://cdn-lfs.huggingface.co/example'
    const head = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { ...headers, location: cdn } }))
      .mockResolvedValueOnce(new Response(null))
    vi.stubGlobal('fetch', head)
    const first = await customRuntime()
    const id = 'custom-example-' + SHA.slice(0, 8)
    const store = join(dir, 'local', 'custom-models.json')
    try {
      await first.runtime.act!('custom:add:' + address)
      expect(head.mock.calls.map(([url, options]) => [String(url), options.method])).toEqual([[address, 'HEAD'], [cdn, 'HEAD']])
      expect(JSON.parse(readFileSync(store, 'utf8'))).toEqual([expect.objectContaining({
        id, label: 'example.gguf', section: 'custom', source: 'owner/repo', proven: false,
        url: address.replace('/main/', '/' + commit + '/'), bytes: PAYLOAD.length, sha256: SHA,
      })])
    } finally {
      vi.unstubAllGlobals()
      await first.ctx.fiber.dispose()
    }
    const second = await customRuntime()
    try {
      expect((await second.runtime.status()).builtin?.models).toContainEqual(expect.objectContaining({ id, section: 'custom', tested: false }))
      const file = join(dir, 'local', 'models', id + '.gguf')
      mkdirSync(join(dir, 'local', 'models'))
      writeFileSync(file, PAYLOAD)
      await second.runtime.act!('custom:remove:' + id)
      expect(existsSync(file)).toBe(false)
      expect(JSON.parse(readFileSync(store, 'utf8'))).toEqual([])
      expect((await second.runtime.status()).builtin?.models.some(model => model.id === id)).toBe(false)
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('explains address and header refusals', async () => {
    const head = vi.fn()
    vi.stubGlobal('fetch', head)
    const { ctx, runtime } = await customRuntime()
    try {
      for (const [bad, reason] of [
        [address.replace('https:', 'http:'), 'must use HTTPS.'],
        [address.replace('huggingface.co', 'huggingface.co.example.com'), 'must be on huggingface.co'],
        [address.replace('/resolve/', '/blob/'), 'path must have the form'],
        [address.replace('.gguf', '.bin'), 'filename must end in .gguf.'],
      ]) {
        await expect(runtime.act!('custom:add:' + bad)).rejects.toThrow(reason)
      }
      expect(head).not.toHaveBeenCalled()
      for (const missing of Object.keys(headers)) {
        const incomplete = new Headers(headers)
        incomplete.delete(missing)
        head.mockResolvedValueOnce(new Response(null, { headers: incomplete }))
        await expect(runtime.act!('custom:add:' + address)).rejects.toThrow(missing)
      }
      head.mockResolvedValueOnce(new Response(null, { headers: { ...headers, 'x-linked-size': '80000000001' } }))
      await expect(runtime.act!('custom:add:' + address)).rejects.toThrow('80 GB size limit.')
      expect(existsSync(join(dir, 'local', 'custom-models.json'))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      await ctx.fiber.dispose()
    }
  })

  it('names the reason when the machine cannot run it', () => {
    expect(unsupportedReason('plan9', 'mips', 64 * 1024 ** 3)).toMatch(/no engine for plan9/)
    expect(unsupportedReason('darwin', 'arm64', 4 * 1024 ** 3)).toMatch(/at least 8 GB/)
    expect(unsupportedReason('darwin', 'arm64', 32 * 1024 ** 3)).toBeUndefined()
  })

  it('offers the download first, then is ready once engine and model are on disk', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(builtin, { dataDir: dir })
    const runtime = ctx.runtimes.get('builtin')
    const before = await runtime?.status()
    if (unsupportedReason() !== undefined) {
      expect(before?.state).toBe('unavailable')
    } else {
      expect(before?.state).toBe('needs-setup')
      expect(before?.actions[0]?.id).toBe('install')

      const engineDir = join(dir, 'local', 'engine', 'b11671', 'llama-b11671')
      mkdirSync(engineDir, { recursive: true })
      writeFileSync(join(engineDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), '')
      mkdirSync(join(dir, 'local', 'models'), { recursive: true })
      writeFileSync(join(dir, 'local', 'models', SMALLEST_MODEL.file), '')
      const after = await runtime?.status()
      expect(after?.state).toBe('ready')
      expect(after?.defaultModel).toBe(SMALLEST_MODEL.id)
      expect(after?.detail).toMatch(/starts when an agent talks/)
    }
    await ctx.fiber.dispose()
  })
})

describe('local fallback', () => {
  it('answers a built-in bot with Ollama when only Ollama is ready, and says so', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir: dir })
    await ctx.plugin(Bots, { dataDir: dir })
    await ctx.plugin(Chats, { dataDir: dir })
    const status = (id: string, state: RuntimeStatus['state'], models: string[]): RuntimeStatus => ({
      id, label: id === 'ollama' ? 'Ollama' : 'Built-in model', where: 'On this computer', local: true, state, detail: `${id} ${state}`, models, defaultModel: models[0] ?? '', actions: [],
      routeClass: 'local',
    })
    const fake = (id: string, state: RuntimeStatus['state'], models: string[]): BotRuntime => ({
      id,
      status: async () => status(id, state, models),
      async *chat() {
        yield { type: 'text', delta: `from ${id}` }
      },
    })
    ctx.effect(() => ctx.runtimes.add(fake('builtin', 'needs-setup', [])))
    ctx.effect(() => ctx.runtimes.add(fake('ollama', 'ready', ['llama3.2:3b'])))
    const [sparky] = ctx.bots.list()
    expect(sparky?.runtime).toBe('builtin')

    const events: CoreEvent[] = []
    ctx.on('turn/event', event => {
      events.push(event)
    })
    ctx.chats.send(sparky?.id ?? '', 'hi')
    for (let i = 0; i < 100 && !events.some(event => event.type === 'turn/done'); i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(events[0]).toMatchObject({ type: 'turn/start', source: 'Ollama · llama3.2:3b' })
    const done = events.find(event => event.type === 'turn/done')
    expect(done?.type === 'turn/done' && done.message.content).toBe('from ollama')
    await ctx.fiber.dispose()
  })
})

it('sweeps every ten minutes and on pressure, and clears the sweep timer on disposal', async () => {
  vi.useFakeTimers()
  const sweep = vi.spyOn(BuiltinEngine.prototype, 'sweep').mockReturnValue(2)
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(builtin, { dataDir: dir })
    expect(sweep).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(599999)
    expect(sweep).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sweep).toHaveBeenCalledTimes(2)
    const done = vi.fn()
    ctx.emit('node-load/sweep', done)
    expect(done).toHaveBeenCalledWith(2)
    expect(sweep).toHaveBeenCalledTimes(3)
    await ctx.fiber.dispose()
    await vi.advanceTimersByTimeAsync(600000)
    expect(sweep).toHaveBeenCalledTimes(3)
  } finally {
    await ctx.fiber.dispose()
    sweep.mockRestore()
    vi.useRealTimers()
  }
})
