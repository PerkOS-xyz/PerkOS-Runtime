import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { lstat, opendir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { LendingGrant } from '../../../shared/contract'
import { lendingSandboxLimits } from '../../core/lending-grant'
import { runLendingSetup } from '../../core/worktree-setup'
import { containerRelay, egressProxy, PROXY_PORT, relay } from './egress-proxy'
import { lendingCommitId, lendingGit } from './bundle'
import { createLendingPatch, type LendingPatch } from './patch'

export const SANDBOX_UNSUPPORTED = 'Lending execution is not supported on this system yet. It requires Linux with Docker.'
const image = 'docker.io/library/node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f'
const label = 'com.perkos.lending-sandbox'
const dockerArgs = ['--host', 'unix:///var/run/docker.sock', '--config', '/nonexistent']
const dockerEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent' }
const exec = promisify(execFile)

async function docker(args: string[], timeout = 20_000, signal?: AbortSignal, input?: string | Uint8Array): Promise<string> {
  const command = exec('docker', [...dockerArgs, ...args], { env: dockerEnv, cwd: '/', timeout, signal, maxBuffer: 1024 * 1024 })
  if (input !== undefined && command.child.stdin !== null) {
    // Some commands exit without reading stdin. The subprocess reports whether it succeeded.
    command.child.stdin.on('error', () => undefined)
    command.child.stdin.end(input)
  }
  const { stdout } = await command
  return stdout
}

const within = (base: string, path: string) => {
  const rest = relative(base, path)
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep)
}

/** Only a dedicated, quiescent checkout assembled by the lender may be handed to Docker. */
async function checkCheckout(path: string, signal: AbortSignal): Promise<void> {
  for await (const entry of await opendir(path)) {
    signal.throwIfAborted()
    const child = join(path, entry.name)
    const info = await lstat(child)
    if (info.isDirectory()) await checkCheckout(child, signal)
    else if (!(info.isFile() && info.nlink === 1) && !info.isSymbolicLink()) {
      throw new Error('The sandbox checkout contains a special or hard-linked file.')
    }
  }
}

export type GuestCommands = {
  readonly signal: AbortSignal
  /** Feed file contents through the guest process's stdin rather than its command arguments. */
  run(argv: string[], input?: string | Uint8Array): Promise<string>
}

type Active = { stop: AbortController; finished: Promise<unknown> }
type Capture = { base: string; collect(patch: LendingPatch): void }
class LendingDeadline extends Error {}

// Assemble a pack using the staged base and only the guest's worktree. Guest Git config,
// refs, index, hooks and commit metadata never enter the host repository.
const snapshotScript = `
  for proc in /proc/[0-9]*; do
    pid=\${proc##*/}
    case "$pid" in 1|"$$") continue ;; esac
    kill -KILL "$pid" 2>/dev/null || :
  done
  cd /work/repo
  test "$(pwd -P)" = /work/repo
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_COUNT=0
  export GIT_ALTERNATE_OBJECT_DIRECTORIES=/checkout/.git/objects
  export GIT_AUTHOR_NAME=Lending GIT_COMMITTER_NAME=Lending
  export GIT_AUTHOR_EMAIL=lending@perkos.invalid GIT_COMMITTER_EMAIL=lending@perkos.invalid
  GIT_DIR=$(mktemp -d /work/lending-result.XXXXXXXX)
  export GIT_DIR
  git init -q --bare --template= --object-format="$2"
  export GIT_WORK_TREE=.
  git read-tree "$1"
  git add -A
  tip=$(git commit-tree "$(git write-tree)" -p "$1" -m 'Lending result')
  git update-ref refs/heads/lending-result "$tip"
  git bundle create - refs/heads/lending-result "^$1"
`

