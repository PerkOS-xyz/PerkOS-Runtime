import { execFile } from 'node:child_process'
import { mkdtemp, rm, symlink, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ComputerVersion } from '../../shared/contract'

const execute = promisify(execFile)
export const runUpdateCommand = async (cwd: string, command: string, args: string[]): Promise<string> => {
  try {
    const result = await execute(command, args, { cwd, timeout: 15 * 60_000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } })
    return result.stdout.trim()
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string }
    throw new Error([failure.message, failure.stdout, failure.stderr].filter(Boolean).join('\n').split('\n').slice(-20).join('\n'))
  }
}

/** One reservation covers fetch, build, activation and relaunch. */
export class AutoUpdate {
  readonly status: ComputerVersion
  private readonly started = Date.now()
  private running = false
  constructor(private readonly options: {
    root: string
    version: string
    enabled: boolean
    busy: () => boolean
    changed: () => void
    relaunch: () => void | Promise<void>
    log?: (event: string, data?: unknown) => void
    run?: typeof runUpdateCommand
  }) {
    this.status = { version: options.version, updatesSupported: true, keepLatest: options.enabled }
  }
  get updating(): boolean {
    return this.running || (this.status.keepLatest === true && this.status.updatingTo !== undefined)
  }
  private checking?: Promise<void>
  private lastFetch = -Infinity
  private fetchedTarget = ''
  private failed?: { target: string; at: number }

  /** Dispatch checks bypass startup delay and let a failed update yield to work. */
  async beforeWork(): Promise<boolean> {
    if (!this.status.keepLatest) return false
    if (this.checking) await this.checking
    else await this.check(true)
    return this.updating
  }

  async check(dispatch = false, forceFetch = false): Promise<void> {
    if (this.checking) return this.checking
    this.checking = this.performCheck(dispatch, forceFetch).finally(() => { this.checking = undefined })
    return this.checking
  }

  private async performCheck(dispatch: boolean, forceFetch: boolean): Promise<void> {
    if (this.running || !this.status.keepLatest || (!dispatch && (Date.now() - this.started < 120_000 || this.options.busy()))) return
    const fetchDue = forceFetch || Date.now() - this.lastFetch >= 60_000
    if (!fetchDue && !this.status.updatingTo) return
    this.options.log?.('update.check')
    this.running = true
    const run = this.options.run ?? runUpdateCommand
    const git = (...args: string[]): Promise<string> => run(this.options.root, 'git', args)
    let stage = 'fetch'
    let target = ''
    let ready = false
    let temporary: string | undefined
    try {
      if (await git('branch', '--show-current') !== 'main' || await git('status', '--porcelain') !== '') return
      if (fetchDue) {
        this.lastFetch = Date.now()
        await git('fetch', 'origin')
        const remote = await git('ls-remote', '--symref', 'origin', 'HEAD')
        const branch = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(remote)?.[1]
        if (!branch) throw new Error('Could not read origin default branch')
        this.fetchedTarget = await git('rev-parse', `refs/remotes/origin/${branch}`)
      }
      target = this.fetchedTarget
      if (this.failed && this.failed.target === target && Date.now() - this.failed.at < 30 * 60_000) return
      const before = await git('rev-parse', 'HEAD')
      if (target === before) return
      this.options.log?.('update.start', { target })
      stage = 'fast-forward pull'
      await git('merge-base', '--is-ancestor', before, target)
      this.status.updatingTo = target.slice(0, 7)
      delete this.status.updateError
      this.options.changed()
      if (this.options.busy()) return
      stage = 'prepare build'
      temporary = await mkdtemp(join(tmpdir(), 'perkos-update-'))
      const checkout = join(temporary, 'checkout')
      await git('worktree', 'add', '--detach', checkout, before)
      stage = 'fast-forward pull'
      await run(checkout, 'git', ['pull', '--ff-only', this.options.root, target])
      const changedLock = await git('diff', before, target, '--', 'package-lock.json') !== ''
      stage = 'npm install'
      if (changedLock) await run(checkout, 'npm', ['install'])
      else await symlink(join(this.options.root, 'node_modules'), join(checkout, 'node_modules'), 'dir')
      stage = 'npm run build'
      await run(checkout, 'npm', ['run', 'build'])
      stage = 'activate checkout'
      if (this.options.busy() || await git('branch', '--show-current') !== 'main' || await git('status', '--porcelain') !== '' || await git('rev-parse', 'HEAD') !== before) return
      await git('merge', '--ff-only', target)
      stage = 'activate build'
      const swapped: string[] = []
      try {
        for (const folder of changedLock ? ['node_modules', 'out'] : ['out']) {
          await rename(join(this.options.root, folder), join(temporary, folder))
          swapped.push(folder)
          await rename(join(checkout, folder), join(this.options.root, folder))
        }
      } catch (error) {
        for (const folder of swapped.reverse()) {
          await rm(join(this.options.root, folder), { recursive: true, force: true })
          await rename(join(temporary, folder), join(this.options.root, folder))
        }
        await git('reset', '--hard', before)
        throw error
      }
      stage = 'relaunch'
      ready = true
    } catch (error) {
      this.options.log?.('update.step_failed', { step: stage, reason: String(error) })
      this.failed = { target, at: Date.now() }
      this.status.updateError = `Update to ${target.slice(0, 7) || 'latest main'} failed at ${stage}\n${error instanceof Error ? error.message : String(error)}`
    } finally {
      if (temporary) {
        await git('worktree', 'remove', '--force', join(temporary, 'checkout')).catch(() => undefined)
        await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
      }
      if (!ready && (!this.options.busy() || this.status.updateError)) delete this.status.updatingTo
      this.running = ready
      this.options.changed()
    }
    if (ready) {
      try {
        this.options.log?.('update.relaunched', { target })
        await this.options.relaunch()
      } catch (error) {
        this.options.log?.('update.step_failed', { step: 'relaunch', reason: String(error) })
        this.failed = { target, at: Date.now() }
        this.running = false
        delete this.status.updatingTo
        this.status.updateError = `Update to ${target.slice(0, 7)} failed at relaunch\n${String(error)}`
        this.options.changed()
      }
    }
  }
}
