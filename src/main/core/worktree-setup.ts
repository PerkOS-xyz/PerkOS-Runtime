import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runShell } from './shell'
import type { CheckFinished } from './proof'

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

  const started = performance.now()
  const finish = (status: 'passed' | 'failed' | 'skipped', output = '') => onFinished?.({ label: 'Setup', command, status, at: Date.now() }, Math.round(performance.now() - started), output)
  await mkdir(markers, { recursive: true })
  if (allow !== undefined && !allow(command)) {
    await writeFile(join(markers, 'setup-skipped'), `${command}\nNot run: only plain dependency installs run without the person's OK. Give the project Full access to run it.\n`)
    finish('skipped')
    return 'skipped'
  }
  await rm(join(markers, 'setup-failed'), { force: true })
  await writeFile(join(markers, 'setup-running'), command + '\n')
  let output = ''
  try {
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