async function capturePatch(name: string, source: string, base: string, grant: LendingGrant, unfinished: boolean): Promise<LendingPatch> {
  lendingCommitId(base)
  const { stdout } = await exec('docker', [...dockerArgs, 'exec', name, '/bin/sh', '-ec', snapshotScript,
    'lending-result', base, base.length === 64 ? 'sha256' : 'sha1'], {
    cwd: '/', env: dockerEnv, encoding: 'buffer', timeout: 30_000,
    maxBuffer: lendingSandboxLimits(grant.sandbox).diskMiB * 1024 ** 2,
  })
  const file = join(dirname(source), 'result.bundle')
  await writeFile(file, stdout, { mode: 0o600 })
  const heads = (await lendingGit(source, ['bundle', 'unbundle', file])).toString().trim()
  const [tip, ref, extra] = heads.split(/\s+/)
  if (!tip || ref !== 'refs/heads/lending-result' || extra !== undefined) throw new Error('Invalid lending result bundle.')
  lendingCommitId(tip)
  if ((await lendingGit(source, ['rev-list', '--parents', '-1', tip])).toString().trim() !== `${tip} ${base}`) {
    throw new Error('The result must build on the lending base.')
  }
  await lendingGit(source, ['fsck', '--strict', '--no-reflogs', tip])
  await lendingGit(source, ['update-ref', 'HEAD', tip, base])
  return createLendingPatch(source, base, grant.limits.maxPatchBytes, { unfinished })
}

export class LendingSandbox {
  private readonly selector: string
  private readonly active = new Map<string, Active>()
  private ready?: Promise<void>
  private disposed = false

  constructor(private readonly dataDir: string, private readonly refused: (grantId: string, target: string) => void) {
    this.selector = label + '=' + createHash('sha256').update(resolve(dataDir)).digest('hex')
  }

  start(): Promise<void> {
    if (process.platform !== 'linux') return Promise.resolve()
    return this.ready ??= this.reap().catch(error => {
      this.ready = undefined
      throw error
    })
  }

  private async reap(): Promise<void> {
    const ids = (await docker(['ps', '-aq', '--filter', 'label=' + this.selector])).trim().split(/\s+/).filter(Boolean)
    if (ids.length > 0) await docker(['rm', '-f', ...ids])
  }

  cancel(grantId: string): void {
    this.active.get(grantId)?.stop.abort(new Error('The lending task was cancelled.'))
  }

  running(grantId: string): boolean { return this.active.has(grantId) }

  async dispose(): Promise<void> {
    this.disposed = true
    const running = [...this.active.values()]
    for (const grantId of this.active.keys()) this.cancel(grantId)
    await Promise.allSettled([...running.map(run => run.finished), this.ready])
  }

