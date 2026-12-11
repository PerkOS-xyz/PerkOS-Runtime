/**
 * The built-in local model: a pinned llama.cpp server build and a GGUF model
 * from the catalog, downloaded into `<dataDir>/local/` and run on 127.0.0.1
 * with a key that changes on every start. No account, no provider key, no
 * Ollama.
 *
 * Engine pins match the official llama.cpp release assets (build b11671);
 * every model is pinned to a Hugging Face commit and its SHA-256
 * (catalog.ts).
 *
 * The engine runs the model it is told to and knows nothing about which one
 * a computer should run (choice.ts) or who is asking. One model is loaded at
 * a time: asking for another stops the one that runs first.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { launchCli } from '../../core/perf'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { downloadVerified, type DownloadProgress } from '../../core/download'
import { readJson, writeJson } from '../../core/store'
import { LOCAL_MODELS, SMALLEST_MODEL, type Computer, type LocalModel } from './catalog'
import { serverProcesses, type ServerProcesses } from './server-processes'
import { BuiltinAdmission } from './admission'

import type { LocalMemoryProfile } from '../../../shared/contract'

const ENGINE_BUILD = 'b11671'
const ENGINE_RELEASE = `https://github.com/ggml-org/llama.cpp/releases/download/${ENGINE_BUILD}`
const SERVER_BINARY = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
const visionProjector = {
  file: 'Qwen3.5-4B-mmproj-F16.gguf', bytes: 672423616,
  url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/mmproj-F16.gguf',
  sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
}
const activeEngines = new Set<BuiltinEngine>()
let shuttingDown = false

export async function shutdownBuiltinEngines(): Promise<void> {
  shuttingDown = true
  await Promise.all([...activeEngines].map(engine => engine.close()))
}

/** CPU or Metal builds per `platform-arch`; GPU-vendor builds are not offered yet. */
const ENGINE_PINS: Readonly<Record<string, { readonly asset: string; readonly sha256: string }>> = {
  'darwin-arm64': { asset: `llama-${ENGINE_BUILD}-bin-macos-arm64.tar.gz`, sha256: '0f9c093f77b9c194f2f097df6204d9f5f8758968815e7db0374e98b0485ef9df' },
  'darwin-x64': { asset: `llama-${ENGINE_BUILD}-bin-macos-x64.tar.gz`, sha256: 'd664a72c4c716e6fb0b90d4b2bf1c8dc2e6cff083cdbee26294fcc4f8d89366d' },
  'linux-arm64': { asset: `llama-${ENGINE_BUILD}-bin-ubuntu-arm64.tar.gz`, sha256: '18709d3ae6152d486e8c4ef1f6768a15918a57a1ecf331315e0964d69b838525' },
  'linux-x64': { asset: `llama-${ENGINE_BUILD}-bin-ubuntu-x64.tar.gz`, sha256: 'e4120fe6742ce204891496deb95fa49453bdb400ed85807474dbe470f98d45bd' },
  'win32-arm64': { asset: `llama-${ENGINE_BUILD}-bin-win-cpu-arm64.zip`, sha256: '80bae6519b3f8bd1e637789cbd3f65ce2112e60b50fb7f934fa1ef34e31f1b54' },
  'win32-x64': { asset: `llama-${ENGINE_BUILD}-bin-win-cpu-x64.zip`, sha256: 'a9a407979a351add66016ffb558a53de8b6655fed1eec362591d66ea671fec81' },
}

/** A model server that is up: where it listens, its key for this run, and what it loaded. */
export interface LocalServer {
  baseURL: string
  apiKey: string
  context: number
  profile: LocalMemoryProfile
  model: LocalModel
  vision?: boolean
}

const GIB = 1024 ** 3

/** Default to one smaller context on Apple Silicon computers up to the tested memory tier. */
export function defaultMemoryProfile({ platform, arch, memory }: Pick<Computer, 'platform' | 'arch' | 'memory'>): LocalMemoryProfile {
  return platform === 'darwin' && arch === 'arm64' && memory <= 36 * GIB ? 'low-memory' : 'balanced'
}

/** Reserve a full context per slot; smaller machines queue requests in one slot. */
export function contextPlan(memory: number, profile: LocalMemoryProfile = 'balanced'): { slots: number; context: number } {
  if (profile === 'low-memory') return { slots: 1, context: 32768 }
  return {
    slots: memory >= 64 * GIB ? 4 : memory >= 32 * GIB ? 2 : 1,
    context: memory >= 16 * GIB ? 65536 : 32768,
  }
}

