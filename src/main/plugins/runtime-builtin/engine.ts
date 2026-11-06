/**
 * The built-in local model: a pinned llama.cpp server build and one small
 * GGUF model, downloaded into `<dataDir>/local/` and run on 127.0.0.1 with a
 * key that changes on every start. No account, no provider key, no Ollama.
 *
 * Engine pins match the official llama.cpp release assets (build b11671);
 * the model is pinned to a Hugging Face commit and its SHA-256. The same pins
 * ship in PerkOS Harness's launcher.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { downloadVerified, type DownloadProgress } from '../../core/download'

const ENGINE_BUILD = 'b11671'
const ENGINE_RELEASE = `https://github.com/ggml-org/llama.cpp/releases/download/${ENGINE_BUILD}`

/** CPU or Metal builds per `platform-arch`; GPU-vendor builds are not offered yet. */
const ENGINE_PINS: Readonly<Record<string, { readonly asset: string; readonly sha256: string }>> = {
  'darwin-arm64': { asset: `llama-${ENGINE_BUILD}-bin-macos-arm64.tar.gz`, sha256: '0f9c093f77b9c194f2f097df6204d9f5f8758968815e7db0374e98b0485ef9df' },
  'darwin-x64': { asset: `llama-${ENGINE_BUILD}-bin-macos-x64.tar.gz`, sha256: 'd664a72c4c716e6fb0b90d4b2bf1c8dc2e6cff083cdbee26294fcc4f8d89366d' },
  'linux-arm64': { asset: `llama-${ENGINE_BUILD}-bin-ubuntu-arm64.tar.gz`, sha256: '18709d3ae6152d486e8c4ef1f6768a15918a57a1ecf331315e0964d69b838525' },
  'linux-x64': { asset: `llama-${ENGINE_BUILD}-bin-ubuntu-x64.tar.gz`, sha256: 'e4120fe6742ce204891496deb95fa49453bdb400ed85807474dbe470f98d45bd' },
  'win32-arm64': { asset: `llama-${ENGINE_BUILD}-bin-win-cpu-arm64.zip`, sha256: '80bae6519b3f8bd1e637789cbd3f65ce2112e60b50fb7f934fa1ef34e31f1b54' },
  'win32-x64': { asset: `llama-${ENGINE_BUILD}-bin-win-cpu-x64.zip`, sha256: 'a9a407979a351add66016ffb558a53de8b6655fed1eec362591d66ea671fec81' },
}

/** The built-in model. */
export const BUILTIN_MODEL = {
  id: 'qwen3.5-4b',
  label: 'Qwen3.5 4B',
  file: 'Qwen3.5-4B-Q4_K_M.gguf',
  url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf',
  sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
  size: '2.7 GB',
} as const

const GIB = 1024 ** 3

/**
 * @returns why this machine cannot run the built-in model, or undefined when it can.
 */
export function unsupportedReason(platform: string = process.platform, arch: string = process.arch, memory: number = totalmem()): string | undefined {
  if (ENGINE_PINS[`${platform}-${arch}`] === undefined) return `The built-in model has no engine for ${platform} ${arch} yet.`
  if (memory < 8 * GIB) return `The built-in model needs at least 8 GB of memory; this computer has ${(memory / GIB).toFixed(1)} GB.`
  return undefined
}

/** Paths of one installation under the app's data folder. */
export class BuiltinEngine {
  private child: ChildProcess | undefined
  private server: { baseURL: string; apiKey: string; context: number } | undefined
  private starting: Promise<{ baseURL: string; apiKey: string; context: number }> | undefined

  constructor(private readonly root: string) {}

  private get engineDir(): string {
    return join(this.root, 'engine', ENGINE_BUILD)
  }

  private get modelPath(): string {
    return join(this.root, 'models', BUILTIN_MODEL.file)
  }

  private binary(): string | undefined {
    if (!existsSync(this.engineDir)) return undefined
    const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
    for (const entry of readdirSync(this.engineDir, { withFileTypes: true, recursive: true })) {
      if (entry.isFile() && entry.name === name) return join(entry.parentPath, entry.name)
    }
    return undefined
  }

  /** @returns true when the engine and the model are both on disk and verified. */
  installed(): boolean {
    return this.binary() !== undefined && existsSync(this.modelPath)
  }

  /** @returns the running server, or undefined. */
  running(): { baseURL: string; apiKey: string; context: number } | undefined {
    return this.server
  }

  /**
   * Download and unpack the engine, then download the model.
   * @param onProgress - stage label and percent.
   * @param signal - cancels; partial files are kept for a resume.
   */
  async install(onProgress: (label: string, percent: number | undefined) => void, signal: AbortSignal): Promise<void> {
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
    await downloadVerified({ url: BUILTIN_MODEL.url, sha256: BUILTIN_MODEL.sha256 }, this.modelPath, percentOf(`Downloading ${BUILTIN_MODEL.label}`), signal)
  }

  /** Start the server once, or return the one already running. */
  async start(): Promise<{ baseURL: string; apiKey: string; context: number }> {
    if (this.server !== undefined) return this.server
    this.starting ??= this.launch().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async launch(): Promise<{ baseURL: string; apiKey: string; context: number }> {
    const binary = this.binary()
    if (binary === undefined || !existsSync(this.modelPath)) throw new Error('The built-in model is not downloaded yet.')
    const port = await freePort()
    const apiKey = `local-${randomBytes(24).toString('hex')}`
    const context = totalmem() >= 16 * GIB ? 65536 : 32768
    const logFile = join(this.root, 'logs', 'llama-server.log')
    mkdirSync(dirname(logFile), { recursive: true })
    const log = openSync(logFile, 'w')
    const child = spawn(binary, [
      '-m', this.modelPath,
      '--alias', BUILTIN_MODEL.id,
      '--host', '127.0.0.1',
      '--port', String(port),
      '--api-key', apiKey,
      '-c', String(context),
      '-ngl', '99',
      '--jinja',
      '--no-ui',
    ], { cwd: dirname(binary), stdio: ['ignore', log, log], windowsHide: true })
    closeSync(log)
    this.child = child
    child.once('exit', () => {
      if (this.child === child) {
        this.child = undefined
        this.server = undefined
      }
    })

    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const tail = readFileSync(logFile, 'utf8').split('\n').slice(-6).join('\n')
        const hint = process.platform === 'linux' ? ' On Linux the engine needs libgomp1 (for example: sudo apt install libgomp1).' : ''
        throw new Error(`The built-in model stopped while starting.${hint}\n${tail}`)
      }
      // A refused connection means the server is still loading the model.
      const health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined)
      if (health?.ok === true) {
        this.server = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey, context }
        return this.server
      }
      await sleep(400)
    }
    child.kill()
    throw new Error('The built-in model did not start within 3 minutes.')
  }

  /** Stop the server if it runs. */
  stop(): void {
    this.child?.kill()
    this.child = undefined
    this.server = undefined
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
