import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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
 * Run the repository's optional setup once for this worktree. Failed setups can be retried.
 * The command comes from the repository, so `allow` decides whether it may run here.
 * @returns `done` when it ran (now or before), `none` when there is nothing to run, `skipped` when `allow` refused it.
 */
export async function runWorktreeSetup({ projectRoot, worktreePath, signal, allow }: {
  projectRoot: string
  worktreePath: string
  signal?: AbortSignal
  allow?: (command: string) => boolean
}): Promise<'done' | 'none' | 'skipped'> {
  const markers = join(worktreePath, '.perkos')
  if (existsSync(join(markers, 'setup-done'))) return 'done'

  let source: string
  try {
    source = await readFile(join(worktreePath, 'perkos.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      source = await readFile(join(projectRoot, 'perkos.json'), 'utf8')
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'ENOENT') return 'none'
      throw fallbackError
    }
  }
  const config: unknown = JSON.parse(source)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  if (typeof command !== 'string' || command.trim() === '') return 'none'

  await mkdir(markers, { recursive: true })
  if (allow !== undefined && !allow(command)) {
    await writeFile(join(markers, 'setup-skipped'), `${command}\nNot run: only plain dependency installs run without the person's OK. Give the project Full access to run it.\n`)
    return 'skipped'
  }
  await rm(join(markers, 'setup-failed'), { force: true })
  await writeFile(join(markers, 'setup-running'), command + '\n')
  let output = ''
  const append = (chunk: string): void => {
    // Bound memory even when a command prints a very long line.
    output = (output + chunk).slice(-16_384).split('\n').slice(-50).join('\n')
  }
  try {
    signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, {
        shell: true,
        cwd: worktreePath,
        detached: process.platform !== 'win32',
        env: { ...process.env, PERKOS_PROJECT_ROOT: projectRoot, PERKOS_WORKTREE_PATH: worktreePath },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout.setEncoding('utf8').on('data', append)
      child.stderr.setEncoding('utf8').on('data', append)
      const abort = (): void => {
        if (child.pid === undefined) return
        try {
          if (process.platform === 'win32') child.kill('SIGKILL')
          else process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error)
        }
      }
      signal?.addEventListener('abort', abort, { once: true })
      child.once('error', reject)
      child.once('close', (code, exitSignal) => {
        signal?.removeEventListener('abort', abort)
        if (signal?.aborted) reject(signal.reason)
        else if (code === 0) resolve()
        else reject(new Error(`Worktree setup failed (${exitSignal ?? `exit ${code}`}).`))
      })
      if (signal?.aborted) abort()
    })
    await writeFile(join(markers, 'setup-done'), output)
    return 'done'
  } catch (error) {
    append(`\n${error instanceof Error ? error.message : String(error)}\n`)
    await writeFile(join(markers, 'setup-failed'), output)
    throw error
  } finally {
    await rm(join(markers, 'setup-running'), { force: true })
  }
}
