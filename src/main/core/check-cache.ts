import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { agentEnvironment } from './agent-env'
import { reviewedTree } from './reviewed-tree'

const MAX_AGE = 24 * 60 * 60_000
const MAX_ENTRIES = 2_048
const LOCKFILES = ['npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'Gemfile.lock']
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const exec = promisify(execFile)

export interface CheckIdentity {
  tree: string
  versions: string
}

export type CheckProofProducer = 'build' | 'manual' | 'merge' | 'group'

export function isMergeCheckProducer(producer: CheckProofProducer | undefined): boolean {
  return producer === 'merge' || producer === 'group'
}

export interface CheckExecution {
  executedCommand: string
  exitCode: number
  testTotals: string | null
}

export function isCheckExecution(value: unknown): value is CheckExecution {
  return typeof value === 'object' && value !== null && 'executedCommand' in value &&
    typeof value.executedCommand === 'string' && value.executedCommand.trim().length > 0 &&
    'exitCode' in value && Number.isInteger(value.exitCode) && 'testTotals' in value &&
    (value.testTotals === null || (typeof value.testTotals === 'string' && value.testTotals.trim().length > 0 && value.testTotals.length <= 500))
}

interface PassingRun {
  at: number
  durationMs: number
  producer?: CheckProofProducer
  configuration?: string
  execution?: CheckExecution
}

function validRun(raw: unknown, now: number): raw is PassingRun {
  if (typeof raw !== 'object' || raw === null || !('at' in raw) || !('durationMs' in raw)) return false
  return (!('producer' in raw) || raw.producer === 'build' || raw.producer === 'manual' || raw.producer === 'merge' || raw.producer === 'group')
    && typeof raw.at === 'number' && raw.at <= now && now - raw.at < MAX_AGE
    && typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    && (!('configuration' in raw) || (typeof raw.configuration === 'string' && /^[a-f0-9]{64}$/.test(raw.configuration)))
    && (!('execution' in raw) || (isCheckExecution(raw.execution) && raw.execution.exitCode === 0))
}

export async function checkIdentity(folder: string, signal?: AbortSignal): Promise<CheckIdentity | undefined> {
  const isolated = agentEnvironment()
  try {
    const [tree, node, locks] = await Promise.allSettled([
      reviewedTree(folder),
      exec('node', ['--version'], { cwd: folder, env: isolated.env, timeout: 5_000, ...(signal === undefined ? {} : { signal }) }),
      Promise.all(LOCKFILES.map(async name => {
        try { return hash(await readFile(join(folder, name))) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        }
      })),
    ])
    if (tree.status !== 'fulfilled' || node.status !== 'fulfilled' || locks.status !== 'fulfilled') return undefined
    return { tree: tree.value, versions: hash(JSON.stringify([node.value.stdout.trim(), locks.value])) }
  } finally { isolated.dispose() }
}

/** The cache lives in app data and never participates in task or journal sync. */
export class CheckCache {
  private pending = Promise.resolve()
  private entries: Map<string, PassingRun> | undefined

  constructor(private readonly dataDir: string, private readonly computer: string) {}

  private key(identity: CheckIdentity, command: string): string {
    return hash(JSON.stringify([this.computer, identity.tree, identity.versions, command]))
  }

  private get file(): string { return join(this.dataDir, 'passing-checks.json') }

  private async load(): Promise<Map<string, PassingRun>> {
    if (this.entries !== undefined) return this.entries
    let entries: Record<string, unknown> = {}
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'))
      if (saved?.computer === this.computer && saved.entries && typeof saved.entries === 'object') entries = saved.entries
    } catch { /* The cache is optional, including when missing or unreadable. */ }
    const now = Date.now()
    return this.entries ??= new Map(Object.entries(entries).filter((entry): entry is [string, PassingRun] =>
      /^[a-f0-9]{64}$/.test(entry[0]) && validRun(entry[1], now)))
  }

  async find(identity: CheckIdentity, command: string, forMerge = false): Promise<PassingRun | undefined> {
    await this.pending
    const run = (await this.load()).get(this.key(identity, command))
    return validRun(run, Date.now()) && (!forMerge || isMergeCheckProducer(run.producer)) ? run : undefined
  }

  /** A fresh failure invalidates any older pass for the same inputs. */
  async record(identity: CheckIdentity, command: string, run?: PassingRun): Promise<void> {
    const save = this.pending.then(async () => {
      const entries = await this.load()
      const key = this.key(identity, command)
      const existed = entries.delete(key)
      if (run !== undefined) entries.set(key, run)
      else if (!existed) return
      const now = Date.now()
      for (const [id, value] of entries) if (!validRun(value, now) || entries.size > MAX_ENTRIES) entries.delete(id)
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        await mkdir(this.dataDir, { recursive: true })
        await writeFile(temporary, JSON.stringify({ computer: this.computer, entries: Object.fromEntries(entries) }), { mode: 0o600 })
        await rename(temporary, this.file)
      } finally { await rm(temporary, { force: true }) }
    })
    // Silent: a cache IO failure must not change the outcome of a check.
    this.pending = save.catch(() => undefined)
    await this.pending
  }
}