/**
 * @returns why this machine cannot run the built-in model, or undefined when it can.
 */
export function unsupportedReason(platform: string = process.platform, arch: string = process.arch, memory: number = totalmem()): string | undefined {
  if (ENGINE_PINS[`${platform}-${arch}`] === undefined) return `The built-in model has no engine for ${platform} ${arch} yet.`
  if (memory < 8 * GIB) return `A local model needs at least 8 GB of memory. This computer has ${Math.floor(memory / GIB)} GB.`
  return undefined
}

/** One installation under the app's data folder: the engine, the models and the server. */
export class BuiltinEngine {
  private child: { process: ChildProcess; ended: Promise<void> } | undefined
  private server: LocalServer | undefined
  private admission: BuiltinAdmission | undefined
  private starting: { model: LocalModel; done: Promise<LocalServer> } | undefined
  private closed = false
  private readonly stopOnExit = (): void => this.stop()

  constructor(
    private readonly root: string,
    private readonly processes: ServerProcesses = serverProcesses,
    private readonly defaultProfile: LocalMemoryProfile = 'balanced',
  ) {
    this.sweep()
  }

  get profile(): LocalMemoryProfile {
    try {
      const saved = readJson(join(this.root, 'memory-profile.json'), undefined)
      if (saved === 'low-memory' || saved === 'balanced') return saved
    } catch {
      // A missing or unreadable preference uses the computer's default.
    }
    return this.defaultProfile
  }

  setProfile(profile: LocalMemoryProfile): void {
    writeJson(join(this.root, 'memory-profile.json'), profile)
  }

  private get engineDir(): string {
    return join(this.root, 'engine', ENGINE_BUILD)
  }

  private get serverRecord(): string {
    return join(this.engineDir, 'server.json')
  }

  private modelPath(model: LocalModel): string {
    return join(this.root, 'models', model.file)
  }

  supportsVision(model: LocalModel): boolean {
    return model.id === SMALLEST_MODEL.id && process.platform === 'darwin' && process.arch === 'arm64' && totalmem() >= 16 * GIB
  }

  private get projector(): string { return join(this.root, 'models', visionProjector.file) }

  visionInstalled(model: LocalModel): boolean {
    return this.supportsVision(model) && statSync(this.projector, { throwIfNoEntry: false })?.size === visionProjector.bytes
  }

  async installVision(model: LocalModel, signal: AbortSignal): Promise<void> {
    if (!this.installed(model) || !this.supportsVision(model)) throw new Error('Choose an installed model that supports local vision.')
    await downloadVerified(visionProjector, this.projector, undefined, signal)
  }

  private binary(): string | undefined {
    if (!existsSync(this.engineDir)) return undefined
    for (const entry of readdirSync(this.engineDir, { withFileTypes: true, recursive: true })) {
      if (entry.isFile() && entry.name === SERVER_BINARY) return join(entry.parentPath, entry.name)
    }
    return undefined
  }

  sweep(): number {
    const engineRoot = join(this.root, 'engine')
    if (!existsSync(engineRoot)) return 0
    const binaries = new Set(readdirSync(engineRoot, { withFileTypes: true, recursive: true })
      .filter(entry => entry.isFile() && entry.name === SERVER_BINARY)
      .map(entry => realpathSync(join(entry.parentPath, entry.name))))
    let recorded: { pid?: number; port?: number } | undefined
    try { recorded = readJson(this.serverRecord, undefined) as typeof recorded } catch { /* A damaged record can still be recovered by the orphan sweep. */ }
    const stale = binaries.size === 0 ? [] : this.processes.list()
      .filter(entry => entry.orphaned && entry.pid > 1 && binaries.has(entry.binary))
    const previous = stale.find(entry => entry.pid === recorded?.pid)
    if (previous) this.processes.kill(previous.pid)
    if (this.child === undefined) rmSync(this.serverRecord, { force: true })
    for (const entry of stale) {
      if (entry !== previous) this.processes.kill(entry.pid)
    }
    return stale.length
  }

  private releaseIfIdle(): void {
    if (this.child === undefined && this.starting === undefined) activeEngines.delete(this)
  }

