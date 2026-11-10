/**
 * The checks a task's work goes through before the person reviews it: the
 * project's own, run in the task's worktree once its agent is done. Each one
 * becomes a line of the task's proof.
 *
 * They come from `checks` in the repository's `perkos.json`, as commands or
 * `{ "label", "command" }`. Without that list, the `typecheck` and `test`
 * scripts of its `package.json` run, with the package manager its lockfile names.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TaskProof } from '../../shared/contract'
import { runShell } from './shell'

export interface Check {
  label: string
  command: string
}

/** The longest one check may run. */
const CHECK_MS = 10 * 60_000
/** The most checks one task runs. */
const MOST_CHECKS = 8
/** How much of a check's output its proof keeps. */
const NOTE_CHARS = 2_000

/** A command that only runs the project's own build or tests, with nothing chained to it. */
const SAFE_CHECK = /^(npm (run [\w:.-]+|test|t)|npx (tsc|vitest|eslint|jest)|pnpm( run)? [\w:.-]+|yarn( run)? [\w:.-]+|bun (run )?[\w:.-]+|make [\w.-]+|cargo (build|test|check|clippy)|go (build|test|vet)|python3? -m pytest|pytest)( [\w:./=@-]+)*$/

/**
 * @param command - a check from the repository.
 * @returns whether it may run in Ask first: the build and test commands agents may run there without asking.
 */
export function isSafeCheck(command: string): boolean {
  return SAFE_CHECK.test(command.trim())
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${path.split(/[\\/]/).pop() ?? 'A file'} could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function readList(value: unknown): Check[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((item): Check[] => {
    if (typeof item === 'string' && item.trim() !== '') return [{ label: item.trim(), command: item.trim() }]
    if (typeof item !== 'object' || item === null) return []
    const raw = item as Record<string, unknown>
    const command = typeof raw['command'] === 'string' ? raw['command'].trim() : ''
    if (command === '') return []
    const label = typeof raw['label'] === 'string' && raw['label'].trim() !== '' ? raw['label'].trim() : command
    return [{ label: label.slice(0, 60), command }]
  }).slice(0, MOST_CHECKS)
}

/**
 * The checks of a repository: its `perkos.json` list, or its `package.json` scripts.
 * @param folder - the task's worktree.
 * @param projectRoot - the project's folder, read when the worktree has no `perkos.json`.
 * @returns the checks, maybe none.
 */
export async function readChecks(folder: string, projectRoot?: string, source?: (name: string) => Promise<string | undefined>): Promise<Check[]> {
  const read = async (name: string): Promise<unknown> => source ? JSON.parse(await source(name) ?? 'null') : readJsonFile(join(folder, name))
  const config = await read('perkos.json') ?? (projectRoot === undefined ? undefined : await readJsonFile(join(projectRoot, 'perkos.json')))
  const listed = typeof config === 'object' && config !== null ? readList((config as Record<string, unknown>)['checks']) : undefined
  if (listed !== undefined) return listed
  const pkg = await read('package.json')
  const scripts = typeof pkg === 'object' && pkg !== null ? (pkg as Record<string, unknown>)['scripts'] : undefined
  if (typeof scripts !== 'object' || scripts === null) return []
  const hasFile = async (name: string) => source ? (await source(name)) !== undefined : existsSync(join(folder, name))
  const runner = await hasFile('pnpm-lock.yaml') ? 'pnpm' : await hasFile('yarn.lock') ? 'yarn' : await hasFile('bun.lockb') || await hasFile('bun.lock') ? 'bun run' : 'npm run'
  const has = (name: string): boolean => typeof (scripts as Record<string, unknown>)[name] === 'string'
  return [
    ...(has('typecheck') ? [{ label: 'Typecheck', command: `${runner} typecheck` }] : []),
    ...(has('test') ? [{ label: 'Tests', command: runner === 'npm run' ? 'npm test' : `${runner} test` }] : []),
  ]
}

/** The end of a check's output, for its proof: the last lines, without blank ones. */
function noteOf(output: string): string {
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map(line => line.trimEnd()).filter(line => line.trim() !== '')
  const text = lines.slice(-20).join('\n')
  return text.length > NOTE_CHARS ? text.slice(-NOTE_CHARS) : text
}

/**
 * Run a task's checks in its worktree, one after another.
 * @param options.folder - the task's worktree.
 * @param options.projectRoot - the project's folder.
 * @param options.full - the project has Full access: any check runs; otherwise only build and test commands do.
 * @param options.signal - stops the check running and the ones after it.
 * @param options.onCheck - hears each check as it starts.
 * @returns one proof line per check, passed, failed or skipped.
 */
export async function runChecks(options: { folder: string; projectRoot?: string; checks?: Check[]; full: boolean; signal?: AbortSignal; onCheck?: (check: Check) => void }): Promise<TaskProof[]> {
  const { folder, projectRoot, full, signal, onCheck } = options
  const proof: TaskProof[] = []
  for (const check of options.checks ?? await readChecks(folder, projectRoot)) {
    if (!full && !isSafeCheck(check.command)) {
      proof.push({ status: 'skipped', label: check.label, command: check.command, note: 'Not run: in Ask first only build and test commands run on their own. Give the project Full access to run it.', at: Date.now() })
      continue
    }
    onCheck?.(check)
    const result = await runShell({ command: check.command, cwd: folder, timeoutMs: CHECK_MS, env: { CI: '1' }, ...(signal === undefined ? {} : { signal }) })
    const note = result.timedOut ? `Stopped after ${CHECK_MS / 60_000} minutes.\n${noteOf(result.output)}` : noteOf(result.output)
    proof.push({ status: result.code === 0 && !result.timedOut ? 'passed' : 'failed', label: check.label, command: check.command, ...(note === '' ? {} : { note }), at: Date.now() })
  }
  return proof
}
