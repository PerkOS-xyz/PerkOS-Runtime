import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeStatus } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as builtin from '../src/main/plugins/runtime-builtin'
import { LOCAL_MODELS, SMALLEST_MODEL, fitsDisk, offerFor, runsOn, type Computer, type LocalModel } from '../src/main/plugins/runtime-builtin/catalog'
import { ModelChoice, currentModel } from '../src/main/plugins/runtime-builtin/choice'
import { BuiltinEngine } from '../src/main/plugins/runtime-builtin/engine'

const GIB = 1024 ** 3
const GB = 1e9
const mac = (memoryGb: number, over: Partial<Computer> = {}): Computer => ({ platform: 'darwin', arch: 'arm64', memory: memoryGb * GIB, freeDisk: 500 * GB, ...over })

/** A model of the catalog, marked as seen to work or not, whatever the catalog says today. */
const known = (id: string, proven = true): LocalModel => {
  const model = LOCAL_MODELS.find(each => each.id === id)
  if (model === undefined) throw new Error(`no model ${id} in the catalog`)
  return { ...model, proven }
}
const SMALL = known(SMALLEST_MODEL.id)
const MIDDLE = known('gpt-oss-20b')
const LARGE = known('qwen3-coder-30b-a3b')
/** Fits a big computer, but nobody saw it work. */
const UNSEEN = known('qwen3.6-35b-a3b', false)
const MODELS = [SMALL, MIDDLE, LARGE, UNSEEN]

let dir: string
let server: Server | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-model-choice-'))
})

