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
import { cpus, loadavg } from 'node:os'
import type { CheckPhase } from './check-line'
import type { Log, LogFields } from './log'
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ProofCaptureRun, TaskProof } from '../../shared/contract'
import { readProofShot } from '../../shared/proof'
import { DEFAULT_CHECK_MINUTES } from '../../shared/review'
import { runShell } from './shell'
import { git } from './git'
import { checkIdentity, isMergeCheckProducer, type CheckCache, type CheckExecution, type CheckProofProducer } from './check-cache'
import type { AffectedTestPlan, AffectedTestResult } from './affected-tests'
import { MAX_SHOTS, SHOT_MANIFEST, SHOT_MANIFEST_DIR } from './proof-manifest'

export interface Check {
  label: string
  command: string
}

export function checkConfiguration(checks: Check[], full: boolean, checkMinutes = DEFAULT_CHECK_MINUTES, suiteMinutes = checkMinutes): string {
  return createHash('sha256').update(JSON.stringify([checks.map(({ label, command }) => [label, command]), full, checkMinutes, suiteMinutes])).digest('hex')
}

export function suiteOnComputer(proof: TaskProof, computer: string): TaskProof {
  const ranOn = 'Ran on ' + computer
  // The card shows the last line of a passing check's output.
  const note = proof.status === 'passed' && proof.note
    ? proof.note.trimEnd().replace(/[^\n]+$/, line => ranOn + ' · ' + line) || ranOn
    : [ranOn, proof.note].filter(Boolean).join('\n')
  return { ...proof, computer, note }
}

interface FailedFiles { own: string[]; untouched: string[] }
export interface OutsideTestError { error: string; file: string }
export type CheckRetried = (files: string[], passed: boolean) => void
interface CheckMetrics {
  scope?: 'affected'
  setupMode?: 'warm' | 'clone' | 'install' | 'marker' | 'none' | 'denied' | 'unknown'
  setupError?: string
  proofProducer?: CheckProofProducer | 'unknown'
  workerCap?: number
  effectiveWorkers?: number | null
  diagnosticMs?: number
  diagnosticStatus?: 'passed' | 'failed' | 'timed-out'
}

export type CheckFinished = (check: TaskProof, durationMs: number, output?: string, failedFiles?: FailedFiles, startLoad?: number[], outsideTest?: OutsideTestError, metrics?: CheckMetrics) => void

/** Keep only recognized failure headings, never arbitrary output or source excerpts. */
export function failingNames(output: string): string[] {
  const names: string[] = []
  for (const line of output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n')) {
    const match = line.match(/^\s*(?:FAIL(?:ED)?\s+|[×✕❯]\s+)(.+?)(?:\s+\(\d+.*|\s+\[\d+\/\d+\])?$/)
      ?? line.match(/^([^\s:]+\.[cm]?[jt]sx?)\(\d+,\d+\): error /)
    const name = match?.[1]?.trim()
    if (name && name.length <= 200 && !names.includes(name)) names.push(name)
    if (names.length === 5) break
  }
  return names
}

export function checkEvidenceDigest(proof: TaskProof): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify([proof.executionReceipt, proof.at, proof.tree, proof.label, proof.command, proof.status, proof.note])).digest('hex')
}

export function checkJournal(log: Log | undefined, fields: LogFields, context: { phase?: CheckPhase; kind?: 'merge'; tree?: string; scope?: 'comparison' } = {}): CheckFinished {
  const phaseStartLoad = log && loadavg()
  return (check, durationMs, output = '', failedFiles, startLoad = phaseStartLoad, _outsideTest, metrics) => log?.write('info', 'check.finished', {
    ...fields,
    data: { phase: context.kind === 'merge' ? 'merge' : 'work', kind: 'build', ...context, ...metrics, ...(check.tree === undefined ? {} : { tree: check.tree }), startLoad, label: check.label.slice(0, 60), command: check.command, status: check.status,
      ...(check.computer === undefined ? {} : { computer: check.computer }),
      ...(check.executionReceipt === undefined ? {} : { executionReceipt: check.executionReceipt, evidenceDigest: checkEvidenceDigest(check) }),
      ...(failedFiles ? { ownFailedFiles: failedFiles.own, untouchedFailedFiles: failedFiles.untouched } : {}),
      ...(check.reusedFrom === undefined ? {} : { reused: true, proofSource: 'local-cache', proofAt: check.reusedFrom, savedMs: check.savedMs, note: check.note }),
      ...(check.timedOut ? { timedOut: true, note: check.note } : {}),
      ...(context.phase === 'setup' && check.status === 'failed' ? { note: check.note } : {}),
      ...(check.captureToolFailure ? { captureToolFailure: check.captureToolFailure } : {}),
      ...(context.kind === 'merge' && context.phase !== 'setup' && check.reusedFrom === undefined && check.status !== 'skipped' ? { proofSource: 'fresh' } : {}),
      durationMs, loadavg: loadavg(), processors: cpus().length,
      ...(check.status === 'failed' ? { failingNames: failingNames(output) } : {}) },
  })
}

const SHOT_BUILD_TIMEOUT_MS = 10 * 60_000

export function captureWaitMs(load: number, processors: number): number {
  return 30_000 + Math.round(90_000 * Math.min(1, Math.max(0, load / Math.max(1, processors) - 1)))
}

interface CaptureRetry {
  label: string
  reason: string
  loadavg: number[]
  processors: number
  waitMs: number
  status: TaskProof['status']
}

