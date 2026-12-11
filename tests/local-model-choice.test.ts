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
  // The sandbox may put TMPDIR under the app's ESM package.
  if (script !== '') writeFileSync(join(folder, 'package.json'), '{"type":"commonjs"}')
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

  it('does not switch to models that exceed available memory, though their files are here', async () => {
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
    let requests = 0
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    server = createServer((_request, response) => {
      requests += 1
      void held.then(() => {
        response.writeHead(200, { 'content-length': payload.length })
        response.end(payload)
      })
    })
    await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server?.address() as AddressInfo).port}/next.gguf`
    // An untested model is available by explicit action.
    const next: LocalModel = { ...UNSEEN, id: 'next', label: 'Next', file: 'next.gguf', url, sha256: createHash('sha256').update(payload).digest('hex') }
    const wrong: LocalModel = { ...LARGE, id: 'wrong', label: 'Wrong', file: 'wrong.gguf', url, sha256: '0'.repeat(64) }
    const computer = mac(96)
    expect(runsOn(computer, [SMALL, next, wrong])[0]?.id).toBe(next.id)
    putEngine()
    const { ctx, status, act } = await runtimeOn(computer, [SMALL, next, wrong])

    const first = await status()
    expect(first).toMatchObject({ state: 'needs-setup', builtin: { busy: false } })
    expect(first.actions[0]).toMatchObject({ id: 'install', label: expect.stringContaining(wrong.label), primary: true })
    expect(first.builtin?.models.filter(model => model.recommended).map(({ id, tested }) => ({ id, tested })))
      .toEqual([{ id: wrong.id, tested: true }])
    expect(requests).toBe(0)

    put(SMALL)

    const before = await status()
    expect(before).toMatchObject({ state: 'ready', defaultModel: SMALL.id })
    expect(before.builtin?.models.find(model => model.id === next.id)).toMatchObject({
      tested: false, recommended: false, onDisk: false, fitsMemory: true,
    })
    expect(existsSync(modelFile(next))).toBe(false)
    expect(ids(before)).not.toContain(`install:${next.id}`)
    expect(requests).toBe(0)

    const downloading = act(`install:${next.id}`)
    const during = await status()
    // Agents keep being answered by the model that is here.
    expect(during).toMatchObject({ state: 'busy', models: [SMALL.id], defaultModel: SMALL.id, detail: 'Getting Next ready on this computer…' })
    expect(ids(during)).toEqual(['cancel'])
    expect(existsSync(choiceFile())).toBe(false)
    release()
    await downloading
    expect(requests).toBe(1)
    expect(await status()).toMatchObject({ state: 'ready', models: [next.id], defaultModel: next.id })
    expect(new ModelChoice(choiceFile()).read()).toBe(next.id)

    // A download that does not match its checksum changes nothing, and says so.
    await act('install:wrong')
    const after = await status()
    expect(after).toMatchObject({ state: 'ready', defaultModel: next.id, detail: 'The downloaded file did not match its checksum and was deleted. Try again.' })
    expect(new ModelChoice(choiceFile()).read()).toBe(next.id)
    expect(existsSync(modelFile(wrong))).toBe(false)

    await act(`use:${SMALL.id}`)
    expect(ids(await status())).toContain(`use:${next.id}`)
    await act(`use:${next.id}`)
    expect(await status()).toMatchObject({ state: 'ready', defaultModel: next.id })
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

describe('what the screen is told about this computer and its models', () => {
  const model = (status: RuntimeStatus, id: string) => {
    const found = status.builtin?.models.find(each => each.id === id)
    if (found === undefined) throw new Error(`no ${id} in the view`)
    return found
  }

  it('says what the computer has and lists all nine Regular catalog models, largest first', async () => {
    const { ctx, status } = await runtimeOn(mac(96, { chip: 'Apple M2 Max' }), LOCAL_MODELS)
    const seen = await status()
    expect(seen.builtin?.computer).toEqual({ chip: 'Apple M2 Max', system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 96, budgetGb: 96 * 0.6, freeDiskGb: 500 })
    expect(seen.builtin?.busy).toBe(false)
    const regular = LOCAL_MODELS.filter(each => each.section === 'regular').sort((a, b) => b.bytes - a.bytes)
    expect(seen.builtin?.models).toHaveLength(9)
    expect(seen.builtin?.models.map(({ id, section, source, base, tested }) => ({ id, section, source, base, tested }))).toEqual(
      regular.map(({ id, section, source, base, proven }) => ({ id, section, source, base, tested: proven })),
    )
    expect(seen.builtin?.models.filter(each => each.recommended).map(({ id, tested }) => ({ id, tested }))).toEqual([
      { id: LARGE.id, tested: true },
    ])
    expect(model(seen, LARGE.id)).toEqual({
      id: LARGE.id, label: 'Qwen3-Coder 30B A3B', section: 'regular', source: LARGE.source, tested: true, sizeGb: LARGE.bytes / GB, thinks: false, usesGb: 20.9,
      quantization: 'Q4_K_M',
      // The rule's own numbers: the file plus 3 GB of memory, and the file plus 2 GB of disk.
      needMemoryGb: LARGE.bytes / GB + 3, needDiskGb: LARGE.bytes / GB + 2, haveGb: 0,
      onDisk: false, inUse: false, recommended: true, fitsMemory: true, fitsDisk: true,
    })
    expect(model(seen, MIDDLE.id)).toMatchObject({ thinks: true, usesGb: 12.4, recommended: false, needMemoryGb: MIDDLE.bytes / GB + 2 })
    await ctx.fiber.dispose()
  })

  it('keeps section acceptance local and preserves a selected model when its section is hidden', async () => {
    const heretic = known('qwen3.8-27b-abliterated', false)
    putEngine()
    put(SMALL, heretic)
    const first = await runtimeOn(mac(96), LOCAL_MODELS)
    const hidden = [
      { id: 'heretic', accepted: false, models: 1 },
      { id: 'uncensored', accepted: false, models: 2 },
    ]
    expect((await first.status()).builtin?.sections).toEqual(hidden)
    expect((await first.status()).builtin?.models.every(each => each.section === 'regular')).toBe(true)
    await expect(first.act(`use:${heretic.id}`)).rejects.toThrow()
    const before = Date.now()
    await first.act('section:accept:heretic')
    const acceptedAt = (await first.status()).builtin?.sections[0]?.acceptedAt
    expect(acceptedAt).toBeGreaterThanOrEqual(before)
    expect(acceptedAt).toBeLessThanOrEqual(Date.now())
    await first.ctx.fiber.dispose()

    const { ctx, status, act } = await runtimeOn(mac(96), LOCAL_MODELS)
    try {
      const accepted = await status()
      expect(accepted.builtin?.sections).toEqual([{ ...hidden[0], accepted: true, acceptedAt }, hidden[1]])
      expect(accepted.builtin?.models.filter(each => each.section !== 'regular').map(each => each.id)).toEqual([heretic.id])
      await act(`use:${heretic.id}`)
      expect(await status()).toMatchObject({ defaultModel: heretic.id })
      expect(model(await status(), heretic.id).inUse).toBe(true)
      await act('section:hide:heretic')
      const after = await status()
      expect(after.builtin?.sections).toEqual(hidden)
      expect(after.builtin?.models.every(each => each.section === 'regular')).toBe(true)
      expect(after).toMatchObject({ state: 'ready', models: [], defaultModel: heretic.id })
      expect(existsSync(modelFile(heretic))).toBe(true)
      await act(`use:${SMALL.id}`)
      expect(await status()).toMatchObject({ defaultModel: SMALL.id })
      await expect(act(`use:${heretic.id}`)).rejects.toThrow()
      await act('section:accept:uncensored')
      const uncensored = (await status()).builtin?.models.filter(each => each.section !== 'regular')
      expect(uncensored?.map(each => each.section)).toEqual(['uncensored', 'uncensored'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('says which models this computer cannot run, and why', async () => {
    const small = await runtimeOn(mac(24))
    const onSmall = await small.status()
    expect(model(onSmall, LARGE.id)).toMatchObject({ fitsMemory: false, unavailable: 'memory', recommended: false })
    expect(model(onSmall, MIDDLE.id)).toMatchObject({ fitsMemory: true, recommended: true })
    expect(model(onSmall, MIDDLE.id)).not.toHaveProperty('unavailable')
    await small.ctx.fiber.dispose()

    // Off Apple Silicon the reason is the system, whatever the memory.
    const other = await runtimeOn({ platform: 'linux', arch: 'x64', memory: 96 * GIB, freeDisk: 500 * GB })
    const onOther = await other.status()
    expect(onOther.builtin?.computer).toMatchObject({ system: 'Linux', arch: 'x64', appleSilicon: false })
    expect(onOther.builtin?.computer).not.toHaveProperty('chip')
    expect(model(onOther, LARGE.id).unavailable).toBe('system')
    expect(model(onOther, SMALL.id)).toMatchObject({ recommended: true, fitsMemory: true })
    await other.ctx.fiber.dispose()
  })

  it('does not say how much memory a model takes on a computer it was not measured for', async () => {
    // The figures were taken with the context a computer with 16 GB or more gets. One with 8 GB gets half.
    const eight = await runtimeOn(mac(8))
    expect(model(await eight.status(), SMALL.id)).not.toHaveProperty('usesGb')
    await eight.ctx.fiber.dispose()
    const sixteen = await runtimeOn(mac(16))
    expect(model(await sixteen.status(), SMALL.id).usesGb).toBe(5.3)
    await sixteen.ctx.fiber.dispose()
  })

  it('says why no model runs on a computer with too little memory, and still says what it has', async () => {
    const { ctx, status } = await runtimeOn(mac(4, { chip: 'Apple M1' }))
    const seen = await status()
    expect(seen.state).toBe('unavailable')
    expect(seen.builtin).toMatchObject({ models: [], computer: { chip: 'Apple M1', memoryGb: 4, blocked: 'A local model needs at least 8 GB of memory. This computer has 4 GB.' } })
    await ctx.fiber.dispose()
  })

  it('says where each model stands: in use, on this computer, or left half-way', async () => {
    putEngine()
    put(SMALL, MIDDLE)
    // Half of the large one, as a download that was stopped leaves it. A sparse file: the test writes nothing.
    writeFileSync(`${modelFile(LARGE)}.part`, '')
    truncateSync(`${modelFile(LARGE)}.part`, LARGE.bytes / 2)
    const { ctx, status } = await runtimeOn(mac(96, { freeDisk: 12 * GB }))
    const seen = await status()
    expect(model(seen, SMALL.id)).toMatchObject({ onDisk: true, inUse: true, haveGb: SMALL.bytes / GB, needDiskGb: 0 })
    expect(model(seen, SMALL.id)).not.toHaveProperty('download')
    expect(model(seen, MIDDLE.id)).toMatchObject({ onDisk: true, inUse: false, fitsMemory: true })
    // The half that is here needs no room again: 12 GB free is enough for the other half and the margin.
    expect(model(seen, LARGE.id)).toMatchObject({ onDisk: false, download: { state: 'paused', percent: 50 }, haveGb: LARGE.bytes / 2 / GB, needDiskGb: LARGE.bytes / 2 / GB + 2, fitsDisk: true, recommended: true })
    await ctx.fiber.dispose()

    const tight = await runtimeOn(mac(96, { freeDisk: 5 * GB }))
    expect(model(await tight.status(), LARGE.id)).toMatchObject({ fitsDisk: false, recommended: false })
    await tight.ctx.fiber.dispose()
  })

  it('runs one download at a time, says so, and keeps a pick the person made meanwhile', async () => {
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
    const next: LocalModel = { ...LARGE, id: 'next', label: 'Next', file: 'next.gguf', url, sha256: createHash('sha256').update(payload).digest('hex') }
    putEngine()
    put(SMALL, MIDDLE)
    const { ctx, status, act } = await runtimeOn(mac(96), [SMALL, MIDDLE, next])

    const downloading = act(`install:${next.id}`)
    const during = await status()
    expect(during.builtin?.busy).toBe(true)
    expect(model(during, next.id).download).toEqual({ state: 'running' })
    // A second download is refused in words, not ignored. Asking again for the same one is not an error.
    put()
    rmSync(modelFile(MIDDLE))
    await expect(act(`install:${MIDDLE.id}`)).rejects.toThrow('Next is downloading. One download runs at a time: wait for it or cancel it first.')
    await expect(act(`install:${next.id}`)).resolves.toBeUndefined()
    put(MIDDLE)

    // While it comes down the person picks another model that is already here.
    await act(`use:${MIDDLE.id}`)
    release()
    await downloading
    const after = await status()
    // The download ends up on this computer, ready to use. It does not take the pick back.
    expect(after).toMatchObject({ state: 'ready', defaultModel: MIDDLE.id })
    expect(model(after, next.id)).toMatchObject({ onDisk: true, inUse: false })
    expect(model(after, MIDDLE.id).inUse).toBe(true)
    expect(new ModelChoice(choiceFile()).read()).toBe(MIDDLE.id)
    await ctx.fiber.dispose()
  })

  it('says when a download was stopped by the person and when it failed', async () => {
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    server = createServer((_request, response) => {
      void held.then(() => {
        response.writeHead(200, { 'content-length': 3 })
        response.end('abc')
      })
    })
    await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server?.address() as AddressInfo).port}/next.gguf`
    const next: LocalModel = { ...LARGE, id: 'next', label: 'Next', file: 'next.gguf', url, sha256: '0'.repeat(64) }
    putEngine()
    put(SMALL)
    const { ctx, status, act } = await runtimeOn(mac(96), [SMALL, next])

    // Stopped by the person: paused, with nothing to resume from yet.
    const first = act(`install:${next.id}`)
    await act('cancel')
    await first
    expect(model(await status(), next.id).download).toEqual({ state: 'paused', percent: 0 })
    expect((await status()).builtin?.busy).toBe(false)

    // Asked again, it arrives and does not match its checksum: failed, and the sentence says why.
    const second = act(`install:${next.id}`)
    release()
    await second
    expect(model(await status(), next.id).download).toEqual({ state: 'failed', percent: 0, failure: 'The downloaded file did not match its checksum and was deleted. Try again.' })
    // The model in use was never touched.
    expect(await status()).toMatchObject({ state: 'ready', defaultModel: SMALL.id })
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
  else response.end(JSON.stringify({ alias: value('--alias'), file: value('-m'), authorized: request.headers.authorization === 'Bearer ' + value('--api-key') }))
}).listen(Number(value('--port')), '127.0.0.1')
`

describe.skipIf(process.platform === 'win32')('the engine, one model at a time', () => {
  const who = async ({ baseURL, apiKey }: { baseURL: string; apiKey: string }) =>
    fetch(baseURL + '/models', { headers: { authorization: 'Bearer ' + apiKey } })
      .then(async answer => answer.json()).catch(() => undefined)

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
      expect(await who(small)).toMatchObject({ alias: SMALL.id, file: modelFile(SMALL), authorized: true })
      // Asked again for the same one: the same server, not a new start.
      expect(await engine.start(SMALL)).toBe(small)
      const slot = engine.reserve(small)
      await expect(engine.start(MIDDLE)).rejects.toThrow('different local model is in use')
      slot.release()

      const middle = await engine.start(MIDDLE)
      expect(engine.running()).toBe(middle)
      expect(await who(middle)).toMatchObject({ alias: MIDDLE.id, file: modelFile(MIDDLE) })
      expect(middle.apiKey).not.toBe(small.apiKey)
      // The first one is gone: one model in memory, not two.
      for (let tries = 0; tries < 40 && (await who(small)) !== undefined; tries++) await new Promise(resolve => setTimeout(resolve, 50))
      expect(await who(small)).toBeUndefined()

      // The one that runs cannot be deleted from under itself; the other can.
      expect(() => engine.remove(MIDDLE)).toThrow('GPT-OSS 20B is running. Stop it before deleting it.')
      expect(engine.remove(SMALL)).toBe(true)
      expect(engine.remove(SMALL)).toBe(false)
      engine.stop()
      expect(engine.running()).toBeUndefined()
      expect(engine.remove(MIDDLE)).toBe(true)
      expect(engine.onDisk(MODELS)).toEqual([])
    } finally {
      await engine.close()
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
      for (let tries = 0; tries < 40 && (await who(first)) !== undefined; tries++) await new Promise(resolve => setTimeout(resolve, 50))
      expect(await who(first)).toBeUndefined()
      expect(await who(second)).toMatchObject({ alias: MIDDLE.id })
    } finally {
      await engine.close()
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
      await engine.close()
    }
  })
})
