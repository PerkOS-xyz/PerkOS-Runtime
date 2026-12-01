import { copyFile, lstat, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Command } from '../../../shared/plugin-api'
import { makeTempOrSystem, workTempRoot } from '../../core/run-temp'
import { runArgv } from '../../core/shell'
import { findCli } from '../../core/cli'
import { allowList, matchesAllow } from '../runtime-subscriptions/vendors'

export interface SeatTools {
  signal: AbortSignal
  commands: Record<string, (signal?: AbortSignal) => Promise<string>>
  servers: Record<string, { argv: [string, ...string[]]; folder: string; ready(): Promise<unknown> }>
  skills: string[]
  dispose(): Promise<void>
}

export async function seatSkillGuidance(tools: SeatTools | undefined): Promise<string> {
  if (!tools?.skills.length) return ''
  const guidance = await Promise.all(tools.skills.map(path => readFile(path, 'utf8')))
  tools.signal.throwIfAborted()
  return `Use the following desk plugin guidance within your existing permissions.\n\n${guidance.join('\n\n')}`
}

export function commandAllowed(runtime: string, folder: string, access: 'ask' | 'full', allow: readonly string[], command: Command): boolean {
  if (runtime !== 'claude-code' || access === 'full') return true
  const argv = [command.executable, ...command.args]
  return argv.every(arg => /^[\w./:=@%+-]+$/.test(arg)) &&
    matchesAllow('Bash', { command: argv.join(' ') }, folder, allowList(allow))
}

export class SeatToolScope implements SeatTools {
  private readonly controller = new AbortController()
  readonly signal: AbortSignal
  readonly commands: SeatTools['commands'] = Object.create(null)
  readonly servers: SeatTools['servers'] = Object.create(null)
  readonly skills: string[] = []
  readonly cleanups: (() => Promise<void>)[] = []
  private directory?: string
  private skillBytes = 0
  private disposing?: Promise<void>

  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.controller.signal])
  }

  cancel(): void { this.controller.abort(new Error('Seat plugin setup changed or was revoked.')) }

  async stageSkill(root: string, file: string): Promise<void> {
    this.signal.throwIfAborted()
    const source = join(root, file)
    const info = await lstat(source)
    if (!info.isFile() || this.skillBytes + info.size > 24 * 1024) throw new Error(`Invalid plugin skill file ${file}.`)
    this.signal.throwIfAborted()
    this.directory ??= await makeTempOrSystem('perkos-seat-')
    const destination = join(this.directory, `skill-${this.skills.length + 1}.md`)
    await copyFile(source, destination)
    this.skillBytes += info.size
    this.skills.push(destination)
  }

  async clearSkills(): Promise<void> {
    if (this.directory) await rm(this.directory, { recursive: true, force: true })
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing
    this.cancel()
    this.disposing = (async () => {
      await Promise.allSettled(this.cleanups.map(cleanup => cleanup()))
      await this.clearSkills()
    })()
    return this.disposing
  }
}

export async function pluginArgv(ctx: Context, folder: string, access: 'ask' | 'full' | 'read-only',
  command: Command, settings: Readonly<Record<string, string>>, signal: AbortSignal): Promise<[string, ...string[]]> {
  const name = command.executable
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/.test(name)) throw new Error('Plugin commands must name an installed executable.')
  const executable = findCli(name)
  if (!executable || !isAbsolute(executable)) throw new Error(`Plugin executable ${name} is unavailable.`)
  // Apply plugin settings inside the runner, so loader variables never reach the sandbox itself.
  const assignments = Object.entries(settings).map(([key, value]) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) throw new Error('Invalid plugin environment variable.')
    return `${key}=${value}`
  })
  if (assignments.length && process.platform === 'win32') throw new Error('This computer cannot apply plugin environment settings inside its sandbox.')
  const argv = assignments.length ? ['/usr/bin/env', ...assignments, executable, ...command.args] : [executable, ...command.args]
  if (access === 'full') return argv as [string, ...string[]]
  const sandbox = await ctx.get('engine')?.sandbox()
  if (!sandbox) throw new Error('The seat’s command sandbox is unavailable.')
  // The command's TMPDIR is the work folder's temporary folder (see `agentEnvironment`): the sandbox grants it as it
  // grants the system's. On Windows the sandbox gives the command a temporary folder of its own.
  const temp = access === 'ask' && process.platform !== 'win32' ? workTempRoot() : undefined
  const wrapped = await sandbox.confine(argv, { workspaceRoot: folder, mode: access === 'ask' ? 'workspace-write' : 'read-only',
    ...(temp === undefined ? {} : { additionalWritableRoots: [temp] }) }, signal)
  if (wrapped.enforcement !== 'full' || !wrapped.argv.length) throw new Error('The seat’s command sandbox cannot enforce its folder permissions.')
  return wrapped.argv as [string, ...string[]]
}

export async function executeSeatCommand(ctx: Context, folder: string, access: 'ask' | 'full' | 'read-only',
  command: Command, settings: Readonly<Record<string, string>>, signal: AbortSignal): Promise<string> {
  const argv = await pluginArgv(ctx, folder, access, command, settings, signal)
  const result = await runArgv(argv, { cwd: folder, signal, timeoutMs: 120_000 })
  if (result.code !== 0) throw new Error(result.output || 'The plugin command stopped.')
  return result.output
}