  /** @returns true when the model's verified file is on disk. A download in progress does not count. */
  has(model: LocalModel): boolean {
    return existsSync(this.modelPath(model))
  }

  /** @returns the models whose verified file is on disk. */
  onDisk(models: readonly LocalModel[] = LOCAL_MODELS): LocalModel[] {
    return models.filter(model => this.has(model))
  }

  /** @returns the bytes of a model on disk: its whole file, or what a paused download left. */
  bytesOf(model: LocalModel): number {
    const path = this.modelPath(model)
    for (const candidate of [path, `${path}.part`]) {
      if (existsSync(candidate)) return statSync(candidate).size
    }
    return 0
  }

  /** @returns true when the engine and the model are both on disk and verified. */
  installed(model: LocalModel): boolean {
    return this.binary() !== undefined && this.has(model)
  }

  reserve(server: LocalServer) {
    if (this.server !== server || this.admission === undefined
      || (this.starting !== undefined && this.starting.model.id !== server.model.id)) {
      throw new Error('The local model changed. Create a new reservation for this model.')
    }
    return this.admission.reserve()
  }

  /** @returns the running server, or undefined. */
  running(): LocalServer | undefined {
    return this.server
  }

  /**
   * Download and unpack the engine, then download the model.
   * @param model - the model to get.
   * @param onProgress - stage label and percent.
   * @param signal - cancels; partial files are kept for a resume.
   */
  async install(model: LocalModel, onProgress: (label: string, percent: number | undefined) => void, signal: AbortSignal): Promise<void> {
    const pin = ENGINE_PINS[`${process.platform}-${process.arch}`]
    if (pin === undefined) throw new Error('No engine for this platform.')
    const percentOf = (label: string): DownloadProgress => (done, total) => onProgress(label, total === undefined ? undefined : Math.floor((done / total) * 100))
    if (this.binary() === undefined) {
      const archive = join(this.root, 'downloads', pin.asset)
      await downloadVerified({ url: `${ENGINE_RELEASE}/${pin.asset}`, sha256: pin.sha256 }, archive, percentOf('Downloading the engine'), signal)
      rmSync(this.engineDir, { recursive: true, force: true })
      mkdirSync(this.engineDir, { recursive: true })
      // bsdtar on macOS and Windows 10+ reads .tar.gz and .zip; GNU tar on Linux reads the .tar.gz assets.
      const unpack = spawnSync('tar', ['-xf', archive, '-C', this.engineDir], { stdio: 'ignore' })
      if (unpack.error !== undefined || unpack.status !== 0) throw new Error('Could not unpack the engine.')
      if (this.binary() === undefined) throw new Error('The engine archive has no llama-server.')
      rmSync(archive, { force: true })
    }
    await downloadVerified({ url: model.url, sha256: model.sha256 }, this.modelPath(model), percentOf(`Downloading ${model.label}`), signal)
  }

  /**
   * Start the server with a model, or return the one already running it.
   * One model is loaded at a time: when another runs or is starting, it is
   * let finish starting and stopped first. An answer it was giving is cut.
   * @param model - the model to run.
   */
  async start(model: LocalModel, { replaceModel = true }: { replaceModel?: boolean } = {}): Promise<LocalServer> {
    const current = this.starting?.model ?? this.server?.model
    if (current !== undefined && current.id !== model.id && (!replaceModel || this.admission?.reserved)) {
      throw new Error('A different local model is in use. Try the reservation again when it is free.')
    }
    if (this.closed || shuttingDown) throw new Error('The built-in model engine is shutting down.')
    if (this.starting !== undefined) {
      if (this.starting.model.id === model.id) return this.starting.done
    } else if (this.server?.model.id === model.id) {
      return this.server
    }
    // Silent: the earlier start's caller gets its error; this one only waits for it to end.
    const before = this.starting?.done.catch(() => undefined)
    const done = (async () => {
      await before
      if (this.closed) throw new Error('The built-in model engine is shutting down.')
      this.stop()
      await this.child?.ended
      return this.launch(model)
    })()
    const entry = { model, done }
    this.starting = entry
    activeEngines.add(this)
    const settled = (): void => {
      if (this.starting === entry) this.starting = undefined
      this.releaseIfIdle()
    }
    done.then(settled, settled)
    return done
  }

