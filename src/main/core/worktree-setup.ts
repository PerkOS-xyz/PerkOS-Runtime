import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, resolve } from 'node:path'
import { runShell } from './shell'
import type { CheckFinished } from './proof'
import { gitExclude } from './git'

const execFileAsync = promisify(execFile)

/**
 * The install commands a project in Ask first may run on its own: the same ones its
 * agents may run without asking, and nothing chained to them.
 */
const SAFE_SETUP = /^(npm (ci|install)|pnpm install|yarn( install)?|bun install)( --?[a-z][\w-]*(=[\w.@-]+)?)*$/

/**
 * @param command - a setup command from perkos.json.
 * @returns whether it is a plain dependency install, safe to run without the person's OK.
 */
export function isSafeSetup(command: string): boolean {
  return SAFE_SETUP.test(command.trim())
}

/**
 * @param folder - a repository's folder.
 * @returns the setup command its `perkos.json` asks for, if any. Nothing is run.
 */
export async function readSetup(folder: string): Promise<string | undefined> {
  let source: string
  try {
    source = await readFile(join(folder, 'perkos.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const config: unknown = JSON.parse(source)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  return typeof command === 'string' && command.trim() !== '' ? command.trim() : undefined
}

async function reuseDependencies(projectRoot: string, worktreePath: string, command: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const destination = join(worktreePath, 'node_modules')
  if (await lstat(destination).then(() => true, () => false)) return false
  for (const lockfile of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    if (!existsSync(join(projectRoot, lockfile))) continue
    try {
      const [projectLock, worktreeLock, modules] = await Promise.all([
        readFile(join(projectRoot, lockfile)),
        readFile(join(worktreePath, lockfile)),
        lstat(join(projectRoot, 'node_modules')),
      ])
      if (!projectLock.equals(worktreeLock) || !modules.isDirectory()) return false
      // A production-only npm install can have the same lockfile as a dev install.
      if (lockfile === 'package-lock.json' && /(?:^|\s)--include=dev(?:\s|$)/.test(command)) {
        const manifest = JSON.parse(await readFile(join(worktreePath, 'package.json'), 'utf8'))
        const missingDevDependency = Object.keys(manifest.devDependencies ?? {}).some(name =>
          !existsSync(join(projectRoot, 'node_modules', name, 'package.json')))
        if (missingDevDependency) return false
      }
      await gitExclude(worktreePath, '/node_modules')
      try {
        // -c requires copy-on-write cloning; never fall back to a full copy.
        await execFileAsync('/bin/cp', ['-cR', resolve(projectRoot, 'node_modules'), destination])
      } catch {
        await rm(destination, { recursive: true, force: true })
        return false
      }
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EEXIST') return false
      throw error
    }
  }
  return false
}

export async function readSetupCommand(worktreePath: string, projectRoot: string, source?: () => Promise<string | undefined>): Promise<string | undefined> {
  const read = async (path: string): Promise<string | undefined> => {
    try { return await readFile(join(path, 'perkos.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const configText = (await (source ? source() : read(worktreePath))) ?? await read(projectRoot)
  if (configText === undefined) return undefined
  const config: unknown = JSON.parse(configText)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  return typeof command === 'string' && command.trim() !== '' ? command : undefined
}

/**
 * Run the repository's optional setup once for this worktree. Failed setups can be retried.
 * The command comes from the repository, so `allow` decides whether it may run here.
 * @returns `done` when it ran (now or before), `none` when there is nothing to run, `skipped` when `allow` refused it.
 */
export async function runWorktreeSetup({ projectRoot, worktreePath, signal, allow, onFinished }: {
  projectRoot: string
  worktreePath: string
  signal?: AbortSignal
  allow?: (command: string) => boolean
  onFinished?: CheckFinished
}): Promise<'done' | 'none' | 'skipped'> {
  const markers = join(worktreePath, '.perkos')
  if (existsSync(join(markers, 'setup-done'))) return 'done'

  const command = await readSetupCommand(worktreePath, projectRoot)
  if (command === undefined) return 'none'

  const started = performance.now()
  const finish = (status: 'passed' | 'failed' | 'skipped', output = '', note?: string) => onFinished?.({ label: 'Setup', command, status, at: Date.now(), ...(note ? { note } : {}) }, Math.round(performance.now() - started), output)
  await mkdir(markers, { recursive: true })
  await rm(join(markers, 'setup-failed'), { force: true })
  await writeFile(join(markers, 'setup-running'), command + '\n')
  let output = ''
  try {
    signal?.throwIfAborted()
    if (isSafeSetup(command) && await reuseDependencies(projectRoot, worktreePath, command)) {
      const note = "Reused the project's installed dependencies (same lockfile)."
      await writeFile(join(markers, 'setup-done'), note + '\n')
      finish('passed', note, note)
      return 'done'
    }
    if (allow !== undefined && !allow(command)) {
      await writeFile(join(markers, 'setup-skipped'), `${command}\nNot run: only plain dependency installs run without the person's OK. Give the project Full access to run it.\n`)
      finish('skipped')
      return 'skipped'
    }
    const result = await runShell({ command, cwd: worktreePath, env: { PERKOS_PROJECT_ROOT: projectRoot, PERKOS_WORKTREE_PATH: worktreePath }, ...(signal === undefined ? {} : { signal }) })
    output = result.output
    if (result.code !== 0) throw new Error(`Worktree setup failed (${result.signal ?? `exit ${result.code}`}).`)
    await writeFile(join(markers, 'setup-done'), output)
    finish('passed')
    return 'done'
  } catch (error) {
    output += `\n${error instanceof Error ? error.message : String(error)}\n`
    await writeFile(join(markers, 'setup-failed'), output)
    finish('failed', output)
    throw error
  } finally {
    await rm(join(markers, 'setup-running'), { force: true })
  }
}