function captureToolFailure(output: string): string | undefined {
  const lines = output.split('\n')
  const reported = lines.find(line => line.startsWith('Capture tool: '))
  if (reported) return reported.slice('Capture tool: '.length).trim().slice(0, 300)
  // Older capture scripts print these messages without a prefix.
  if (lines.some(line => /^Capture check: |^Error: Renderer errors:/.test(line))) return undefined
  if (/render frame (?:was )?disposed\b/i.test(output)) return 'Render frame disposed'
  const exited = lines.find(line => line.startsWith('Renderer exited:'))
  if (exited) return exited.slice(0, 300)
  if (/^Screenshot timed out\s*$/m.test(output)) return 'Screenshot timed out'
  if (/^Electron terminated by SIG|\bspawn .+ (?:ENOENT|EACCES|EPERM)\b|^sh: .*: (?:not found|command not found|Permission denied)\s*$|^Error: Electron failed to install correctly|^Error: Cannot find module ['"][^\n]+shot[^\n]*\.cjs['"]/im.test(output)) return 'Capture script could not start or Electron exited'
  return undefined
}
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

/** Recognize simple runners that accept files; never append arguments to an unknown script. */
async function fileCommand(folder: string, command: string): Promise<string | undefined> {
  return (await testRunner(folder, command))?.append
}

/** A simple test runner behind a check: the command to append arguments to, and the runner itself. */
async function testRunner(folder: string, command: string): Promise<{ append: string; runner: string } | undefined> {
  let runner = command
  const script = /^(npm (?:run )?([\w:.-]+)|(?:pnpm|yarn|bun)(?: run)? ([\w:.-]+))$/.exec(command)
  if (script) {
    const pkg = await readJsonFile(join(folder, 'package.json')) as { scripts?: Record<string, string> } | undefined
    runner = pkg?.scripts?.[script[2] === 't' ? 'test' : script[2] ?? script[3]!] ?? ''
  }
  if (!/^(?:(?:npx )?(?:vitest(?: run)?|jest)|python3? -m pytest|pytest)(?: [\w:./=@-]+)*$/.test(runner)) return undefined
  return { append: command + (script && command.startsWith('npm ') ? ' --' : ''), runner }
}

/** Options that already limit how many test files a Vitest or Jest run takes at once. */
const OWN_LIMIT = /max-?workers|max-?threads|max-?forks|file-?parallelism|pool-?options|single-?fork|single-?thread|run-?in-?band/i

/** Vitest, Vite and Jest config files a run reads from its folder. */
const TEST_CONFIGS = ['vitest.config', 'vite.config', 'vitest.workspace', 'jest.config']
  .flatMap(base => ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json'].map(ext => `${base}.${ext}`))

/**
 * Whether the project limits its test workers itself: in the script, in a Vitest, Vite or Jest config
 * file (the default ones and one the script names with --config), or in `jest` of its package.json.
 * The command line wins over config in both runners, so a limit added on top would override it.
 */
async function projectLimitsWorkers(folder: string, runner: string): Promise<boolean> {
  if (OWN_LIMIT.test(runner) || /(?:^| )-[wi](?: |=|$)/.test(runner)) return true
  const named = /(?:^| )(?:--config|-c)[ =]([\w:./@-]+)/.exec(runner)?.[1]
  for (const name of [...(named ? [named] : []), ...TEST_CONFIGS]) {
    // Silent: most of these config names do not exist in a project; a missing one sets no limit.
    const text = await readFile(resolve(folder, name), 'utf8').catch(() => '')
    if (OWN_LIMIT.test(text)) return true
  }
  // Silent: a project without a readable package.json sets no Jest limit there.
  const pkg = await readJsonFile(join(folder, 'package.json')).catch(() => undefined) as { jest?: unknown } | undefined
  return pkg?.jest !== undefined && OWN_LIMIT.test(JSON.stringify(pkg.jest))
}

/**
 * The worker limit for a Vitest or Jest run, so checks running at once share the CPU; empty for any other
 * command, or when the project already sets a limit in its script or its test config.
 */
export async function workerFlag(folder: string, command: string, workers: number | undefined): Promise<string> {
  if (workers === undefined) return ''
  const test = await testRunner(folder, command)
  if (!test || !/^(?:npx )?(?:vitest|jest)\b/.test(test.runner) || await projectLimitsWorkers(folder, test.runner)) return ''
  const max = ` --maxWorkers=${Math.max(1, Math.floor(workers))}`
  if (!/^(?:npx )?vitest\b/.test(test.runner)) return max
  // Silent: if the installed version cannot be read, keep the maximum alone.
  const pkg = await readJsonFile(join(folder, 'node_modules', 'vitest', 'package.json')).catch(() => undefined) as { version?: unknown } | undefined
  const major = typeof pkg?.version === 'string' ? /^(\d+)\.\d+\.\d+(?:[-+].+)?$/.exec(pkg.version)?.[1] : undefined
  // Older Vitest can reject a maximum below its default minimum before running any tests.
  return major !== undefined && Number(major) < 3 ? max + ' --minWorkers=1' : max
}

/** The command a check runs: a known test runner gets the worker limit. */
export async function limitedCommand(folder: string, command: string, workers: number | undefined): Promise<string> {
  const flag = await workerFlag(folder, command, workers)
  return flag === '' ? command : (await testRunner(folder, command))!.append + flag
}

async function supportsAffectedTests(folder: string): Promise<boolean> {
  // Silent: an unreadable package manifest leaves the full check in place.
  const pkg = await readJsonFile(join(folder, 'package.json')).catch(() => undefined) as
    { name?: string; scripts?: Record<string, string> } | undefined
  return pkg?.name === 'perkos-runtime' && pkg.scripts?.test === 'vitest run' &&
    pkg.scripts.pretest === undefined && pkg.scripts.posttest === undefined
}

/** What a test run printed about its failures, heard line by line. */
interface FailedNames {
  /** Failed test files, from failure headings and per-file lines. */
  files: Set<string>
  /** Files named by stack frames: they never count as failed test files. */
  frames: Set<string>
  /** File paths named in each failed test file's diagnostic text. */
  mentions: Map<string, Set<string>>
  heading: string | undefined
  /** A suite failed to load before any of its tests could run. */
  suiteHeading?: boolean
  setupError?: string
  /** The runner's own count of failed test files. */
  count?: number
  unhandled?: true
  error?: string
  outsideTest?: OutsideTestError
}

const TEST_PATH = String.raw`((?:[\w@ .-]+\/)*[\w@ .-]+\.(?:[cm]?[jt]sx?|py))`
/** `FAIL <file> > test`, `FAIL <file> [ ... ]`, Jest's `FAIL <file> (2 s)` and pytest's `FAILED <file>::test`. */
const FAIL_HEADING = new RegExp(String.raw`^\s*FAIL(?:ED)?\s+${TEST_PATH}(?=\s+[>[(]|::|\s*$)`)
const MISSING_MODULE = /^(?:\w*Error(?: \[\w+\])?:\s*)?(?:Cannot find (?:package|module)\b|Failed to (?:resolve (?:import|entry for package)|load url)\b)/i
/** Vitest's per-file line, `❯ <file> (N tests | M failed)`. */
const FILE_SUMMARY = new RegExp(String.raw`^\s*[×✕❯]\s+${TEST_PATH}\s+\(\d+ tests?\s*\|[^)]*\b\d+ failed`)
/** A stack frame, `❯ fn src/lib.ts:2:67` or `❯ tests/a.test.ts:5:10`. */
const FRAME = /^\s*❯\s(?:.*\s)?((?:[\w@.-]+\/)*[\w@.-]+\.(?:[cm]?[jt]sx?|py)):\d+:\d+\s*$/
const MENTION = /(?:^|[\s"'\x60([{])([\w@./-]+):\d+\b/g
const MAX_MENTIONS = 50

/** Note what one line of test output names as failed. */
function hearFailure(found: FailedNames, line: string): void {
  const clean = line.slice(0, 1_000).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const heading = FAIL_HEADING.exec(clean)
  const file = heading ?? FILE_SUMMARY.exec(clean)
  if (file) found.files.add(file[1]!.replace(/^\.\//, ''))
  const frame = FRAME.exec(clean)
  if (frame) found.frames.add(frame[1]!.replace(/^\.\//, ''))
  if (heading) {
    found.heading = heading[1]!.replace(/^\.\//, '')
    found.suiteHeading = !/^\s*(?:>|::)/.test(clean.slice(heading[0].length))
  } else if (found.heading && !frame) {
    // Recognized stack frames keep their existing attribution.
    let mentions = found.mentions.get(found.heading)
    for (const match of clean.matchAll(MENTION)) {
      if (!mentions) {
        mentions = new Set<string>()
        found.mentions.set(found.heading, mentions)
      }
      if (mentions.size >= MAX_MENTIONS) break
      mentions.add(match[1]!.replace(/^\.\//, ''))
    }
  }
  const count = /Test Files\s+(\d+) failed/.exec(clean)
  if (count) found.count = Number(count[1])

  const diagnostic = clean.trim()
  if (found.suiteHeading && MISSING_MODULE.test(diagnostic)) found.setupError ??= diagnostic
  if (/^⎯.*\[\d+\/\d+\]/.test(diagnostic)) found.suiteHeading = false
  if (/^Vitest caught [1-9]\d* unhandled errors? during the test run\./.test(diagnostic)) {
    found.unhandled = true
    found.error = undefined
  }
  if (found.unhandled && !found.outsideTest) {
    const error = /^(?:[\w.]*Error|[\w.]*Exception): (.+)$/.exec(diagnostic)
    if (error) found.error = error[1]
    const file = /^This error originated in "([^"]+)" test file\./.exec(diagnostic)?.[1]
    if (file && found.error) found.outsideTest = { error: found.error, file }
  }
}

/**
 * Sort failed test files using changed paths and paths mentioned in their diagnostics.
 * Changed stack frames also count as the task's own files.
 */
async function failedTestFiles(folder: string, found: FailedNames, base?: string): Promise<FailedFiles | undefined> {
  const files = [...found.files]
  if (!files.length) return undefined
  const changed = await changedFiles(folder, base)
  if (!changed) return undefined
  const own = files.filter(file => changed.has(file) || [...found.mentions.get(file) ?? []].some(path =>
    changed.has(isAbsolute(path) ? relative(folder, path) : path)))
  const untouched = files.filter(file => !own.includes(file))
  for (const frame of found.frames) if (changed.has(frame) && !own.includes(frame)) own.push(frame)
  return { own, untouched }
}

async function changedFiles(folder: string, base?: string): Promise<Set<string> | undefined> {
  if (base === undefined) {
    const branch = (await git(folder, ['branch', '--show-current'])).stdout.trim()
    const configured = (await git(folder, ['config', '--get', `branch.${branch}.perkos-base`])).stdout.trim()
    if (!configured) return undefined
    const ancestor = await git(folder, ['merge-base', 'HEAD', configured])
    if (ancestor.code !== 0) return undefined
    base = ancestor.stdout.trim()
  }
  const diff = await git(folder, ['diff', '--no-renames', '--name-only', '-z', base])
  const added = await git(folder, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (diff.code !== 0 || added.code !== 0) return undefined
  const changed = new Set((diff.stdout + added.stdout).split('\0'))
  return changed
}

function ownFileResult(file: string, output: string, isolated = false): string {
  const clean = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  if (isolated && /no test (?:files|suites) found/i.test(clean)) return 'not run by the test runner'
  const path = new RegExp(`(?:^|\\s|\\./)${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|:|$)`)
  const lines = clean.split('\n').filter(line => path.test(line))
  const summary = lines.find(line => /\(\d+ tests?/.test(line))
  const total = /\((\d+) tests?/.exec(summary ?? '')
  const failed = /(\d+) failed/.exec(summary ?? '')
  const skipped = /(\d+) skipped/.exec(summary ?? '')
  const names = (isolated ? clean.split('\n') : lines).flatMap(line => {
    const match = /^\s*(?:FAIL(?:ED)?|[×✕❯])\s+.*? > (.+)/.exec(line)
      ?? /^\s*FAILED\s+\S+?::(.+?)(?:\s+-\s+.*)?$/.exec(line)
      ?? (isolated ? /^\s*●\s+(.+)/.exec(line) : null)
    return match ? [match[1]!.trim()] : []
  })
  if (failed || names.length) return `${failed?.[1] ?? names.length} failed: ${names.join(', ') || 'test name unavailable'}`
  if (lines.some(line => /^\s*(?:FAIL(?:ED)?|[×✕❯])\s/.test(line))) return 'failed: test name unavailable'
  if (total) return `${Number(total[1]) - Number(skipped?.[1] ?? 0)} passed`
  if (isolated) {
    const passed = /(?:Tests\s*:?[ \t]+|=+\s*)(\d+) passed/.exec(clean)
      ?? /\b(\d+) passed\b/.exec(clean)
    if (passed) return `${passed[1]} passed`
  }
  return 'result unavailable'
}

function cachedCheck(check: Check, tree: string, run: { at: number; durationMs: number }): TaskProof {
  const time = new Date(run.at).toTimeString().slice(0, 5)
  return { ...check, status: 'passed', tree, at: Date.now(),
    note: `Reused the passing run from ${time} (same code)`, reusedFrom: run.at, savedMs: run.durationMs }
}

/** Only a complete set of local merge or group passes can replace setup and execution. */
export async function reuseChecks(folder: string, expectedTree: string, checks: Check[], full: boolean, cache: CheckCache, options: {
  signal?: AbortSignal; onFinished?: CheckFinished; onExecution?: (check: Check, execution: CheckExecution) => void; checkMinutes?: number
} = {}): Promise<TaskProof[] | undefined> {
  const { signal, onFinished, onExecution, checkMinutes } = options
  if (!checks.length || (!full && checks.some(check => !isSafeCheck(check.command)))) return undefined
  const identity = await checkIdentity(folder, signal)
  signal?.throwIfAborted()
  if (identity?.tree !== expectedTree) return undefined
  const configuration = checkConfiguration(checks, full, checkMinutes)
  const runs = await Promise.all(checks.map(check => cache.find(identity, check.command, true)))
  signal?.throwIfAborted()
  if (!runs.every(run => run !== undefined) || runs.some(run => run.configuration !== configuration || (onExecution && !run.execution))) return undefined
  return runs.map((run, index) => {
    const check = cachedCheck(checks[index]!, identity.tree, run)
    if (run.execution) onExecution?.(checks[index]!, run.execution)
    onFinished?.(check, 0, undefined, undefined, loadavg(), undefined, { proofProducer: run.producer ?? 'unknown' })
    return check
  })
}

function testTotals(output: string): string | null {
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map(line => line.trim())
  const total = lines.filter(line => /^(?:Test Files|Test Suites|Tests)\s*:?\s+\d|^# (?:tests|pass|fail|skipped|todo) \d+$/.test(line))
  if (total.length) return total.slice(-5).join(', ').slice(0, 500)
  // Pytest prints its totals on one line, with or without a decoration of equals signs.
  return lines.findLast(line => /^(?:=+\s+)?\d+ (?:passed|failed|skipped|errors?|xfailed|xpassed)\b.*\bin \d.*s(?:\s+=+)?$/.test(line))?.slice(0, 500) ?? null
}

/**
 * Run a task's checks in its worktree, one after another.
 * @param options.folder - the task's worktree.
 * @param options.projectRoot - the project's folder.
 * @param options.full - the project has Full access: any check runs; otherwise only build and test commands do.
 * @param options.signal - stops the check running and the ones after it.
 * @param options.base - compares a prepared merge against this commit when supplied.
 * @param options.onCheck - hears each check as it starts.
 * @returns the proof of each check and any passing isolated retry.
 */
export async function runChecks(options: { folder: string; projectRoot?: string; base?: string; checks?: Check[]; cache?: CheckCache | undefined; proofProducer?: CheckProofProducer; fresh?: boolean; recordExecution?: boolean; expectedTree?: string; retryUntouchedInPlace?: boolean; diagnoseUntouched?: boolean; full: boolean; checkMinutes?: number | undefined; suiteMinutes?: number | undefined; computer?: string; peerSuite?: (check: Check, stopped?: TaskProof) => Promise<TaskProof[] | undefined>; workers?: number; measureWorkers?: boolean; signal?: AbortSignal; onCheck?: (check: Check) => void; onLine?: (line: string) => void; onFinished?: CheckFinished; onExecution?: (check: Check, execution: CheckExecution) => void; onRetried?: CheckRetried; affectedTests?: {
  plan: () => Promise<AffectedTestPlan | undefined>
  report: (result: AffectedTestResult) => void
} }): Promise<TaskProof[]> {
  const { folder, projectRoot, base, full, signal, onCheck } = options
  // Keep a stricter Runtime test cap when passing the machine's allowance to the runner.
  const projectWorkerCap = Number(process.env.PERKOS_TEST_MAX_WORKERS)
  const workers = options.workers !== undefined && Number.isInteger(projectWorkerCap) && projectWorkerCap > 0
    ? Math.min(options.workers, projectWorkerCap)
    : options.workers
  const proof: TaskProof[] = []
  const cache = options.cache
  const producer = options.proofProducer
  const forMerge = isMergeCheckProducer(producer)
  const checks = options.checks ?? await readChecks(folder, projectRoot)
  const configuration = forMerge ? checkConfiguration(checks, full, options.checkMinutes, options.suiteMinutes) : undefined
  const onComputer = (line: TaskProof) => options.computer ? suiteOnComputer(line, options.computer) : line
  const identity = async () => {
    if (!cache) return undefined
    const snapshot = await checkIdentity(folder, signal)
    signal?.throwIfAborted()
    return options.expectedTree === undefined || options.expectedTree === snapshot?.tree ? snapshot : undefined
  }
  for (const check of checks) {
    let started = performance.now()
    const startLoad = options.onFinished && loadavg()
    if (!full && !isSafeCheck(check.command)) {
      proof.push({ status: 'skipped', label: check.label, command: check.command, note: 'Not run: in Ask first only build and test commands run on their own. Give the project Full access to run it.', at: Date.now() })
      options.onFinished?.(proof.at(-1)!, Math.round(performance.now() - started), undefined, undefined, startLoad)
      continue
    }
    signal?.throwIfAborted()
    const before = await identity()
    const reused = before && !options.fresh ? await cache?.find(before, check.command, forMerge) : undefined
    signal?.throwIfAborted()
    if (reused && before && (!forMerge || reused.configuration === configuration) && (!options.onExecution || reused.execution)) {
      const reusedCheck = onComputer(cachedCheck(check, before.tree, reused))
      proof.push(reusedCheck)
      if (reused.execution) options.onExecution?.(check, reused.execution)
      options.onFinished?.(reusedCheck, 0, undefined, undefined, startLoad, undefined, { proofProducer: reused.producer ?? 'unknown' })
      continue
    }
    const tests = check.label.toLowerCase() === 'tests'
    const checkMinutes = (tests ? options.suiteMinutes : undefined) ?? options.checkMinutes ?? DEFAULT_CHECK_MINUTES
    const timeoutMs = checkMinutes * 60_000
    const stopped = `Stopped after ${checkMinutes} minutes`
    const remote = tests ? await options.peerSuite?.(check) : undefined
    signal?.throwIfAborted()
    if (remote) {
      proof.push(...remote)
      continue
    }
    const pilot = options.affectedTests
    const plan = pilot && tests && check.command === 'npm test' &&
      proof.some(line => line.command === 'npm run typecheck' && line.status === 'passed') &&
      proof.every(line => line.status === 'passed') && await supportsAffectedTests(folder) &&
      await pilot.plan()
    signal?.throwIfAborted()
    started = performance.now()
    onCheck?.(check)
    // The output kept is only its end, so the failures are heard from every line while the tests run.
    const found: FailedNames = { files: new Set(), frames: new Set(), mentions: new Map(), heading: undefined }
    const metrics: CheckMetrics | undefined = options.measureWorkers && tests ? { ...(options.workers === undefined ? {} : { workerCap: options.workers }), effectiveWorkers: null } : undefined
    const onLine = tests || options.onLine ? (line: string) => {
      const reported = metrics && /^PERKOS_TEST_WORKERS=([1-9]\d*)$/.exec(line.trim())
      if (metrics && reported && Number.isSafeInteger(Number(reported[1]))) metrics.effectiveWorkers = Number(reported[1])
      if (tests) hearFailure(found, line)
      options.onLine?.(line)
    } : undefined
    const env = { CI: '1', ...(workers === undefined ? {} : { PERKOS_TEST_MAX_WORKERS: String(workers) }) }
    const finishEarly = (line: TaskProof, output?: string) => {
      const duration = Math.round(performance.now() - started)
      if (metrics) options.onFinished?.(line, duration, output, undefined, startLoad, undefined, metrics)
      else options.onFinished?.(line, duration, output, undefined, startLoad)
    }
    const select = async (selection: AffectedTestPlan): Promise<AffectedTestResult> => {
      const began = performance.now()
      const command = `npm test --${await workerFlag(folder, check.command, workers)} ${selection.files.join(' ')}`
      // Silent: a runner error counts as a failed selection, requiring the full check.
      const run = await runShell({ command, cwd: folder, timeoutMs: Math.min(timeoutMs, 60_000), env, signal, onLine: options.onLine })
        .catch(() => undefined)
      signal?.throwIfAborted()
      return {
        ...selection,
        selectedMs: Math.round(performance.now() - began),
        selectedStatus: run?.timedOut ? 'timed-out' : run?.code === 0 ? 'passed' : 'failed',
      }
    }
    const selected = plan && plan.mode === 'enforce' ? await select(plan) : undefined
    if (selected?.selectedStatus === 'passed') {
      pilot?.report(selected)
      const passed = onComputer({ ...check, status: 'passed', at: Date.now(),
        note: `Affected tests passed: ${selected.files.join(', ')}` })
      proof.push(passed)
      options.onFinished?.(passed, selected.selectedMs, undefined, undefined, startLoad, undefined, { ...metrics, scope: 'affected' })
      continue
    }
    if (selected) started = performance.now()
    const reportSelection = async (fullStatus: AffectedTestResult['fullStatus']) => {
      const sample = selected ?? (plan && plan.mode === 'shadow' ? await select(plan) : undefined)
      if (sample) pilot?.report({ ...sample, fullStatus })
    }
    let result: Awaited<ReturnType<typeof runShell>>
    let executedCommand: string
    try {
      executedCommand = await limitedCommand(folder, check.command, workers)
      result = await runShell({
        command: executedCommand, cwd: folder, timeoutMs, env: metrics ? { ...env, PERKOS_REPORT_TEST_WORKERS: '1' } : env,
        ...(onLine === undefined ? {} : { onLine }), ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (before && !signal?.aborted) await cache?.record(before, check.command)
      finishEarly(onComputer({ ...check, status: 'failed', at: Date.now() }))
      if (selected) pilot?.report({ ...selected, fullStatus: 'inconclusive' })
      throw error
    }
    signal?.throwIfAborted()
    const suitePassed = result.code === 0 && !result.timedOut
    const execution = (options.onExecution || (before && forMerge)) && result.code !== null && !result.timedOut
      ? { executedCommand, exitCode: result.code, testTotals: testTotals(result.output) } : undefined
    if (execution) options.onExecution?.(check, execution)
    if (before && !suitePassed) await cache?.record(before, check.command)
    let isolatedPassed = true
    let passedAlone: string[] | undefined
    let failedFiles: FailedFiles | undefined
    let prefix = ''
    const suiteNote = noteOf(result.output)
    if (tests && result.code !== 0 && !result.timedOut) {
      // The retained tail can begin inside an earlier failure's diagnostic.
      found.heading = undefined
      found.suiteHeading = false
      for (const line of result.output.split('\n')) hearFailure(found, line)
      if (found.setupError) {
        const line: TaskProof = { ...check, status: 'failed', at: Date.now(), note: `Check setup failed. ${found.setupError}\n${suiteNote}`.trimEnd() }
        const reported = onComputer(line)
        proof.push(reported)
        options.onFinished?.(reported, Math.round(performance.now() - started), result.output, undefined, startLoad, undefined, { ...metrics, setupError: found.setupError })
        await reportSelection('failed')
        continue
      }
      failedFiles = await failedTestFiles(folder, found, base)
      // A truncated failure summary must never turn a partial retry into a pass.
      const complete = found.count === undefined || found.count === failedFiles?.untouched.length
      // Merge routing can defer failures only when every failed file is accounted for.
      if (base !== undefined && !failedFiles?.own.length && !complete) failedFiles = undefined
      if (failedFiles) {
        prefix = `Task’s own failed files: ${failedFiles.own.join(', ') || 'none'}.\nUntouched failed files: ${failedFiles.untouched.join(', ') || 'none'}.\n`
        const diagnostic = options.diagnoseUntouched && metrics && !found.unhandled
          && failedFiles.untouched.every(file => !file.split('/').includes('..'))
        const command = options.retryUntouchedInPlace === false && !diagnostic ? undefined : await fileCommand(folder, check.command)
        if (!failedFiles.own.length && command && complete) {
          const files = failedFiles.untouched.map(file => `'./${file}'`).join(' ')
          const diagnosticStarted = performance.now()
          // Silent: the suite failure is still valid when the isolated runner cannot start.
          const retry = await runShell({ command: `${command}${await workerFlag(folder, check.command, workers)} ${files}`, cwd: folder, timeoutMs: diagnostic ? Math.min(timeoutMs, 60_000) : timeoutMs, env, ...(signal === undefined ? {} : { signal }) }).catch(() => {
            signal?.throwIfAborted()
            return undefined
          })
          signal?.throwIfAborted()
          const passed = retry?.code === 0 && !retry.timedOut
          options.onRetried?.(failedFiles.untouched, passed)
          if (diagnostic) {
            metrics.diagnosticMs = Math.round(performance.now() - diagnosticStarted)
            metrics.diagnosticStatus = retry?.timedOut ? 'timed-out' : passed ? 'passed' : 'failed'
          } else if (passed) passedAlone = failedFiles.untouched
          else if (retry?.timedOut) prefix += `Untouched files run alone: ${stopped}.\n`
          else prefix += retry ? 'Untouched files still failed when run alone.\n' : 'Untouched files could not be run alone.\n'
        }
      }
    }
    if (result.timedOut) {
      const stoppedCheck = onComputer({ ...check, status: 'skipped', timedOut: true, note: stopped, at: Date.now() })
      finishEarly(stoppedCheck, stopped)
      if (selected) pilot?.report({ ...selected, fullStatus: 'inconclusive' })
      const remote = tests ? await options.peerSuite?.(check, stoppedCheck) : undefined
      signal?.throwIfAborted()
      proof.push(...(remote ?? [stoppedCheck]))
      continue
    }
    if (tests) {
      const changed = await changedFiles(folder, base)
      const own = [...changed ?? []].filter(file => /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && existsSync(join(folder, file)))
      let ownLine = "Task's own test files: none changed"
      if (own.length) {
        const runner = await fileCommand(folder, check.command)
        const command = runner && runner + await workerFlag(folder, check.command, workers)
        const results: string[] = []
        for (const file of own) {
          let output = result.output
          if (command) {
            const quoted = `'./${file.replace(/'/g, "'\\''")}'`
            const isolated = await runShell({ command: `${command} ${quoted}`, cwd: folder, timeoutMs, env, ...(signal === undefined ? {} : { signal }) })
            isolatedPassed &&= isolated.code === 0 && !isolated.timedOut
            if (failedFiles?.own.includes(file)) options.onRetried?.([file], isolated.code === 0 && !isolated.timedOut)
            if (isolated.timedOut) {
              results.push(`${file} (${stopped})`)
              continue
            }
            output = isolated.output
          }
          results.push(`${file} (${ownFileResult(file, output, command !== undefined)})`)
        }
        ownLine = "Task's own test files: " + results.join(', ')
      }
      prefix = ownLine + '\n' + prefix
    }
    const note = prefix + suiteNote
    const at = Date.now()
    const duration = Math.round(performance.now() - started)
    const after = before && suitePassed && isolatedPassed ? await identity() : undefined
    const stable = after && after.tree === before?.tree && after.versions === before.versions
    if (before && suitePassed) await cache?.record(before, check.command, stable ? {
      at, durationMs: duration, ...(producer ? { producer } : {}), ...(configuration && { configuration }), ...(execution && { execution }),
    } : undefined)
    const executionReceipt = options.recordExecution === true && result.code !== null && (options.expectedTree === undefined || stable) ? randomUUID() : undefined
    const line = onComputer({ ...check, ...(executionReceipt === undefined ? {} : { executionReceipt }), ...(stable ? { tree: after.tree } : {}), ...(failedFiles ? { ownFailedFiles: failedFiles.own, untouchedFailedFiles: failedFiles.untouched } : {}), status: suitePassed ? 'passed' : 'failed', ...(note === '' ? {} : { note }), at })
    proof.push(line)
    // Keep the suite command so running fresh checks replaces both proof lines.
    if (passedAlone) proof.push(onComputer({ ...check, status: 'passed', label: `${check.label} passed alone`, note: passedAlone.join(', '), at }))
    options.onFinished?.(line, duration, result.output, failedFiles, startLoad,
      result.code !== 0 && found.files.size === 0 && !found.count ? found.outsideTest : undefined,
      producer ? { ...metrics, proofProducer: producer } : metrics)
    await reportSelection(suitePassed ? 'passed' : 'failed')
  }
  return proof
}

async function shotScripts(folder: string): Promise<Record<string, unknown> | undefined> {
  try {
    const pkg = await readJsonFile(join(folder, 'package.json')) as { scripts?: Record<string, unknown> } | undefined
    return pkg?.scripts
  } catch { return undefined }
}

/** Only projects that supply capture tooling receive screenshot instructions. */
export async function hasShotScript(folder: string): Promise<boolean> {
  return typeof (await shotScripts(folder))?.shot === 'string'
}

export async function storeProofImage(dataDir: string, png: Buffer): Promise<NonNullable<TaskProof['image']>> {
  if (png.length > 8 * 1024 * 1024) throw new Error('Proof PNG exceeds 8 MiB')
  if (png.length < 24 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Invalid proof PNG')
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  if (!width || !height || width > 8192 || height > 8192) throw new Error('Invalid proof image dimensions')
  const id = createHash('sha256').update(png).digest('hex')
  const name = `${id}.png`
  await mkdir(join(dataDir, 'proof-images'), { recursive: true })
  try { await writeFile(join(dataDir, 'proof-images', name), png, { flag: 'wx' }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  return { id, name, width, height }
}

/** Freeze explicit PNGs locally. Validation is shared with the earlier attachment reader. */
export async function readProofImages(folder: string, names: string[], dataDir: string): Promise<TaskProof[]> {
  if (names.length > 8) throw new Error('At most 8 proof images are allowed')
  const root = await realpath(folder)
  const proof: TaskProof[] = []
  let total = 0
  for (const name of names) {
    try {
      if (!name.toLowerCase().endsWith('.png')) throw new Error('Proof attachments must be PNG paths')
      const path = await realpath(resolve(root, name))
      const rel = relative(root, path)
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Proof image must be inside the worktree')
      total += (await stat(path)).size
      if (total > 8 * 1024 * 1024) throw new Error('Proof PNGs exceed 8 MiB')
      const png = await readFile(path)
      const image = await storeProofImage(dataDir, png)
      proof.push({ status: 'passed', label: name, at: Date.now(), image })
    } catch (error) {
      proof.push({ status: 'failed', label: name, note: String(error), at: Date.now() })
    }
  }
  return proof
}

async function readShotRequests(root: string): Promise<unknown[]> {
  async function checkPath(path: string, label: string) {
    const rel = relative(root, await realpath(path))
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`${label} must be inside the worktree`)
    }
  }

  const groups = join(root, SHOT_MANIFEST_DIR)
  const legacy = join(root, SHOT_MANIFEST)
  const manifests: Array<{ name: string; path: string }> = []
  if (existsSync(groups)) {
    await checkPath(groups, 'Shot manifest directory')
    for (const name of await readdir(groups)) {
      if (!name.endsWith('.json')) continue
      const sortName = name === '01-capture-registry.json' ? '90-inherited-00-capture-registry.json' : name
      manifests.push({ name: sortName, path: join(groups, name) })
    }
  }
  // Older tasks put their requests at the front of the legacy list.
  if (existsSync(legacy)) manifests.push({ name: '50-legacy.json', path: legacy })
  manifests.sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
  const shots: unknown[] = []
  for (const { path } of manifests) {
    const label = path.slice(path.lastIndexOf(sep) + 1)
    await checkPath(path, label)
    const entries = await readJsonFile(path)
    if (!Array.isArray(entries)) throw new Error(`${label} must contain an array`)
    shots.push(...entries.slice(0, MAX_SHOTS - shots.length))
    if (shots.length === MAX_SHOTS) break
  }
  return shots
}

/** Run captures in the app's desktop session, after ordinary checks. */
export async function runShots(folder: string, dataDir: string, captureRun: ProofCaptureRun, signal?: AbortSignal, onFinished?: CheckFinished, onRetried?: (retry: CaptureRetry) => void): Promise<TaskProof[]> {
  const proof: TaskProof[] = []
  const started = performance.now()
  const startLoad = onFinished && loadavg()
  try {
    const scripts = await shotScripts(folder)
    if (typeof scripts?.shot !== 'string') return proof
    const root = await realpath(folder)
    const shots = await readShotRequests(root)
    if (!shots.length) return proof
    const outputDir = join(root, '.perkos/proof')
    const rel = relative(root, await realpath(outputDir))
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Shot output must be inside the worktree')
    const run = (command: string, timeoutMs: number, env: Record<string, string> = {}) =>
      runShell({ command, cwd: folder, timeoutMs, env: { CI: '1', ...env }, ...(signal === undefined ? {} : { signal }) })
    let buildError = ''
    // An existing renderer can predate the task changes or the merge being reviewed.
    if (shots.length && (typeof scripts.build === 'string' || !existsSync(join(folder, 'out/renderer/index.html')))) {
      const build = await run('npm run build', SHOT_BUILD_TIMEOUT_MS)
      if (build.code !== 0 || build.timedOut) buildError = `Build failed${build.timedOut ? ' (timed out)' : ''}: ${noteOf(build.output)}`
    }
    const names = new Map<number, string>()
    const capture = async (index: number, raw: unknown, retryReason?: string): Promise<void> => {
      signal?.throwIfAborted()
      const started = performance.now()
      const startLoad = loadavg()
      const processors = cpus().length
      const waitMs = captureWaitMs(startLoad[0] ?? 0, processors)
      const label = `Screenshot ${index + 1}`
      let command = 'npm run shot'
      const shot = readProofShot(raw)
      let captureToolFailureReason: string | undefined
      let status: TaskProof['status'] = 'failed'
      let note = shot ? buildError : 'Invalid shot options'
      if (shot && !buildError) {
        const name = `.perkos/proof/shot-${randomUUID()}.png`
        const { size, view, chat, team, density } = shot
        command = `npm run shot -- --size ${size} --view ${view}${chat ? ` --chat ${chat}` : ''}${team ? ` --team ${team}` : ''}${density ? ` --density ${density}` : ''} --out ${name}`
        try {
          // Allow time for Electron to exit and the launcher to clean up.
          const result = await run(command, waitMs + 15_000, { PERKOS_SHOT_WAIT_MS: String(waitMs) })
          note = noteOf(result.output)
          if (result.code === 0 && !result.timedOut) {
            status = 'passed'
            names.set(index, name)
          } else {
            captureToolFailureReason = captureToolFailure(result.output)
              ?? (result.timedOut ? 'Capture command timed out' : result.signal ? `Capture command exited with ${result.signal}` : undefined)
            if (!note && captureToolFailureReason) note = captureToolFailureReason
          }
        } catch (error) {
          if (signal?.aborted) throw error
          captureToolFailureReason = 'Capture command could not start'
          note = String(error)
        }
      }
      const line: TaskProof = {
        status: captureToolFailureReason ? 'skipped' : status, label, command, note, at: Date.now(),
        ...(captureToolFailureReason ? { captureToolFailure: captureToolFailureReason } : {}),
        ...(shot ? { capture: { ...captureRun, shot } } : {}),
      }
      proof[index] = line
      if (retryReason !== undefined) onRetried?.({ label, reason: retryReason, loadavg: startLoad, processors, waitMs, status: line.status })
      onFinished?.(line, Math.round(performance.now() - started), note, undefined, startLoad)
    }
    for (const [index, raw] of shots.entries()) await capture(index, raw)
    for (const [index, line] of proof.entries()) {
      if (line.captureToolFailure) await capture(index, shots[index], line.captureToolFailure)
    }
    const images = await readProofImages(folder, [...names.entries()].sort(([a], [b]) => a - b).map(([, name]) => name), dataDir)
    let i = 0
    return proof.map(line => {
      if (line.status !== 'passed') return line
      const frozen = images[i++]!
      return { ...line, ...frozen, label: line.label, at: line.at }
    })
  } catch (error) {
    if (signal?.aborted) throw error
    const failed: TaskProof = { status: 'failed', label: 'Screenshots', command: 'npm run shot', note: String(error), at: Date.now() }
    onFinished?.(failed, Math.round(performance.now() - started), undefined, undefined, startLoad)
    return [...proof, failed]
  }
}