  private async launch(model: LocalModel): Promise<LocalServer> {
    const binary = this.binary()
    if (binary === undefined || !this.has(model)) throw new Error(`${model.label} is not downloaded yet.`)
    const port = await freePort()
    if (this.closed) throw new Error('The built-in model engine is shutting down.')
    this.sweep()
    const apiKey = `local-${randomBytes(24).toString('hex')}`
    const profile = this.profile
    const { slots, context } = contextPlan(totalmem(), profile)
    const vision = this.visionInstalled(model)
    const logFile = join(this.root, 'logs', 'llama-server.log')
    mkdirSync(dirname(logFile), { recursive: true })
    const log = openSync(logFile, 'w')
    let child: ChildProcess
    try {
      child = launchCli('builtin', 'serve', () => spawn(binary, [
        '-m', this.modelPath(model),
        ...(vision ? ['--mmproj', this.projector] : []),
        '--alias', model.id,
        '--host', '127.0.0.1',
        '--port', String(port),
        '--api-key', apiKey,
        '-c', String(slots * context),
        '--parallel', String(slots),
        '--kv-unified',
        '--kv-unified-per-slot', String(context),
        '-ngl', '99',
        '--jinja',
        '--no-ui',
      ], { cwd: dirname(binary), stdio: ['ignore', log, log], windowsHide: true }))
    } finally {
      closeSync(log)
    }
    let spawnError: Error | undefined
    const ended = new Promise<void>(resolve => {
      const clear = (): void => {
        if (this.child?.process !== child) return
        process.removeListener('exit', this.stopOnExit)
        this.child = undefined
        this.closeAdmission()
        this.releaseIfIdle()
        resolve()
        try { rmSync(this.serverRecord, { force: true }) } catch { /* The next start can clear this record. */ }
      }
      child.once('exit', clear)
      child.on('error', error => {
        spawnError = error
        if (child.pid === undefined) clear()
      })
    })
    this.child = { process: child, ended }
    process.once('exit', this.stopOnExit)
    if (child.pid !== undefined) {
      try { writeJson(this.serverRecord, { pid: child.pid, port }) } catch (error) {
        this.stop()
        throw error
      }
    }

    const deadline = Date.now() + 180_000
    while (this.child?.process === child && !child.killed && Date.now() < deadline) {
      // Silent: a refused connection means the server is still loading the model; the deadline below says when it never answers.
      const health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined)
      if (health?.ok === true && this.child?.process === child && !child.killed) {
        const admission = new BuiltinAdmission(port, apiKey, slots)
        try {
          const baseURL = await admission.start()
          if (this.child?.process !== child || child.killed) throw new Error('The local model stopped while starting.')
          this.admission = admission
          this.server = { baseURL, apiKey: admission.apiKey, context, profile, model }
        } catch (error) {
          admission.close()
          this.stop()
          throw error
        }
        if (vision) this.server.vision = true
        return this.server
      }
      await Promise.race([sleep(400), ended])
    }
    if (spawnError !== undefined) throw spawnError
    if (this.child?.process !== child || child.killed) {
      const tail = readFileSync(logFile, 'utf8').split('\n').slice(-6).join('\n')
      const hint = process.platform === 'linux' ? ' On Linux the engine needs libgomp1 (for example: sudo apt install libgomp1).' : ''
      throw new Error(`${model.label} stopped while starting.${hint}\n${tail}`)
    }
    this.stop()
    throw new Error(`${model.label} did not start within 3 minutes.`)
  }

  /**
   * Delete a model's file, and what a paused download of it left.
   * @returns true when there was something to delete.
   * @throws when the model is running or starting: it is stopped first, by whoever asks.
   */
  remove(model: LocalModel): boolean {
    if (this.server?.model.id === model.id || this.starting?.model.id === model.id) {
      throw new Error(`${model.label} is running. Stop it before deleting it.`)
    }
    const path = this.modelPath(model)
    const had = existsSync(path) || existsSync(`${path}.part`)
    rmSync(path, { force: true })
    rmSync(`${path}.part`, { force: true })
    return had
  }

  private closeAdmission(): void {
    this.admission?.close()
    this.admission = undefined
    this.server = undefined
  }

  /** Stop the server if it runs. */
  stop(): void {
    this.closeAdmission()
    const child = this.child?.process
    if (child && !child.killed) child.kill('SIGKILL')
  }

  /** Prevent a queued start and wait for the current child to exit. */
  async close(): Promise<void> {
    this.closed = true
    this.stop()
    await this.child?.ended
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}