  async run<T>(grant: LendingGrant, checkout: string, deadline: number, work: (guest: GuestCommands) => Promise<T>,
    capture?: Capture): Promise<T> {
    if (process.platform !== 'linux') throw new Error(SANDBOX_UNSUPPORTED)
    const caps = lendingSandboxLimits(grant.sandbox)
    if (this.disposed || this.active.has(grant.id)) throw new Error('The lending sandbox is unavailable or already in use.')
    const until = Math.min(deadline, grant.limits.until, Date.now() + grant.limits.maxTaskMinutes * 60_000)
    if (!Number.isFinite(until) || until <= Date.now()) throw new Error('The lending task has no time left.')
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(new LendingDeadline('The lending task reached its wall-clock limit.')),
      Math.min(until - Date.now(), 2 ** 31 - 1))
    const finished = this.execute(grant, checkout, until, stop.signal, caps, work, capture)
    this.active.set(grant.id, { stop, finished })
    try { return await finished } finally {
      clearTimeout(timer)
      this.active.delete(grant.id)
    }
  }

  private async execute<T>(grant: LendingGrant, checkout: string, until: number, signal: AbortSignal,
    caps: ReturnType<typeof lendingSandboxLimits>, work: (guest: GuestCommands) => Promise<T>, capture?: Capture): Promise<T> {
    await this.start()
    const source = await realpath(checkout)
    const data = await realpath(this.dataDir)
    const home = await realpath(homedir())
    if (within(source, home) || within(source, data) || within(data, source) || /[",\r\n]/.test(source)) {
      throw new Error('Choose a dedicated task checkout outside the application data folder.')
    }
    await checkCheckout(source, signal)
    const info = JSON.parse(await docker(['info', '--format', '{{json .}}'], 20_000, signal)) as Record<string, unknown>
    if (info.OSType !== 'linux' || !['MemoryLimit', 'SwapLimit', 'CpuCfsPeriod', 'CpuCfsQuota', 'PidsLimit']
      .every(key => info[key] === true)) throw new Error('Docker cannot enforce every lending resource limit.')
    try {
      await docker(['image', 'inspect', image, '--format', '{{.Id}}'], 20_000, signal)
    } catch {
      // A cold Docker host needs the trusted image before it can create a sandbox.
      signal.throwIfAborted()
      await docker(['image', 'pull', image], 300_000, signal)
    }
    signal.throwIfAborted()

    const name = 'perkos-lending-' + randomUUID()
    const proxyUrl = 'http://127.0.0.1:' + PROXY_PORT
    const env = {
      HOME: '/work/home', TMPDIR: '/work/tmp', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
      ALL_PROXY: proxyUrl, all_proxy: proxyUrl, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '1',
    }
    const proxy = await egressProxy(grant.network.egress, target => this.refused(grant.id, target))
    let closing: Promise<void> | undefined
    const closeProxy = () => closing ??= proxy.close()
    let tunnel: ReturnType<typeof relay> | undefined
    let creationStarted = false
    let abortListener: ReturnType<typeof addAbortListener> | undefined
    const abort = new Promise<never>((_, reject) => { abortListener = addAbortListener(signal, () => reject(signal.reason)) })
    // Silent: The same rejection is consumed by the races below, including if setup is still starting.
    void abort.catch(() => undefined)
    try {
      signal.throwIfAborted()
      creationStarted = true
      await docker(['create', '--name', name, '--label', this.selector, '--pull=never',
        '--network=none', '--ipc=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--log-driver=none', '--pids-limit=128', '--user=1000:1000',
        '--cpus=' + caps.cpus, '--memory=' + caps.memoryMiB + 'm', '--memory-swap=' + caps.memoryMiB + 'm',
        '--mount', 'type=bind,src=' + source + ',dst=/checkout,readonly,bind-recursive=disabled',
        '--tmpfs', '/work:rw,exec,nosuid,nodev,size=' + caps.diskMiB + 'm,uid=1000,gid=1000,mode=0700',
        ...Object.entries(env).flatMap(([key, value]) => ['--env', key + '=' + value]),
        '--entrypoint', '/bin/sleep', image, String(Math.max(0, until - Date.now()) / 1000 + (capture ? 45 : 0))])
      signal.throwIfAborted()
      await docker(['start', name])
      signal.throwIfAborted()
      await docker(['exec', name, '/bin/sh', '-ec', 'mkdir /work/home /work/tmp /work/repo && cp -R /checkout/. /work/repo'], 300_000, signal)
      const child = spawn('docker', [...dockerArgs, 'exec', '-i', name, '/usr/local/bin/node', '-e', containerRelay],
        { env: dockerEnv, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] })
      const connected = new Promise<void>(resolve => { tunnel = relay(child.stdout, child.stdin, proxy.open, resolve) })
      const disconnected = new Promise<never>((_, reject) => {
        child.once('close', () => reject(new Error('The lending sandbox proxy stopped.')))
        child.once('error', reject)
      })
      const run: GuestCommands['run'] = (argv, input) => {
        signal.throwIfAborted()
        if (input !== undefined && Buffer.byteLength(input) > caps.diskMiB * 1024 ** 2) {
          throw new Error('The command input exceeds the lending sandbox disk limit.')
        }
        return docker(['exec', ...(input === undefined ? [] : ['-i']), '--workdir', '/work/repo', name, ...argv],
          Math.max(1, Math.ceil(until - Date.now())), signal, input)
      }
      await Promise.race([connected, disconnected, abort])
      let result: T
      try {
        await Promise.race([runLendingSetup(run), disconnected, abort])
        result = await Promise.race([work({ signal, run }), disconnected, abort])
      } catch (error) {
        if (capture && signal.reason instanceof LendingDeadline) {
          await closeProxy()
          const patch = await capturePatch(name, source, capture.base, grant, true)
          capture.collect(patch)
        }
        throw error
      }
      if (capture) {
        await closeProxy()
        capture.collect(await capturePatch(name, source, capture.base, grant, false))
      }
      return result
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      abortListener?.[Symbol.dispose]()
      tunnel?.stop()
      try {
        if (creationStarted) {
          try { await docker(['rm', '-f', name]) }
          catch (error) {
            const remaining = await docker(['ps', '-a', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'])
            if (remaining.trim() !== '') throw error
          }
        }
      } finally {
        await closeProxy()
      }
    }
  }
}