afterEach(async () => {
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

const modelFile = (model: LocalModel): string => join(dir, 'local', 'models', model.file)
const choiceFile = (): string => join(dir, 'local', 'choice.json')

/** Put a model's file on disk, as a finished download leaves it. */
function put(...models: LocalModel[]): void {
  mkdirSync(join(dir, 'local', 'models'), { recursive: true })
  for (const model of models) writeFileSync(modelFile(model), '')
}

/** Put something where the engine's server would be. `script` makes it a program that can be started. */
function putEngine(script = ''): void {
  const folder = join(dir, 'local', 'engine', 'b11671', 'llama-b11671')
  mkdirSync(folder, { recursive: true })
  const binary = join(folder, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
  writeFileSync(binary, script)
  chmodSync(binary, 0o755)
}

describe('remembering which model was picked', () => {
  it('reads back what was written, and nothing from a file it cannot read', () => {
    const choice = new ModelChoice(choiceFile())
    expect(choice.read()).toBeUndefined()
    choice.write('gpt-oss-20b')
    expect(choice.read()).toBe('gpt-oss-20b')
    expect(JSON.parse(readFileSync(choiceFile(), 'utf8'))).toEqual({ model: 'gpt-oss-20b' })
    expect(existsSync(`${choiceFile()}.tmp`)).toBe(false)
    choice.write('qwen3.5-4b')
    expect(choice.read()).toBe('qwen3.5-4b')

    for (const broken of ['', 'not json', '[]', '{"model":7}', '{"model":""}', 'null']) {
      writeFileSync(choiceFile(), broken)
      expect(choice.read(), broken).toBeUndefined()
    }
  })

  it('runs what the person picked, then what the computer already has, then what it is offered', () => {
    const offer = offerFor(mac(96), MODELS.filter(model => model.proven))
    expect(offer.model?.id).toBe(LARGE.id)

    // Picked: that one, whatever is on disk and whatever is offered.
    expect(currentModel(MIDDLE.id, MODELS, [SMALL, LARGE], offer)?.id).toBe(MIDDLE.id)
    // Nothing picked and the small model is here: an installation from before stays on it.
    expect(currentModel(undefined, MODELS, [SMALL, LARGE], offer)?.id).toBe(SMALL.id)
    // Nothing picked, nothing here: the offer.
    expect(currentModel(undefined, MODELS, [], offer)?.id).toBe(LARGE.id)
    // A pick the app no longer knows counts as no pick.
    expect(currentModel('a-model-from-another-version', MODELS, [SMALL], offer)?.id).toBe(SMALL.id)
    expect(currentModel('a-model-from-another-version', MODELS, [], offer)?.id).toBe(LARGE.id)
    // Nothing picked, nothing here, nothing fits.
    expect(currentModel(undefined, MODELS, [], offerFor(mac(4), MODELS))).toBeUndefined()
  })
})

describe('what a computer can run and what is already on it', () => {
  it('lists what fits the memory, largest first, without looking at the disk', () => {
    expect(runsOn(mac(96, { freeDisk: 0 }), MODELS.filter(model => model.proven)).map(model => model.id)).toEqual([LARGE.id, MIDDLE.id, SMALL.id])
    expect(runsOn(mac(24), MODELS.filter(model => model.proven)).map(model => model.id)).toEqual([MIDDLE.id, SMALL.id])
    expect(runsOn(mac(4), MODELS)).toEqual([])
    expect(runsOn({ platform: 'linux', arch: 'x64', memory: 96 * GIB }, MODELS).map(model => model.id)).toEqual([SMALL.id])
  })

  it('does not ask for room again for bytes that are already there', () => {
    const free = 5 * GB
    expect(fitsDisk(LARGE, free)).toBe(false)
    // A download paused near the end needs only what is left, plus the margin.
    expect(fitsDisk(LARGE, free, LARGE.bytes - 2 * GB)).toBe(true)
    expect(fitsDisk(LARGE, free, LARGE.bytes - 4 * GB)).toBe(false)
    // The whole file is there: it fits a full disk.
    expect(fitsDisk(LARGE, 0, LARGE.bytes)).toBe(true)

    // So a paused download is still the one offered, though the disk no longer has room for a new copy.
    const proven = MODELS.filter(model => model.proven)
    expect(offerFor(mac(96, { freeDisk: free }), proven).model?.id).toBe(SMALL.id)
    expect(offerFor(mac(96, { freeDisk: free, have: { [LARGE.id]: LARGE.bytes - 2 * GB } }), proven).model?.id).toBe(LARGE.id)
  })
})

/** The built-in runtime over this test's folder, on a made-up computer. */
async function runtimeOn(computer: Computer, models: readonly LocalModel[] = MODELS): Promise<{ ctx: Context; runtime: BotRuntime; status: () => Promise<RuntimeStatus>; act: (id: string) => Promise<void> }> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(builtin, { dataDir: dir, models, computer: () => computer })
  const runtime = ctx.runtimes.get('builtin')
  if (runtime === undefined) throw new Error('the built-in runtime did not register')
  return { ctx, runtime, status: () => runtime.status(), act: async id => runtime.act?.(id) }
}
const ids = (status: RuntimeStatus): string[] => status.actions.map(action => action.id)

describe('the built-in runtime and the model of the computer', () => {
  it('offers the largest model that fits first, and the smaller ones beside it', async () => {
    const { ctx, status } = await runtimeOn(mac(96))
    const first = await status()
    expect(first.state).toBe('needs-setup')
    expect(first.actions).toEqual([
      { id: 'install', label: 'Download Qwen3-Coder 30B A3B (18.6 GB)', primary: true },
      { id: `install:${MIDDLE.id}`, label: 'Download GPT-OSS 20B (11.6 GB)' },
      { id: `install:${SMALL.id}`, label: 'Download Qwen3.5 4B (2.7 GB)' },
    ])
    expect(first.detail).toMatch(/^Run Qwen3-Coder 30B A3B on this computer/)
    expect(first.models).toEqual([])
    await ctx.fiber.dispose()

    // A computer with less memory is offered less, and one with too little, nothing.
    const smaller = await runtimeOn(mac(24))
    expect(ids(await smaller.status())).toEqual(['install', `install:${SMALL.id}`])
    expect((await smaller.status()).actions[0]?.label).toBe('Download GPT-OSS 20B (11.6 GB)')
    await smaller.ctx.fiber.dispose()
    const tiny = await runtimeOn(mac(4))
    expect(await tiny.status()).toMatchObject({ state: 'unavailable', actions: [] })
    await tiny.ctx.fiber.dispose()
  })

  it('says why when the disk has no room, and offers what does fit', async () => {
    const { ctx, status } = await runtimeOn(mac(96, { freeDisk: 15 * GB }))
    const tight = await status()
    expect(ids(tight)).toEqual(['install', `install:${SMALL.id}`])
    expect(tight.actions[0]?.label).toBe('Download GPT-OSS 20B (11.6 GB)')
    expect(tight.detail).toContain('This computer has the memory for Qwen3-Coder 30B A3B (18.6 GB), but not the free disk.')
    await ctx.fiber.dispose()

    const full = await runtimeOn(mac(96, { freeDisk: 1 * GB }))
    expect(await full.status()).toMatchObject({ state: 'needs-setup', actions: [], detail: expect.stringContaining('There is not enough free disk for a local model') })
    await full.ctx.fiber.dispose()
  })

  it('still offers a download that was paused, though the disk has no room for a second copy', async () => {
    // What the paused download left: all of the large model but 2 GB. The file is sparse, so the test writes nothing.
    mkdirSync(join(dir, 'local', 'models'), { recursive: true })
    writeFileSync(`${modelFile(LARGE)}.part`, '')
    truncateSync(`${modelFile(LARGE)}.part`, LARGE.bytes - 2 * GB)
    const { ctx, status } = await runtimeOn(mac(96, { freeDisk: 5 * GB }))
    expect((await status()).actions[0]).toEqual({ id: 'install', label: 'Download Qwen3-Coder 30B A3B (18.6 GB)', primary: true })
    await ctx.fiber.dispose()
  })

  it('keeps an installation from before on the model it has, and only offers the bigger one', async () => {
    putEngine()
    put(SMALL)
    const { ctx, status } = await runtimeOn(mac(96))
    const now = await status()
    expect(now).toMatchObject({ state: 'ready', models: [SMALL.id], defaultModel: SMALL.id, detail: 'Qwen3.5 4B is ready. It starts when an agent talks.' })
    // The bigger model is one button away, and it is not the highlighted one: nothing asks to be changed.
    expect(now.actions).toEqual([{ id: `install:${LARGE.id}`, label: 'Download Qwen3-Coder 30B A3B (18.6 GB)' }])
    // Looking wrote nothing down.
    expect(existsSync(choiceFile())).toBe(false)
    await ctx.fiber.dispose()
  })

  it('switches to a model that is already here when asked, and remembers it', async () => {
    putEngine()
    put(SMALL, MIDDLE)
    const first = await runtimeOn(mac(96))
    expect(ids(await first.status())).toEqual([`use:${MIDDLE.id}`, `install:${LARGE.id}`, `remove:${MIDDLE.id}`])
    await first.act(`use:${MIDDLE.id}`)
    expect(await first.status()).toMatchObject({ state: 'ready', models: [MIDDLE.id], defaultModel: MIDDLE.id, detail: 'GPT-OSS 20B is ready. It starts when an agent talks.' })
    // The one it left is offered back, and offered for deleting. Never deleted by the switch.
    expect(ids(await first.status())).toEqual([`use:${SMALL.id}`, `install:${LARGE.id}`, `remove:${SMALL.id}`])
    expect(existsSync(modelFile(SMALL))).toBe(true)
    // Deleting is the one button that asks once more before it acts.
    expect((await first.status()).actions.filter(action => action.confirm !== undefined)).toEqual([{ id: `remove:${SMALL.id}`, label: 'Delete Qwen3.5 4B (2.7 GB)', confirm: 'Yes, delete Qwen3.5 4B' }])
    await first.ctx.fiber.dispose()

    // The app starts again: same model.
    const again = await runtimeOn(mac(96))
    expect((await again.status()).defaultModel).toBe(MIDDLE.id)
    await again.act(`use:${SMALL.id}`)
    expect((await again.status()).defaultModel).toBe(SMALL.id)
    await again.ctx.fiber.dispose()
  })

  it('deletes a model only when asked, and never the one in use', async () => {
    putEngine()
    put(SMALL, MIDDLE)
    const { ctx, status, act } = await runtimeOn(mac(96))
    // With several here, the buttons go largest first.
    put(LARGE)
    expect(ids(await status())).toEqual([`use:${LARGE.id}`, `use:${MIDDLE.id}`, `remove:${LARGE.id}`, `remove:${MIDDLE.id}`])
    rmSync(modelFile(LARGE))
    await expect(act(`remove:${SMALL.id}`)).rejects.toThrow('Qwen3.5 4B is the model in use. Switch to another one before deleting it.')
    await expect(act(`remove:${LARGE.id}`)).rejects.toThrow('That model is not on this computer.')
    expect(existsSync(modelFile(SMALL))).toBe(true)

    // A paused download of it goes too.
    writeFileSync(`${modelFile(LARGE)}.part`, 'half')
    await act(`remove:${MIDDLE.id}`)
    expect(existsSync(modelFile(MIDDLE))).toBe(false)
    expect(existsSync(modelFile(SMALL))).toBe(true)
    expect(existsSync(`${modelFile(LARGE)}.part`)).toBe(true)
    expect(ids(await status())).toEqual([`install:${LARGE.id}`])
    await ctx.fiber.dispose()
  })

  it('does not run what nobody saw work or what does not fit, though its file is here', async () => {
    putEngine()
    put(SMALL, UNSEEN, LARGE)
    // 24 GB has no room for the large one in memory.
    const { ctx, status, act } = await runtimeOn(mac(24))
    const now = await status()
    expect(now.defaultModel).toBe(SMALL.id)
    // Neither can be switched to. Both can be deleted: they only take room.
    expect(ids(now)).toEqual([`install:${MIDDLE.id}`, `remove:${UNSEEN.id}`, `remove:${LARGE.id}`])
    await expect(act(`use:${UNSEEN.id}`)).rejects.toThrow('That model is not on this computer.')
    await expect(act(`use:${LARGE.id}`)).rejects.toThrow('That model is not on this computer.')
    expect(existsSync(choiceFile())).toBe(false)
    await ctx.fiber.dispose()
  })

  it('refuses what this computer was not offered, and what it does not know', async () => {
    putEngine()
    put(SMALL)
    const { ctx, act } = await runtimeOn(mac(24))
    await expect(act(`install:${LARGE.id}`)).rejects.toThrow('That model is not offered for this computer.')
    await expect(act(`install:${UNSEEN.id}`)).rejects.toThrow('That model is not offered for this computer.')
    await expect(act('install:../../etc/passwd')).rejects.toThrow('That model is not offered for this computer.')
    await expect(act('use:')).rejects.toThrow('That model is not on this computer.')
    await expect(act('remove:')).rejects.toThrow('That model is not on this computer.')
    await expect(act('reinstall')).rejects.toThrow('Unknown action "reinstall".')
    expect(existsSync(choiceFile())).toBe(false)
    await ctx.fiber.dispose()
  })

  it('moves to a downloaded model only once it is here whole, and keeps answering meanwhile', async () => {
    const payload = Buffer.from('a small file standing in for a model, served from this test')
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    server = createServer((_request, response) => {
      void held.then(() => {
        response.writeHead(200, { 'content-length': payload.length })
        response.end(payload)
      })
    })
    await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server?.address() as AddressInfo).port}/next.gguf`
    // Bigger than the small model, so it is the one this computer is offered.
    const next: LocalModel = { ...MIDDLE, id: 'next', label: 'Next', file: 'next.gguf', url, sha256: createHash('sha256').update(payload).digest('hex') }
    const wrong: LocalModel = { ...LARGE, id: 'wrong', label: 'Wrong', file: 'wrong.gguf', url, sha256: '0'.repeat(64) }
    putEngine()
    put(SMALL)
    const { ctx, status, act } = await runtimeOn(mac(96), [SMALL, next, wrong])

    const downloading = act(`install:${next.id}`)
    const during = await status()
    // Agents keep being answered by the model that is here.
    expect(during).toMatchObject({ state: 'busy', models: [SMALL.id], defaultModel: SMALL.id, detail: 'Getting Next ready on this computer…' })
    expect(ids(during)).toEqual(['cancel'])
    expect(existsSync(choiceFile())).toBe(false)
    release()
    await downloading
    expect(await status()).toMatchObject({ state: 'ready', models: [next.id], defaultModel: next.id })
    expect(new ModelChoice(choiceFile()).read()).toBe(next.id)

    // A download that does not match its checksum changes nothing, and says so.
    await act('install:wrong')
    const after = await status()
    expect(after).toMatchObject({ state: 'ready', defaultModel: next.id, detail: 'The downloaded file did not match its checksum and was deleted. Try again.' })
    expect(new ModelChoice(choiceFile()).read()).toBe(next.id)
    expect(existsSync(modelFile(wrong))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('answers with the model of the computer whatever model an agent has written on it', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir: dir })
    await ctx.plugin(Bots, { dataDir: dir })
    await ctx.plugin(Chats, { dataDir: dir })
    const fake = (id: string, oneModel: boolean): BotRuntime => ({
      id,
      ...(oneModel ? { oneModel } : {}),
      status: async () => ({ id, label: id, where: 'On this computer', local: true, state: 'ready', detail: '', models: ['the-one-running'], defaultModel: 'the-one-running', actions: [] }),
      async *chat() {
        yield { type: 'text', delta: 'hello' }
      },
    })
    ctx.effect(() => ctx.runtimes.add(fake('builtin', true)))
    ctx.effect(() => ctx.runtimes.add(fake('ollama', false)))
    const onBuiltin = ctx.bots.create({ name: 'Old pick', role: 'helper', runtime: 'builtin', model: 'qwen3.5-4b', instructions: '' })
    const onOllama = ctx.bots.create({ name: 'Own pick', role: 'helper', runtime: 'ollama', model: 'llama3.2:3b', instructions: '' })
    expect(await ctx.chats.pick(onBuiltin)).toMatchObject({ model: 'the-one-running' })
    // A runtime that serves many models still gives the agent the one it names.
    expect(await ctx.chats.pick(onOllama)).toMatchObject({ model: 'llama3.2:3b' })
    await ctx.fiber.dispose()
  })
})

/**
 * Stands in for the engine's server: listens where it is told and says which
 * model it was started with. A model whose file name has `never` in it never
 * comes up.
 */
const FAKE_SERVER = `#!/usr/bin/env node
const http = require('node:http')
const args = process.argv.slice(2)
const value = flag => args[args.indexOf(flag) + 1]
if (value('-m').includes('never')) setInterval(() => {}, 1000)
else http.createServer((request, response) => {
  if (request.url === '/health') response.end('{"status":"ok"}')
  else response.end(JSON.stringify({ alias: value('--alias'), file: value('-m'), key: value('--api-key') }))
}).listen(Number(value('--port')), '127.0.0.1')
`

describe.skipIf(process.platform === 'win32')('the engine, one model at a time', () => {
  const who = async (baseURL: string): Promise<{ alias: string; file: string; key: string } | undefined> =>
    fetch(baseURL.replace(/\/v1$/, '/who')).then(async answer => answer.json() as Promise<{ alias: string; file: string; key: string }>).catch(() => undefined)

  it('starts the model it is told to, and makes room before starting another', async () => {
    putEngine(FAKE_SERVER)
    put(SMALL, MIDDLE)
    const engine = new BuiltinEngine(join(dir, 'local'))
    try {
      expect(engine.onDisk(MODELS).map(model => model.id)).toEqual([SMALL.id, MIDDLE.id])
      expect(engine.installed(SMALL)).toBe(true)
      expect(engine.installed(LARGE)).toBe(false)
      await expect(engine.start(LARGE)).rejects.toThrow('Qwen3-Coder 30B A3B is not downloaded yet.')

      const small = await engine.start(SMALL)
      expect(small.model.id).toBe(SMALL.id)
      expect(await who(small.baseURL)).toMatchObject({ alias: SMALL.id, file: modelFile(SMALL), key: small.apiKey })
      // Asked again for the same one: the same server, not a new start.
      expect(await engine.start(SMALL)).toBe(small)

      const middle = await engine.start(MIDDLE)
      expect(engine.running()).toBe(middle)
      expect(await who(middle.baseURL)).toMatchObject({ alias: MIDDLE.id, file: modelFile(MIDDLE) })
      expect(middle.apiKey).not.toBe(small.apiKey)
      // The first one is gone: one model in memory, not two.
      for (let tries = 0; tries < 40 && (await who(small.baseURL)) !== undefined; tries++) await new Promise(resolve => setTimeout(resolve, 50))
      expect(await who(small.baseURL)).toBeUndefined()

      // The one that runs cannot be deleted from under itself; the other can.
      expect(() => engine.remove(MIDDLE)).toThrow('GPT-OSS 20B is running. Stop it before deleting it.')
      expect(engine.remove(SMALL)).toBe(true)
      expect(engine.remove(SMALL)).toBe(false)
      engine.stop()
      expect(engine.running()).toBeUndefined()
      expect(engine.remove(MIDDLE)).toBe(true)
      expect(engine.onDisk(MODELS)).toEqual([])
    } finally {
      engine.stop()
    }
  })

  it('ends up on the last model asked for when two are asked at once', async () => {
    putEngine(FAKE_SERVER)
    put(SMALL, MIDDLE)
    const engine = new BuiltinEngine(join(dir, 'local'))
    try {
      const [first, second, third] = await Promise.all([engine.start(SMALL), engine.start(MIDDLE), engine.start(MIDDLE)])
      expect(first.model.id).toBe(SMALL.id)
      expect(second.model.id).toBe(MIDDLE.id)
      expect(third).toBe(second)
      expect(engine.running()).toBe(second)
      for (let tries = 0; tries < 40 && (await who(first.baseURL)) !== undefined; tries++) await new Promise(resolve => setTimeout(resolve, 50))
      expect(await who(first.baseURL)).toBeUndefined()
      expect(await who(second.baseURL)).toMatchObject({ alias: MIDDLE.id })
    } finally {
      engine.stop()
    }
  })

  it('gives up a start that was stopped at once, not three minutes later', async () => {
    putEngine(FAKE_SERVER)
    const never: LocalModel = { ...MIDDLE, id: 'never', label: 'Never', file: 'never.gguf' }
    put(never)
    const engine = new BuiltinEngine(join(dir, 'local'))
    try {
      const starting = engine.start(never)
      const outcome = starting.then(() => 'started', (error: Error) => error.message)
      await new Promise(resolve => setTimeout(resolve, 300))
      const began = Date.now()
      engine.stop()
      expect(await outcome).toMatch(/^Never stopped while starting\./)
      expect(Date.now() - began).toBeLessThan(5000)
      expect(engine.running()).toBeUndefined()
    } finally {
      engine.stop()
    }
  })
})
