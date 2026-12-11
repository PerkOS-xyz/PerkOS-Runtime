import { mergePhase, measureMergePhase, type Candidate } from './merge-telemetry'
import { mergeJournal } from './attempt-journal'
import { checkLine, type CheckSlot, type CheckTurn } from './check-line'
import { checkGroup, groupCovers, mergeChain, MERGE_TRAIN_MAX, type MergeTestCount, type MergeTrainCandidate, type MergeTrainCheck } from './merge-group'
import { MERGE_TURN_POLL_MS, MergeTurnDeferred, MergeTurnOverrun, MergeTurnWaitExpired, type MergeTurn, type RunReservedMergeCheck } from './merge-turn'
import { untilStopped, type MergeCheckInput } from './merge-check-computer'
import { DEFAULT_CHECK_MINUTES, diffCharacters, DEFAULT_MERGE_MAX_LINES, DEFAULT_MERGE_MAX_DIFF, MAX_MERGE_MAX_DIFF, REVIEW_DIFF_LIMIT } from '../../shared/review'
import { CHECKS_OUTSIDE_TEST, CHECKS_WITHOUT_CHANGE, GITHUB_MERGE_RETRY, isMergeBaseMoved, isMergeTurnOverrun, MERGE_BASE_MOVED, MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, MERGE_CHECK_TIMEOUT, MERGE_TURN_OVERRUN_LIMIT, MERGE_TURN_RETRY_MS, UNTOUCHED_FAILURES_STOP, UNTOUCHED_REGRESSION } from '../../shared/review-exits'
import { coverage } from '../../shared/review-coverage'
import { MERGE_GROUP_AGE_MS } from '../../shared/merge-group-line'
import type { MergeAttemptOutcome } from '../../shared/journal-events'
/** One-shot host policy. A verdict is input, never permission to bypass a gate. */
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { loadavg } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import ts from 'typescript'
import type { MergeBaseMove, MergeSubmission, MergeTurnOverruns, Project, TaskReview, Task, TaskProof } from '../../shared/contract'
import { agentEnvironment } from './agent-env'
import { makeMergeTemp, makeTemp, removeMergeTemp, removeRunTemp } from './run-temp'
import type { LogFields } from '../../shared/logs'
import { CheckedMainPushRefused, git, gitFresh, GithubRateLimitError, githubRateLimitRetryAt, guardGithubDispatch, hostGithub } from './git'
import { causeOf } from './health'
import { redact } from './log'
import { looksSecret } from './knowledge/note'
import { planAffectedTests } from './affected-tests'
import { checkConfiguration, checkJournal, isSafeCheck, readChecks, reuseChecks, runChecks, type Check, type CheckFinished, type CheckRetried, type OutsideTestError } from './proof'
import { MERGE_RESULT_UNCONFIRMED } from '../../shared/merges'
import { WarmCheckWorktrees, warmSetupIdentity, type CheckWorktreeLease } from './warm-check-worktree'
import { isSafeSetup, readSetup, readSetupCommand, runWorktreeSetup } from './worktree-setup'

import { isCheckExecution, type CheckCache, type CheckExecution } from './check-cache'
import { field } from './json'
import { readJson, writeJson } from './store'

import { inspectSensitivePath, readSensitiveBlob, safeSensitiveChange, sensitiveMergePath } from './merge-sensitive'

export const warmChecks = new WarmCheckWorktrees()
// Heads of a group whose final step failed twice the same way on an unchanged main merge one at a time.
// Followers reach mergeReviewedTask in separate calls after the leader's solo merge, so this lives at module level.
const soloAfterGroupFailure = new Map<string, number>()

export { DEFAULT_SENSITIVE_PATHS } from './merge-sensitive'

export const TEST_REDUCTION_NOTICE = 'Needs a manual merge on GitHub: test review required because '

const SCRIPT_TEST = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?$)/i
const OTHER_TEST = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go))$/
const testFile = (path: string) => SCRIPT_TEST.test(path) || OTHER_TEST.test(path)
const TEST_API = /^(?:test|it|describe|suite)$/
const SKIP_API = /^(?:skip|skipIf|runIf|todo|only)$/

function skippedTests(path: string, content: string): Map<string, number> {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true)
  const printer = ts.createPrinter({ removeComments: true })
  const print = (node: ts.Node | undefined) => node ? printer.printNode(ts.EmitHint.Unspecified, node, source) : ''
  const skips = new Map<string, number>()
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const parent = node.parent
      let name = node.expression
      const modifiers: string[] = []
      // The outer call identifies the test in expressions such as test.skipIf(flag)('name', fn).
      if (!((ts.isCallExpression(parent) || ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
        && parent.expression === node)) {
        while (ts.isCallExpression(name) || ts.isPropertyAccessExpression(name) || ts.isElementAccessExpression(name)) {
          if (ts.isPropertyAccessExpression(name)) {
            if (SKIP_API.test(name.name.text)) modifiers.push(name.name.text)
          } else if (ts.isElementAccessExpression(name) && ts.isStringLiteral(name.argumentExpression)) {
            if (SKIP_API.test(name.argumentExpression.text)) modifiers.push(name.argumentExpression.text)
          } else if (ts.isCallExpression(name) && ts.isPropertyAccessExpression(name.expression)
            && /^(?:skipIf|runIf)$/.test(name.expression.name.text)) {
            modifiers.push(print(name.arguments[0]))
          }
          name = name.expression
        }
        if (ts.isIdentifier(name) && (/^(?:xit|xtest|xdescribe)$/.test(name.text) ||
          (modifiers.length > 0 && TEST_API.test(name.text)) ||
          (modifiers.includes('skip') && /^(?:t|ctx|context)$/.test(name.text)))) {
          const key = JSON.stringify([name.text, modifiers.reverse(), print(node.arguments[0])])
          skips.set(key, (skips.get(key) ?? 0) + 1)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return skips
}

async function testReduction(before: string, after: string, read: (args: string[], trim?: boolean) => Promise<string>): Promise<string | undefined> {
  const changes = (await read(['diff', '--find-renames', '--name-status', '-z', before, after], false)).split('\0')
  for (let i = 0; i < changes.length - 1;) {
    const status = changes[i++]!
    const oldPath = changes[i++]!
    const path = status.startsWith('R') ? changes[i++]! : oldPath
    if (testFile(oldPath) && (status === 'D' || !testFile(path))) return `the change deletes test file ${oldPath}`
    if (!SCRIPT_TEST.test(path)) continue
    const previous = status === 'A' || !SCRIPT_TEST.test(oldPath) ? new Map<string, number>()
      : skippedTests(oldPath, await read(['show', before + ':' + oldPath], false))
    const current = skippedTests(path, await read(['show', after + ':' + path], false))
    if ([...current].some(([key, count]) => count > (previous.get(key) ?? 0))) return `the change adds a test skip in ${path}`
  }
  return undefined
}

/** Read one complete runner summary, excluding skipped and todo tests. */
function testsRun(summary: string): number | undefined {
  const rows = summary.split(/\r?\n|,\s*(?=(?:Tests|Test Files|Test Suites)\b|# )/).map(row => row.trim())
  const tests = rows.filter(row => /^Tests[:\s]/.test(row))
  const tap = rows.filter(row => /^# tests /.test(row))
  if (tests.length + tap.length > 1) return undefined
  if (tap.length) {
    const counts = ['tests', 'pass', 'fail', 'skipped', 'todo'].map(label => {
      const values = rows.flatMap(row => new RegExp(`^# ${label} (\\d+)$`).exec(row)?.[1] ?? [])
      return values.length === 1 ? Number(values[0]) : NaN
    })
    const [total, passed, failed, skipped, todo] = counts as [number, number, number, number, number]
    return counts.every(Number.isSafeInteger) && failed === 0 && total === passed + skipped + todo ? passed : undefined
  }
  const vitest = /^Tests\s+(.+)\s+\((\d+)\)$/.exec(tests[0] ?? '')
  const jest = /^Tests:\s+(.+),\s+(\d+) total$/.exec(tests[0] ?? '')
  const pytest = /^=*\s*(\d+ .+?)\s+in \d+(?:\.\d+)?s\s*=*$/.exec(summary)
  const match = vitest ?? jest ?? pytest
  if (!match) return undefined
  const parts = match[1]!.split(vitest ? /\s+\|\s+/ : /,\s*/)
  const counts = new Map<string, number>()
  for (const part of parts) {
    const count = /^(\d+) (passed|failed|skipped|todo|deselected|xfailed|xpassed)$/.exec(part)
    if (!count || counts.has(count[2]!) || !Number.isSafeInteger(Number(count[1]))) return undefined
    counts.set(count[2]!, Number(count[1]))
  }
  if (counts.get('failed') || (match[2] !== undefined && [...counts.values()].reduce((a, b) => a + b, 0) !== Number(match[2]))) return undefined
  return (counts.get('passed') ?? 0) + (counts.get('xfailed') ?? 0) + (counts.get('xpassed') ?? 0)
}

export function mergeTestCount(checks: Check[], executions: readonly (CheckExecution | undefined)[]): MergeTestCount | undefined {
  const suite: Check[] = []
  let total = 0
  if (executions.length !== checks.length) return undefined
  for (const [index, check] of checks.entries()) {
    const execution = executions[index]
    if (!execution || execution.exitCode !== 0) return undefined
    if (execution.testTotals === null) {
      if (/\btests?\b/i.test(check.label) || /\b(?:test|vitest|jest|pytest)\b/.test(check.command) ||
        !/\b(?:build|typecheck|tsc|lint|eslint|format|prettier)\b/i.test(check.label + ' ' + check.command)) return undefined
      continue
    }
    const count = testsRun(execution.testTotals)
    if (count === undefined) return undefined
    suite.push(check)
    total += count
  }
  return suite.length && Number.isSafeInteger(total) ? { suite: JSON.stringify(suite), total } : undefined
}

type MainTestCount = MergeTestCount & { commit: string }

function readMainTestCount(file: string | undefined): MainTestCount | undefined {
  if (!file) return undefined
  try {
    const value = readJson(file, undefined) as Partial<MainTestCount> | undefined
    if (value && typeof value.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit)
      && typeof value.suite === 'string' && typeof value.total === 'number' && Number.isSafeInteger(value.total) && value.total >= 0) {
      return { commit: value.commit, suite: value.suite, total: value.total }
    }
  } catch { /* The current main can supply a baseline when the saved count is unreadable. */ }
  return undefined
}

function saveMainTestCount(file: string | undefined, commit: string, count: MergeTestCount, replaced?: MainTestCount): void {
  if (!file || !isDeepStrictEqual(readMainTestCount(file), replaced)) return
  try { writeJson(file, { ...count, commit }) }
  catch { /* The current comparison still has its baseline when storage is unavailable. */ }
}

export class GithubMergeLimited extends Error {
  constructor(readonly retryAt: number) {
    super(`${GITHUB_MERGE_RETRY}${new Date(retryAt).toTimeString().slice(0, 5)}.`)
  }
}

// The merge API uses the host's github.com login across projects and repositories.
let githubLimit: { error: GithubMergeLimited; logged: boolean } | undefined

export function githubMergeLimit({ log, fields }: Pick<CheckTurn, 'log' | 'fields'> = {}): GithubMergeLimited | undefined {
  if (githubLimit && githubLimit.error.retryAt <= Date.now()) githubLimit = undefined
  if (!githubLimit) return undefined
  if (log && !githubLimit.logged) {
    githubLimit.logged = true
    log.write('warn', 'merge.github_limited', { ...fields, data: { retryAt: githubLimit.error.retryAt } })
  }
  return githubLimit.error
}

export function restoreGithubMergeLimit(retryAt: number): void {
  if (Number.isSafeInteger(retryAt) && retryAt <= 8.64e15 && retryAt > Date.now() && retryAt > (githubMergeLimit()?.retryAt ?? 0)) {
    githubLimit = { error: new GithubMergeLimited(retryAt), logged: true }
  }
}

export async function mergeGithubRequest<T>(run: () => Promise<T>, journal: Pick<CheckTurn, 'log' | 'fields'>): Promise<T> {
  const checkLimit = (): void => {
    const waiting = githubMergeLimit(journal)
    if (waiting) throw waiting
  }
  checkLimit()
  try {
    return await guardGithubDispatch(checkLimit, run)
  } catch (error) {
    if (error instanceof GithubMergeLimited) throw error
    const retryAt = error instanceof GithubRateLimitError ? error.retryAt
      : githubRateLimitRetryAt(error instanceof Error ? error.message : String(error))
    if (retryAt === undefined) throw error
    const active = githubMergeLimit()
    if (active !== undefined && active.retryAt >= retryAt) throw githubMergeLimit(journal) ?? active
    const limited = new GithubMergeLimited(retryAt)
    // Other requests may already be in flight. Extend the pause without logging a second window.
    githubLimit = { error: limited, logged: githubLimit?.logged ?? false }
    githubMergeLimit(journal)
    throw limited
  }
}

/** Use the current base for dependency acceptance and the PR's diff for path selection. */
export async function blockedSensitivePath(project: Project, paths: string[], read: (ref: string, path: string) => Promise<string | undefined>,
  base: string, head: string, approved: readonly string[] = []): Promise<string | undefined> {
  for (const path of paths) {
    if (!sensitiveMergePath(project, path) || approved.includes(path)) continue
    if (inspectSensitivePath(path) && safeSensitiveChange(path, await read(base, path), await read(head, path))) continue
    return path
  }
  return undefined
}

/** Enforce GitHub's checks and report whether it returned any runs or statuses. */
export async function requireGithubChecks(repo: string, head: string, github = hostGithub): Promise<boolean> {
  const checks = JSON.parse(await github(['api', `repos/${repo}/commits/${head}/check-runs?per_page=100`]))
  const runs = checks.check_runs ?? []
  const failed = runs.filter((c: { conclusion: string }) => !['success', 'neutral', 'skipped'].includes(c.conclusion))
  if (checks.total_count > 100) throw new Error('There are too many checks to read')
  if (failed.length) throw new Error('Checks failed or are still running: ' + failed.map((c: { name: string }) => c.name).join(', '))
  const status = JSON.parse(await github(['api', `repos/${repo}/commits/${head}/status`]))
  const statuses = status.statuses ?? []
  const hasStatuses = (status.total_count ?? statuses.length) > 0
  if (hasStatuses && status.state !== 'success') throw new Error('Checks failed or are still running: ' + statuses.filter((s: { state: string }) => s.state !== 'success').map((s: { context: string }) => s.context).join(', '))
  return checks.total_count > 0 || runs.length > 0 || hasStatuses
}

/** Capture all content, including untracked files, without changing the real index. */
export async function reviewedTree(folder: string): Promise<string> {
  const temporary = await makeTemp('perkos-review-index-')
  const isolated = agentEnvironment()
  try {
    for (const key of Object.keys(isolated.env)) if (key.startsWith('GIT_')) delete isolated.env[key]
    const filters = await git(folder, ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'])
    const overrides = filters.stdout.split('\n').filter(Boolean).flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
    const run = async (args: string[]) => (await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...overrides, ...args], { cwd: folder, env: { ...isolated.env, GIT_INDEX_FILE: join(temporary, 'index') } })).stdout.trim()
    await run(['read-tree', 'HEAD'])
    await run(['add', '-A'])
    return await run(['write-tree'])
  } finally { isolated.dispose(); await removeRunTemp(temporary) }
}

/** Git numstat counts additions and deletions, with dashes for binary files. */
export function countNumstat(stats: string): { lines: number; binary: boolean } {
  let lines = 0
  let binary = false
  for (const line of stats.split('\n').filter(Boolean)) {
    const [added, removed] = line.split('\t')
    if (added === '-' || removed === '-') binary = true
    else lines += Number(added) + Number(removed)
  }
  return { lines, binary }
}

export { CHECKS_WITHOUT_CHANGE }

async function defaultBranch(repo: string, github: typeof hostGithub): Promise<string> {
  return JSON.parse(await github(['api', `repos/${repo}`])).default_branch
}

const remoteBranch = (name: string): string => `refs/remotes/origin/${name}`

export async function fetchMergeBase(folder: string, repo: string, github: typeof hostGithub, signal: AbortSignal): Promise<string> {
  const fetch = await git(folder, ['fetch', 'origin'], undefined, signal)
  if (fetch.code !== 0) throw new Error('Could not fetch origin for the base checks')
  const name = await defaultBranch(repo, github)
  const head = await gitFresh(folder, ['rev-parse', remoteBranch(name)], undefined, signal)
  if (head.code !== 0) throw new Error('Could not read the default branch for the base checks')
  return head.stdout.trim()
}

export async function recheckMergeBase(folder: string, base: string, labels: string[], turn: CheckTurn, currentProject: () => Project | undefined): Promise<boolean> {
  const result = await runMainChecks(folder, base, { ...turn, whenIdle: true }, () => {
    const project = currentProject()
    return project?.folder === folder ? project : undefined
  }, { labels })
  return result.status === 'passed'
}

export type MainCheckResult = { status: 'passed'; count: number; testCount?: MergeTestCount }
  | { status: 'failed' | 'not-configured' | 'cancelled' | 'setup-skipped' | 'unavailable' }

async function runMainChecks(folder: string, base: string, turn: CheckTurn, currentProject: () => Project | undefined,
  { labels, tree, progress, reserved, scope }: {
    labels?: string[]; tree?: string; progress?: () => void; reserved?: RunReservedMergeCheck; scope?: 'comparison'
  }
): Promise<MainCheckResult> {
  const { signal, log, fields } = turn
  return runMergeCheck<MainCheckResult>({ ...turn, kind: 'merge' }, async ({ workers }) => {
    const project = currentProject()
    if (!project) return { status: 'unavailable' }
    const full = project.access === 'full'
    const candidate = { base, tree, scope: 'base-recheck' as const }
    const temporary = await makeMergeTemp('perkos-base-recheck-')
    try {
      await measureMergePhase(turn, 'checkout', candidate, async () => {
        const added = await git(folder, ['worktree', 'add', '--detach', temporary, base], undefined, signal)
        if (added.code !== 0) throw new Error('Could not prepare the base check folder')
      })
      const configured = await readChecks(temporary)
      const checks = labels ? configured.filter(check => labels.includes(check.label)) : configured
      if (!checks.length || labels?.some(label => !checks.some(check => check.label === label))) return { status: 'not-configured' }
      const journal = { kind: 'merge' as const, tree, ...(scope && { scope }) }
      const onFinished = checkJournal(log, fields ?? {}, journal)
      const setup = await prepareMergeChecks({ projectRoot: project.folder ?? folder, worktreePath: temporary, signal, allow: cmd => full || isSafeSetup(cmd),
        onFinished: checkJournal(log, fields ?? {}, { ...journal, phase: 'setup' }) })
      if (setup === 'skipped') return { status: 'setup-skipped' }
      const executions: CheckExecution[] = []
      let exitCode: number | undefined
      let failed = false
      const results = await runChecks({ folder: temporary, base, checks, full, retryUntouchedInPlace: false,
        checkMinutes: project.checkMinutes, workers, measureWorkers: true, signal, onLine: progress,
        onCheck: () => { exitCode = undefined },
        onExecution: (_check, execution) => {
          executions.push(execution)
          exitCode = execution.exitCode
        },
        onFinished: (...completion) => {
          const [check, , output, , , , metrics] = completion
          // Shell statuses 126 and 127 mean the command itself could not run.
          if (check.status === 'failed' && exitCode !== undefined && exitCode !== 0 && exitCode !== 126 && exitCode !== 127
            && !metrics?.setupError && !checkStartupError(output)) failed = true
          onFinished(...completion)
        },
      })
      signal?.throwIfAborted()
      if (failed) return { status: 'failed' }
      if (results.length !== checks.length || !results.every(check => check.status === 'passed')) return { status: 'unavailable' }
      const testCount = labels === undefined && tree ? mergeTestCount(checks, executions) : undefined
      if (testCount) {
        const indexed = await git(temporary, ['write-tree'], undefined, signal)
        if (indexed.code === 0 && indexed.stdout.trim() === tree && (await git(temporary, ['diff', '--quiet'], undefined, signal)).code === 0) {
          return { status: 'passed', count: results.length, testCount }
        }
      }
      return { status: 'passed', count: results.length }
    } finally {
      await removeCheckWorktree(folder, temporary, { log, fields }, candidate)
    }
  }, reserved)
}

async function removeCheckWorktree(folder: string, path: string, turn?: Pick<CheckTurn, 'log' | 'fields'>, candidate: Candidate = {}): Promise<void> {
  await measureMergePhase(turn, 'cleanup', candidate, () =>
    removeMergeTemp(path, turn?.log, turn?.fields, () => git(folder, ['worktree', 'remove', '--force', path])))
}

/** Run only the suite configured on the shared base, on the builder's exact unpublished tree. */
export async function checkPeerBuildSuite(project: Project, task: Task, input: MergeCheckInput, turn: CheckTurn, suiteMinutes: number): Promise<TaskProof | undefined> {
  const folder = project.folder!
  const signal = turn.signal!
  const { base, tree, full, buildSuite } = input
  if (!buildSuite || (!full && !isSafeCheck(buildSuite.command))) return undefined
  return checkLine.run(turn, async ({ workers }) => {
    const main = await fetchMergeBase(folder, task.pushRepo!, args => mergeGithubRequest(() => hostGithub(args), turn), signal)
    if ((await git(folder, ['merge-base', '--is-ancestor', base, main], undefined, signal)).code !== 0) return undefined
    const checks = await readChecks(folder, undefined, async name => {
      const file = await git(folder, ['show', base + ':' + name], undefined, signal)
      return file.code === 0 ? file.stdout : undefined
    })
    const check = checks.find(check => check.label === 'Tests' && check.command === buildSuite.command)
    if (!check) return undefined
    const temporary = await makeMergeTemp('perkos-merge-peer-')
    const worktree = join(temporary, 'tree')
    const patch = join(temporary, 'task.patch')
    const run = (args: string[], cwd = worktree) => git(cwd, args, undefined, signal)
    try {
      if ((await run(['worktree', 'add', '--detach', worktree, base], folder)).code !== 0) return undefined
      if (buildSuite.patch !== '') {
        await writeFile(patch, buildSuite.patch)
        if ((await run(['apply', '--index', '--binary', patch])).code !== 0) return undefined
      }
      if (await reviewedTree(worktree) !== tree) return undefined
      const setup = await prepareMergeChecks({
        projectRoot: folder, worktreePath: worktree, signal, allow: cmd => full || isSafeSetup(cmd),
        onFinished: checkJournal(turn.log, turn.fields ?? {}, { phase: 'setup', tree }),
      })
      if (setup === 'skipped' || await reviewedTree(worktree) !== tree) return undefined
      const [proof] = await runChecks({
        folder: worktree, base, checks: [check], full, workers, signal, suiteMinutes, retryUntouchedInPlace: false,
        onFinished: checkJournal(turn.log, turn.fields ?? {}),
      })
      signal.throwIfAborted()
      return proof && await reviewedTree(worktree) === tree ? { ...proof, tree } : undefined
    } finally {
      await removeCheckWorktree(folder, worktree, turn, { base, tree })
      await removeRunTemp(temporary)
    }
  })
}

/** Package scripts can be discovered without perkos.json, so prepare locked npm projects too. */
function prepareMergeChecks(options: Parameters<typeof runWorktreeSetup>[0]): ReturnType<typeof runWorktreeSetup> {
  return runWorktreeSetup({ ...options, implicitNpm: true, reportMode: true })
}

function runMergeCheck<T>(turn: CheckTurn, checks: (slot: CheckSlot) => Promise<T>, reserved?: RunReservedMergeCheck): Promise<T> {
  if (!reserved) return checkLine.run(turn, checks)
  return reserved(slot => {
    try {
      const { slots, cores } = checkLine.status()
      turn.log?.write('info', 'check.started', { ...turn.fields, data: {
        phase: 'merge', kind: 'merge', whenIdle: turn.whenIdle === true, tasksAhead: 0, active: checkLine.running, pending: checkLine.depth,
        waitMs: 0, durationMs: 0, waited: false, startLoad: loadavg()[0], workerCap: slot.workers, slots, processors: cores,
      } })
      turn.ready?.()
    } catch { /* Silent: progress notices must not affect checks. */ }
    turn.signal?.throwIfAborted()
    return checks(slot)
  })
}

interface PeerCheckLine extends CheckExecution {
  command: string
  tree: string
}

export interface PeerMergeProof {
  checks: PeerCheckLine[]
}

interface PeerMergeAnswer {
  name: string
  result: unknown
}

/** Match a linked computer's execution records against the checks on the pinned base. */
export function peerMergeProof(result: unknown, tree: string, checks: Check[]): PeerMergeProof | undefined {
  const lines = field(result, 'checks')
  if (!checks.length || !Array.isArray(lines) || lines.length !== checks.length) return undefined
  if (!checks.every(({ command }, i) => {
    const line: unknown = lines[i]
    return isCheckExecution(line) && field(line, 'tree') === tree && field(line, 'command') === command &&
      (line.executedCommand === command || /^(?: --)? --maxWorkers=\d+(?: --minWorkers=1)?$/.test(
        line.executedCommand.startsWith(command) ? line.executedCommand.slice(command.length) : ''))
  })) return undefined
  return { checks: lines }
}

export function peerMergeNotes(name: string, proof: PeerMergeProof): string[] {
  return proof.checks.map(({ executedCommand, exitCode, testTotals, tree }) =>
    `Ran on ${name} · ${String(redact(executedCommand))} · Exit ${exitCode} · ${testTotals ? String(redact(testTotals)) : 'Test totals unavailable'} · Tree ${tree}`
    .replace(/[\r\n]+/g, ' '))
}

/**
 * Recreate the coordinator's checked tree from this project's own origin and configuration.
 * Return execution lines when every check exited, or a fallback status when the proof is incomplete.
 */
export async function checkPeerMerge(project: Project, task: Task, input: MergeCheckInput, turn: CheckTurn, cache?: CheckCache, runReserved?: RunReservedMergeCheck, progress?: () => void,
  approvedTrainHeads?: (heads: readonly string[]) => string[]): Promise<PeerMergeProof | false | 'checks-failed'> {
  const folder = project.folder!
  const signal = turn.signal!
  const { base, head, heads, tree, full, train } = input
  const candidate = { base, head, tree, scope: 'peer' as const }
  if (train && !heads) return false
  if (heads !== undefined && (!Array.isArray(heads) || heads.length < (train ? 1 : 2) || heads.length > (train ? MERGE_TRAIN_MAX : 10)
    || heads.at(-1) !== head || !heads.every(sha => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))) return false
  const checks = async ({ workers }: CheckSlot): Promise<PeerMergeProof | false | 'checks-failed'> => {
    progress?.()
    // Read approvals before main. A prefix can leave the approval line as soon as its push is verified.
    const approved = train ? approvedTrainHeads?.(heads!) : undefined
    let main = base
    if (train) {
      const remote = await git(folder, ['ls-remote', 'origin', 'HEAD'], undefined, signal)
      main = remote.stdout.split('\t', 1)[0]!
      if (remote.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(main)) return false
    } else if (await fetchMergeBase(folder, task.pushRepo!, args => mergeGithubRequest(() => hostGithub(args), turn), signal) !== base) return false
    const fetch = train ? ['fetch', '--no-tags', 'origin', ...new Set([base, ...heads!, main])] : ['fetch', 'origin', ...(heads ?? [head])]
    if ((await git(folder, fetch, undefined, signal)).code !== 0) return false
    let checkBase = base
    const prefixTrees: string[] = []
    const chain = heads === undefined ? undefined : await mergeChain(folder, base, heads, { signal, onMerged: candidate => {
      // Each task uses the suite from the main it will land on.
      if (train) {
        checkBase = candidate.parent
        prefixTrees.push(candidate.tree)
      }
    } })
    if (heads !== undefined && chain?.tree !== tree) return false
    if (train) {
      if (chain?.heads.length !== heads!.length) return false
      let landed = 0
      if (main !== base) {
        // A check can start after an earlier entry lands. Verify each first-parent step from the original base.
        const history = await git(folder, ['log', '--first-parent', '--format=%T %P', '-n', String(heads!.length), base + '..' + main], undefined, signal)
        const rows = history.stdout.trim().split('\n').reverse()
        if (history.code !== 0 || rows.length >= heads!.length || !rows.every((row, index) => {
          const [tree, parent, merged, ...rest] = row.split(' ')
          return tree === prefixTrees[index] && merged === heads![index] && rest.length === 0 && (index > 0 || parent === base)
        })) return false
        landed = rows.length
      }
      if (approved && !heads!.slice(landed).every(head => approved.includes(head))) return false
    }
    const temporary = await makeMergeTemp('perkos-merge-peer-')
    const run = (args: string[], cwd = temporary) => git(cwd, args, undefined, signal)
    try {
      const checks = await measureMergePhase(turn, 'checkout', candidate, async () => {
        if ((await run(['worktree', 'add', '--detach', temporary, chain?.commit ?? base], folder)).code !== 0) return false
        const configured = await readChecks(temporary, undefined, async name => {
          const result = await run(['show', checkBase + ':' + name])
          return result.code === 0 ? result.stdout : undefined
        })
        if (!configured.length || (!chain && (await run([
          '-c', 'user.name=PerkOS', '-c', 'user.email=merge-check@perkos.invalid', 'merge', '--no-commit', '--no-ff', head,
        ])).code !== 0)) return false
        return configured
      })
      if (!checks) return false
      const matches = async () => {
        const indexed = await run(['write-tree'])
        return indexed.code === 0 && indexed.stdout.trim() === tree && (await run(['diff', '--quiet'])).code === 0
      }
      if (!await matches()) return false
      progress?.()
      const journal = (phase: 'setup' | 'merge') => checkJournal(turn.log, turn.fields ?? {}, { kind: 'merge', phase, tree })
      const lines: PeerCheckLine[] = []
      const onExecution = (check: Check, execution: CheckExecution) => { lines.push({ ...execution, command: check.command, tree }) }
      if (cache && input.reuseLocalProof === true && !heads &&
        await canReuseSetup(temporary, folder, full) &&
        await reuseChecks(temporary, tree, checks, full, cache, { signal, onFinished: journal('merge'), onExecution, checkMinutes: project.checkMinutes })) {
        return await matches() ? { checks: lines } : false
      }
      const setup = await prepareMergeChecks({
        projectRoot: folder, worktreePath: temporary, signal, allow: cmd => full || isSafeSetup(cmd), onFinished: journal('setup'),
      })
      if (setup === 'skipped') return false
      progress?.()
      const finished = journal('merge')
      let unavailable = false
      const results = await runChecks({
        folder: temporary, base: checkBase, checks, full, workers, measureWorkers: true, signal, expectedTree: tree, retryUntouchedInPlace: false,
        cache: heads === undefined ? cache : undefined, fresh: true, proofProducer: heads ? 'group' : 'merge', onExecution,
        checkMinutes: project.checkMinutes, onLine: progress, onFinished: (...args) => {
          progress?.()
          finished(...args)
          const [check, , output, , , outsideTest, metrics] = args
          if (train && check.status === 'failed' && (outsideTest || metrics?.setupError || checkStartupError(output))) unavailable = true
        },
      })
      signal.throwIfAborted()
      if (results.length !== checks.length) return false
      if (unavailable || (train && results.some(check => check.timedOut || check.status === 'skipped'))) return false
      if (lines.length === checks.length && await matches()) return { checks: lines }
      if (!results.every(check => check.status === 'passed')) return 'checks-failed'
      return false
    } finally {
      await removeCheckWorktree(folder, temporary, turn, candidate)
    }
  }
  return runMergeCheck({ ...turn, mergeTrain: train }, checks, runReserved)
}

async function canReuseSetup(worktree: string, projectRoot: string, full: boolean): Promise<boolean> {
  try {
    const setup = await readSetupCommand(worktree, projectRoot)
    if (setup === undefined) return true
    // The root checkout's fallback setup is outside the candidate's tree.
    return (full || isSafeSetup(setup)) && await readSetup(worktree) === setup.trim()
  } catch {
    return false
  }
}

export interface MergeAttempt {
  attempt: number
  head: string | null
  durationMs: number
  outcome: MergeAttemptOutcome
  reason: string | null
  permanent: boolean
  retryAt: number | null
  mergeAttemptId?: string
}

export interface PullRequestMergeResult {
  merged?: boolean
  sha?: string
  message?: string
}

export { MERGE_RESULT_UNCONFIRMED }

export class MergeSubmissionUnconfirmed extends Error {
  constructor(cause?: unknown) { super(MERGE_RESULT_UNCONFIRMED, { cause }) }
}

export interface MergeOptions {
  submitPullRequestMerge?: (baseRef: string, send: () => Promise<PullRequestMergeResult>, train: MergeSubmission['train'], base: string, tree: string) => Promise<PullRequestMergeResult>
  checkSubmissionTarget?: boolean
  peerChecks?: (input: MergeCheckInput, turn: MergeTurn | undefined, ready?: () => void) => Promise<PeerMergeAnswer | false>
  /** Check with a linked worker, or use the builder, before taking the project merge turn. */
  reviewerChecks?: 'builder' | ((input: MergeCheckInput) => Promise<PeerMergeAnswer | 'builder' | 'unavailable'>)
  builderComputer?: string
  /** Check the merged tree before requesting the project merge turn. */
  beforeTurn?: () => void
  /** Wait before dispatching a retry, then check the shared GitHub limit again. */
  beforeGithubRequest?: () => Promise<void> | undefined
  waitForEarlier?: () => boolean
  groupFollowers?: () => string[]
  groupStarted?: (heads: string[]) => void
  groupChecked?: (group: { base: string; heads: string[]; tree: string; passed: boolean; checkComputer?: string; checkNotes?: string[]; testCount?: MergeTestCount }) => void
  sensitivePaths?: readonly string[]
  train?: {
    eligible: (heads: string[], baseName: string) => Promise<string[]>
    advance: (folder: string, repo: string, baseName: string, base: string, commit: string, signal?: AbortSignal) => Promise<'advanced' | 'moved'>
    taskCodes?: (heads: string[]) => string[]
    invalidate?: () => void
    reject: (head: string, cause: string, files?: string[]) => boolean
    parallel?: {
      has: (head: string, frontOnly?: boolean) => boolean
      take: (base: string, head: string) => Promise<MergeTrainCheck & { checkNotes?: string[] }> | undefined
      start: (base: string, candidates: MergeTrainCandidate[], full: boolean) => Promise<(MergeTrainCheck & { checkNotes?: string[] }) | undefined>
      landed: (head: string) => void
    }
  }
  groupProof?: (head: string) => { base: string; heads: string[]; tree: string; note: string; checkComputer?: string; checkNotes?: string[]; testCount?: MergeTestCount } | undefined
  mergeTurn?: MergeTurn
  checkCache?: CheckCache
  mainTestCountDir?: string
  reusedChecks?: (note: string) => void
  mainChecked?: (result: MainCheckResult) => void
  currentProject?: () => Project | undefined
  attemptFinished?: (result: MergeAttempt) => void
  /** Passing project checks for a successful merge, including verified reuse. */
  checksMerged?: (passed: number) => void
  verifiedMain?: (evidence: { repository: string; commit: string; tree: string }) => void
  checkTurn?: CheckTurn
  checkPressure?: () => string | undefined
  /** Wait for an idle check line when resuming a delayed retry. */
  idle?: boolean
  /** Serialize merge attempts while letting other tasks merge during the retry delay. */
  /** `finishOnly`: the checks already passed before the turn, so the turn reserves a check slot only for a recheck. */
  runAttempt?: <T>(run: (turn?: MergeTurn) => Promise<T>, validate: () => void, waiting?: (notice: string) => void, fullTime?: boolean, beforeTake?: (signal: AbortSignal) => Promise<void>, mergeAttemptId?: string, whenIdle?: boolean, finishOnly?: boolean) => Promise<T>
  turnOverruns?: (overruns: MergeTurnOverruns | undefined) => void
  observedBase?: (base: string, baseRef: string) => void
  baseMoved?: (move: MergeBaseMove) => void
  requireBase?: (baseRef: string, base: string) => Promise<void>
  waitingToRetry?: (notice: string) => void
  /** How to wait between tries; tests pass one that does not wait. */
  pause?: (ms: number) => Promise<void>
  /** The most tries of one merge, the first included. */
  attempts?: number
  /** The checks that failed on the merged tree, with what they printed. */
  failed?: (checks: { check: TaskProof; output?: string | undefined; files?: Parameters<CheckFinished>[3] }[]) => void
  /** The failed checks were reproduced on the base commit. */
  failedWithout?: (failure: Omit<NonNullable<Task['checksWithout']>, 'at' | 'since'>) => void
  failedOutsideTest?: (failure: OutsideTestError, notice: string) => void
  /** Failed test files ran without the rest of the suite. */
  filesRetried?: CheckRetried
  /** A try gave way to another: why, and which try it was. */
  retried?: (reason: string, attempt: number) => void
}

/** What a reviewer-approved task says while its owner brings the latest main into it. */
export const CATCH_UP_NOTICE = 'Bringing the latest main into it: it conflicts with main.'
function errorLine(output: string): { line: string; priority: number } | undefined {
  const line = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()
  if (!line || /^[>✓✔]/.test(line)) return
  if (/^(?:FAIL\b|×|✗|\w*Error:|assertion\b|→\s*expected\b)/i.test(line)) return { line, priority: 2 }
  if (/\bpassed(?:\s+(?:\(\d+\)|\d+(?:\.\d+)?m?s))?$/i.test(line) && !/\b\d+ failed\b/.test(line)) return
  return { line, priority: /\b(?:\w*error|failed|fail|fatal|cannot)\b/i.test(line) ? 1 : 0 }
}

function checkStartupError(output: string | undefined): string | undefined {
  const lines = (output ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  if (/^\s*(?:Tests\s+.*\b[1-9]\d* (?:passed|failed)|[✓✔×✗]\s)/mi.test(lines)) return undefined
  return lines.match(/^.*(?:failed to load config from|\bError(?: \[ERR_MODULE_NOT_FOUND\])?:\s*Cannot find (?:package|module) ['"]|\b(?:vitest|jest|tsc): (?:command )?not found).*$/mi)?.[0]?.trim()
}

type MergeComparison = {
  comparison: string
  expected: string | string[]
  actual: string | string[] | null
  reason: string
  commit?: string
  pushOutput?: string[]
}

class MergeBaseMoved extends Error {
  constructor(readonly actualBase: string, readonly details: MergeComparison) { super(details.reason) }
}

class MergeFinalizationFailed extends Error {
  constructor(readonly actualBase: string | null, readonly details: MergeComparison, readonly group?: string[]) {
    super(details.reason)
  }
}

class GroupChecksFailed extends Error {}

class CheckedBaseMoved extends MergeBaseMoved {}
class ResumeTrain extends Error {}
class RecheckTogether extends Error {
  constructor(readonly baseMoved: boolean) {
    super((baseMoved ? 'Main moved. ' : '') + 'Checking together with the approved tasks behind it.')
  }
}

type MergeResult = { outcome: 'merged' | 'already_merged' | 'blocked'; notice: string; recheckMain?: (turn: CheckTurn) => Promise<MainCheckResult> }
type FinishCheckedMerge = (turn?: MergeTurn) => Promise<MergeResult>
export const NOTHING_TO_MERGE = 'Nothing to merge: the branch has no change over main.'
export const MERGE_CHECK_RETRY_STOPPED = 'Merge checks stopped after the automatic retry'
class EmptyMerge extends Error {
  constructor() { super(NOTHING_TO_MERGE) }
}

class MergeChecksNeedIdleRetry extends Error {
  constructor(notice: string, readonly exhaustedNotice?: string) { super(notice) }
}

class MergeChecksOutsideTest extends Error {
  constructor(readonly failure: OutsideTestError, readonly afterUntouchedRetry: boolean) {
    super(CHECKS_OUTSIDE_TEST + ' ' + failure.error + ' in ' + failure.file + ". This is not this task's change.")
  }
}

const MERGE_SETTINGS = ['access', 'review', 'merger', 'mergeAfterApproval', 'mergeTrain', 'mergeSensitivePaths', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes'] as const
const TASK_CHANGED = 'task changed during checks'
const BRANCH_CHANGED = 'task branch changed during checks'

class MergeSettingsChanged extends Error {
  constructor(readonly project: Project, readonly settings: ReadonlyArray<typeof MERGE_SETTINGS[number]>) {
    super(`Project settings changed during merge checks: ${settings.join(', ')}`)
  }
}

function retryTimedOutCheck(checks: TaskProof[], phase: string): void {
  const stopped = checks.find(check => check.timedOut)
  if (stopped) throw new MergeChecksNeedIdleRetry(`${phase}: ${stopped.note} (${stopped.label})`)
}

/** Pauses before asking GitHub again when it declines a merge as out of date while main has not moved. */
const GITHUB_DECLINED_PAUSES_MS = [5_000, 20_000] as const
const GITHUB_MERGED_REF_RETRIES = 3
const GITHUB_MERGED_REF_PAUSE_MS = 2_000

/**
 * Reasons a merge stops that pass by themselves, so the merge is tried again here instead of handed to the person:
 * another merge moved the default branch while the checks ran, GitHub had not yet worked out whether the pull request
 * can merge or had not seen the push, and a check that failed once (a test that fails now and then).
 */
const PASSING: ReadonlyArray<{ match: RegExp; pauseMs: number; once?: true }> = [
  { match: /^default branch changed during checks$/, pauseMs: 0 },
  { match: /^GitHub is still checking whether the pull request can merge$/, pauseMs: 4_000 },
  { match: /^pull request head changed$/, pauseMs: 4_000 },
  { match: /^checks: (?!no project checks|dependency setup)/, pauseMs: 0, once: true },
]

/**
 * Run every merge gate and merge. A stop for a passing reason is tried again within its retry budget.
 * @returns the notice for the task: merged, waiting for the person with the reason, or needing a manual merge.
 */
export async function mergeReviewedTask(folder: string, project: Project, task: Task, review: TaskReview, nodeId: string, github = hostGithub, stillApproved: () => boolean = () => true, acceptedHead?: string, options: MergeOptions = {}): Promise<string> {
  const signal = options.checkTurn?.signal
  const soloKey = (head: string) => JSON.stringify([project.id, project.folder ?? folder, task.pushRepo, head])
  for (const [key, expires] of soloAfterGroupFailure) {
    if (expires <= Date.now()) soloAfterGroupFailure.delete(key)
  }
  const mustMergeAlone = (head: string) => soloAfterGroupFailure.has(soloKey(head))
  const pause = options.pause ?? ((ms: number) => new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  }))
  let limit = options.attempts ?? 3
  let consecutiveBaseMoves = 0
  let previousGroupFailure: string | undefined
  let checksTried = false
  let groupChecksFailed = false
  let idleRetry = options.idle === true
  const untouchedRetries = new Map<string, 'scheduled' | 'started'>()
  const failedChecks = new Map<string, string[]>()
  const checkNotes = new Set<string>()
  // A retry of the merged tree can reuse the comparison against the same base and checks.
  const compared = new Set<string>()
  let retryingBaseMove = isMergeBaseMoved(task.reviewNotice) || task.reviewNotice === MERGE_BASE_MOVED
    || task.mergeRequest?.reason === MERGE_BASE_MOVED
  let settingsRerun = false
  let recheckedMain = false
  let retriedTogether = false
  let branch: { head: string; diff: string } | undefined
  const validate = () => {
    signal?.throwIfAborted()
    if (!stillApproved()) throw new Error(TASK_CHANGED)
    if (!options.currentProject) return
    const current = options.currentProject()
    if (!current || current.folder !== project.folder) throw new Error('The project folder changed during merge checks')
    if (acceptedHead && current.merger?.nodeId !== nodeId) throw new Error('The selected merger computer changed during merge checks')
    const changed = MERGE_SETTINGS.filter(key => JSON.stringify(current[key]) !== JSON.stringify(project[key]))
    if (changed.length) throw new MergeSettingsChanged(current, changed)
  }
  const previousNotice = acceptedHead ? task.mergeRequest?.reason : task.reviewNotice
  let overruns = acceptedHead ? task.mergeRequest?.mergeTurnOverruns : task.mergeTurnOverruns
  const checkMinutes = project.checkMinutes ?? DEFAULT_CHECK_MINUTES
  if (overruns && (overruns.head !== (acceptedHead ?? task.approvedHead) || overruns.count >= MERGE_TURN_OVERRUN_LIMIT
    || overruns.checkMinutes !== checkMinutes)) overruns = undefined
  let fullTime = overruns !== undefined || isMergeTurnOverrun(previousNotice)
  const saveOverruns = (value: MergeTurnOverruns | undefined) => {
    overruns = value
    fullTime = value !== undefined
    options.turnOverruns?.(value)
  }
  let attempt = 1
  for (;;) {
    const mergeAttemptId = options.checkTurn?.log && randomUUID()
    const attemptFields = { ...(options.checkTurn?.fields ?? mergeJournal(task)), mergeAttemptId }
    const telemetry = { log: options.checkTurn?.log, fields: attemptFields }
    const approvalAt = task.mergeApproval?.at ?? review.finishedAt
    let base: string | undefined
    let baseRef: string | undefined
    const reportBaseMove = (error: MergeBaseMoved) => {
      if (base && baseRef) options.baseMoved?.({ baseRef, previousBase: base, observedBase: error.actualBase })
    }
    const logBaseComparison = (error: MergeBaseMoved | MergeFinalizationFailed) => {
      telemetry.log?.write('info', 'merge.base_moved', {
        ...attemptFields, data: { attempt, base, actualBase: error.actualBase, ...error.details },
      })
    }
    const startedAt = performance.now()
    let head = acceptedHead ?? task.approvedHead ?? null
    const finished = (outcome: MergeAttempt['outcome'], reason: string | null, retryMs?: number,
      retryAt = retryMs === undefined ? null : Date.now() + retryMs): void => {
      options.attemptFinished?.({
        attempt, head, ...(mergeAttemptId ? { mergeAttemptId } : {}), durationMs: Math.round(performance.now() - startedAt), outcome, reason,
        permanent: outcome === 'blocked' && retryAt === null && reason !== CATCH_UP_NOTICE && !MERGE_CHECK_TIMEOUT.test(reason ?? ''),
        retryAt,
      })
    }
    let result: MergeResult
    try {
      const validateInWindow = () => {
        validate()
        const limited = githubMergeLimit(telemetry)
        if (limited) throw limited
      }
      const limited = githubMergeLimit(telemetry)
      if (limited) validateInWindow()
      const mergeGithub: typeof hostGithub = async (...args) => {
        const wait = options.beforeGithubRequest?.()
        if (wait !== undefined) await wait
        return mergeGithubRequest(() => github(...args), telemetry)
      }
      const run = (turn?: MergeTurn, precheck = false, recheck = false) => {
        const attemptOptions = {
          ...options,
          pause,
          groupFollowers: project.mergeTrain !== false && options.beforeTurn && options.runAttempt && options.groupFollowers && !groupChecksFailed && (precheck || !retriedTogether)
            ? () => {
                if (head && mustMergeAlone(head)) return []
                const followers = options.groupFollowers!()
                const firstSolo = followers.findIndex(mustMergeAlone)
                return firstSolo === -1 ? followers : followers.slice(0, firstSolo)
              } : undefined,
          groupProof: groupChecksFailed || project.mergeTrain === false ? undefined : (sha: string) => {
            const proof = options.groupProof?.(sha)
            return proof?.heads.some(mustMergeAlone) ? undefined : proof
          },
          mergeTurn: turn,
          recheckedMain,
          failedChecks,
          untouchedRetries,
          checkNotes,
          observedBase: (sha: string, ref: string) => { base = sha; baseRef = ref },
          checkTurn: options.checkTurn || turn ? {
            code: task.code ?? task.id, ...options.checkTurn, fields: attemptFields,
            signal: turn?.signal ?? signal,
            ...(retryingBaseMove || recheck ? { waiting: undefined, ready: undefined } : {}),
          } : undefined,
        }
        const validateAttempt = () => {
          turn?.assertHeld()
          validateInWindow()
        }
        return mergeOnce(folder, project, task, review, nodeId, mergeGithub, validateAttempt, acceptedHead, attemptOptions, idleRetry, compared, settingsRerun || recheck, precheck, recheck, observed => {
          head = observed
          if (branch && observed !== branch.head) throw new Error(BRANCH_CHANGED)
        }, (localHead, diff) => {
          if (branch && (localHead !== branch.head || diff !== branch.diff)) throw new Error(BRANCH_CHANGED)
          branch ??= { head: localHead, diff }
        })
      }
      const finishInTurn = async (turn?: MergeTurn, checked?: FinishCheckedMerge, train = false): Promise<MergeResult> => {
        if (checked) {
          try {
            return await checked(turn)
          } catch (error) {
            if (!(error instanceof CheckedBaseMoved)) throw error
            if (train || options.reviewerChecks) throw error
            logBaseComparison(error)
            reportBaseMove(error)
            options.train?.invalidate?.()
            recheckedMain = true
          }
        }
        const finished = await run(turn, false, checked !== undefined)
        if ('finish' in finished) throw new Error('Merge completion requires its project turn.')
        return finished
      }
      const runInTurn: NonNullable<MergeOptions['runAttempt']> = async (run, validate, waiting, fullTime, beforeTake, _id, _idle, finishOnly) => {
        const finishWait = mergePhase(telemetry, 'project-queue', { base, head: head ?? undefined, approvalAt })
        let entered = false
        try {
          return await options.runAttempt!(turn => {
            entered = true
            finishWait()
            return run(turn)
          }, validate, waiting, fullTime, beforeTake, mergeAttemptId, idleRetry, finishOnly)
        } finally {
          if (!entered) finishWait(signal?.aborted ? 'stopped' : 'failed')
        }
      }
      const earlier = options.waitForEarlier?.()
      const parallel = project.mergeTrain !== false ? options.train?.parallel : undefined
      const waitingOnTrain = earlier && head && parallel?.has(head)
      // A follower may have entered the approval queue before its prefix was staged.
      const resumeTrain = async () => {
        if (options.beforeTurn && head && parallel?.has(head, true)) throw new ResumeTrain()
      }
      if (options.beforeTurn && options.runAttempt && !waitingOnTrain && (options.reviewerChecks || !earlier)) {
        validateInWindow()
        options.beforeTurn()
        const checked = await run(undefined, true)
        if ('finish' in checked) {
          const beforeTake = checked.train ? checked.beforeTake : async (signal: AbortSignal) => {
            await resumeTrain()
            await checked.beforeTake(signal)
          }
          result = await runInTurn(turn => finishInTurn(turn, checked.finish, checked.train), validateInWindow, options.waitingToRetry, fullTime, beforeTake, undefined, undefined, true)
        } else result = checked
      } else {
        result = await (options.runAttempt ? runInTurn(finishInTurn, validateInWindow, options.waitingToRetry, fullTime, resumeTrain) : finishInTurn())
      }
      saveOverruns(undefined)
    } catch (error) {
      if (error instanceof EmptyMerge) {
        finished('blocked', NOTHING_TO_MERGE)
        return NOTHING_TO_MERGE
      }
      if (signal?.aborted) {
        finished('stopped', 'Merge stopped by the person.')
        return 'Merge stopped by the person.'
      }
      if (error instanceof GithubMergeLimited) {
        finished('stopped', error.message, undefined, error.retryAt)
        return error.message
      }
      if (error instanceof ResumeTrain) continue
      const reason = error instanceof Error ? error.message : String(error)
      // A held turn that gave way counts like an overrun, so repeated deferrals end with a notice too.
      if ((error instanceof MergeTurnOverrun || (error instanceof MergeTurnDeferred && error.held)) && head) {
        const previous = overruns?.head === head && (!base || !overruns.base || overruns.base === base) ? overruns : undefined
        const count = (previous?.count ?? 0) + 1
        saveOverruns({ nodeId, head, base: base ?? previous?.base, count, checkMinutes: project.checkMinutes ?? DEFAULT_CHECK_MINUTES })
        if (count >= MERGE_TURN_OVERRUN_LIMIT) {
          const notice = error.stoppedNotice()
          finished('blocked', notice)
          return notice
        }
      }
      if (error instanceof MergeTurnWaitExpired) {
        options.turnOverruns?.(overruns)
        finished('stopped', reason, MERGE_TURN_RETRY_MS)
        return reason
      }
      saveOverruns(undefined)
      const previousFailure = previousGroupFailure
      previousGroupFailure = undefined
      if (error instanceof MergeBaseMoved) {
        options.train?.invalidate?.()
        recheckedMain = true
        consecutiveBaseMoves += 1
        logBaseComparison(error)
        if (consecutiveBaseMoves === 5) {
          finished('blocked', MERGE_BASE_MOVED_STOP)
          return MERGE_BASE_MOVED_BLOCK
        }
        finished('blocked', MERGE_BASE_MOVED, 0)
        reportBaseMove(error)
        options.waitingToRetry?.(MERGE_BASE_MOVED)
        retryingBaseMove = true
        attempt += 1
        limit += 1 // A host merge race has its own retry budget.
        continue
      }
      consecutiveBaseMoves = 0
      if (error instanceof MergeFinalizationFailed) {
        logBaseComparison(error)
        if (error.group && error.actualBase !== null && error.actualBase === base) {
          options.train?.invalidate?.()
          const { comparison, expected, actual } = error.details
          // Not the reason: git's remote line can carry request ids or times, so two equal failures would differ.
          const failure = JSON.stringify([base, error.group, comparison, expected, actual])
          const fallback = failure === previousFailure
          if (fallback || attempt < limit) {
            previousGroupFailure = failure
            groupChecksFailed ||= fallback
            const notice = reason + (fallback ? ' Merging the approved tasks one at a time.' : ' Checking the group again.')
            finished('blocked', reason, 0)
            options.waitingToRetry?.(notice)
            options.retried?.(notice, attempt)
            attempt += 1
            if (fallback) {
              const expires = Date.now() + MERGE_GROUP_AGE_MS
              for (const member of error.group) soloAfterGroupFailure.set(soloKey(member), expires)
              limit += 1
            }
            continue
          }
        }
      }
      if (error instanceof RecheckTogether) {
        retriedTogether = true
        retryingBaseMove ||= error.baseMoved
        const notice = error.baseMoved ? MERGE_BASE_MOVED : reason
        finished('blocked', notice, 0)
        options.waitingToRetry?.(notice)
        options.retried?.(reason, attempt)
        attempt += 1
        limit += 1
        continue
      }
      if (error instanceof GroupChecksFailed) {
        groupChecksFailed = true
        finished('blocked', reason, 0)
        options.retried?.(reason, attempt)
        attempt += 1
        limit += 1
        continue
      }
      if (error instanceof MergeSettingsChanged) {
        // Keep the approval and retry budget, but discard comparisons made with the old settings.
        finished('blocked', reason, 0)
        const { log, fields = mergeJournal(task) } = options.checkTurn ?? {}
        log?.write('info', 'merge.retried', { ...fields, msg: reason, data: { attempt, settings: error.settings } })
        project = error.project
        options.train?.invalidate?.()
        settingsRerun = true
        compared.clear()
        continue
      }
      if (error instanceof MergeChecksNeedIdleRetry) {
        if (!stillApproved()) {
          finished('blocked', TASK_CHANGED)
          return `Waiting for you: ${TASK_CHANGED}`
        }
        if (attempt >= limit || (idleRetry && !error.exhaustedNotice)) {
          const notice = error.exhaustedNotice ?? reason
          finished('blocked', notice)
          return notice
        }
        idleRetry = true
        checksTried = true
        finished('blocked', reason, 10 * 60_000)
        options.waitingToRetry?.(`${reason}. Retrying in 10 minutes.`)
        options.retried?.(reason, attempt)
        await pause(10 * 60_000)
        if (signal?.aborted) {
          finished('stopped', 'Merge stopped by the person.')
          return 'Merge stopped by the person.'
        }
        if (!stillApproved()) return `Waiting for you: ${TASK_CHANGED}`
        attempt += 1
        continue
      }
      if (error instanceof MergeChecksOutsideTest) {
        if (!stillApproved()) {
          finished('blocked', TASK_CHANGED)
          return 'Waiting for you: ' + TASK_CHANGED
        }
        if (checksTried || error.afterUntouchedRetry || attempt >= limit) {
          options.failedOutsideTest?.(error.failure, reason)
          finished('blocked', reason)
          return reason
        }
        checksTried = true
        finished('blocked', reason, 0)
        options.waitingToRetry?.(reason)
        options.retried?.(reason, attempt)
        attempt += 1
        continue
      }
      const passing = PASSING.find(each => each.match.test(reason))
      if (passing === undefined || attempt >= limit || (passing.once === true && checksTried)) {
        finished('blocked', reason)
        return reason.startsWith('Needs a manual merge on GitHub:') || reason === CATCH_UP_NOTICE ? reason : `Waiting for you: ${reason}`
      }
      if (passing.once === true) checksTried = true
      finished('blocked', reason, passing.pauseMs)
      options.retried?.(reason, attempt)
      if (passing.pauseMs > 0) await pause(passing.pauseMs)
      if (signal?.aborted) return 'Merge stopped by the person.'
      attempt += 1
      continue
    }
    if (head && result.outcome !== 'blocked') soloAfterGroupFailure.delete(soloKey(head))
    finished(result.outcome, result.outcome === 'blocked' ? result.notice : null)
    if (result.recheckMain) {
      const mainCheck = await result.recheckMain({ code: task.code ?? task.id, log: telemetry.log, fields: attemptFields, signal })
      options.mainChecked?.(mainCheck)
    }
    return result.notice
  }
}

/** One try of the merge, including any comparison against the base. */
async function mergeOnce(folder: string, project: Project, task: Task, review: TaskReview, nodeId: string, github: typeof hostGithub, validate: () => void, acceptedHead: string | undefined, options: MergeOptions & {
  recheckedMain: boolean; failedChecks: Map<string, string[]>; untouchedRetries: Map<string, 'scheduled' | 'started'>; checkNotes: Set<string>
}, whenIdle: boolean, compared: Set<string>, settingsRerun: boolean, precheck: boolean, recheck: boolean, observedHead: (head: string) => void, validateBranch: (head: string, diff: string) => void): Promise<MergeResult | { finish: FinishCheckedMerge; beforeTake: (signal: AbortSignal) => Promise<void>; train: boolean }> {
  const wait = (gate: string): never => { throw new Error(gate) }
  const manual = (reason: string): never => wait(`Needs a manual merge on GitHub: ${reason}`)
  // A conflict the owner resolves by bringing the latest main in is a gate of its own; the person's Merge card keeps the old line.
  const conflict = (reason: string): never => acceptedHead ? manual(reason) : wait(CATCH_UP_NOTICE)
  const signal = options.checkTurn?.signal
  const runGit = async (cwd: string, args: string[], activeSignal = signal) => {
    activeSignal?.throwIfAborted()
    const read = args[0] === 'rev-parse' ? gitFresh : git
    const result = await read(cwd, args, undefined, activeSignal)
    activeSignal?.throwIfAborted()
    return result
  }
  const command = async (args: string[], cwd = folder, trim = true, activeSignal = signal): Promise<string> => {
    const result = await runGit(cwd, args, activeSignal)
    if (result.code !== 0) wait(`${args[0]}: ${result.stderr.split('\n')[0]}`)
    return trim ? result.stdout.trim() : result.stdout
  }
  let temporary: string | undefined
  let lease: CheckWorktreeLease | undefined
  let retainWorktree = false
  const discard = async (lease: CheckWorktreeLease) => {
    await removeMergeTemp(lease.path, options.checkTurn?.log, options.checkTurn?.fields, () => warmChecks.unregister(lease))
  }
  let baseWorktree: string | undefined
  const candidate: Candidate = { scope: 'solo', approvalAt: task.mergeApproval?.at ?? review.finishedAt }
  const comparisonCandidate: Candidate = { scope: 'comparison' }
  const finishPreflight = mergePhase(options.checkTurn, 'preflight', candidate)
  let checkoutStarted = false
  try {
    options.checkTurn?.signal?.throwIfAborted()
    if (!acceptedHead && task.ownerNode !== nodeId) wait('only the owner computer may merge')
    if ((!acceptedHead && review.state !== 'approved') || review.finishedAt === undefined) wait('reviewer approval missing')
    if (!acceptedHead && project.review !== 'reviewer') wait('person review required')
    if (!acceptedHead && task.reviewDiffCut) wait('diff too large for the reviewer')
    if (!acceptedHead && review.agentId === task.agentId) wait('reviewer is the author')
    if (!task.pushRepo || !task.branch || !task.pr) wait('no GitHub destination')
    const repo = task.pushRepo!
    const prRoute = `repos/${repo}/pulls/${task.pr!.split('/').pop()}`
    const pr = JSON.parse(await github(['api', prRoute]))
    if (pr.number !== Number(task.pr!.split('/').pop()) || pr.head.ref !== task.branch || pr.head.repo.full_name.toLowerCase() !== repo.toLowerCase() || pr.base.repo.full_name.toLowerCase() !== repo.toLowerCase()) wait('pull request identity changed')
    candidate.head = pr.head.sha
    observedHead(pr.head.sha)
    if (pr.state === 'closed' && pr.merged === true) {
      finishPreflight()
      return { outcome: 'already_merged', notice: 'Already merged' }
    }
    if (pr.state !== 'open') wait('pull request identity changed')
    if (acceptedHead && task.approvedHead !== acceptedHead) wait('The pull request changed after you approved it. Review it again.')
    if (acceptedHead && pr.head.sha !== acceptedHead) wait('The pull request changed after you looked at it')
    if (pr.base.sha && pr.head.sha === pr.base.sha) throw new EmptyMerge()
    const inspectTrainConflict = pr.mergeable === false && options.train && !options.train.parallel && options.groupFollowers?.().length
    if (pr.mergeable === false && !inspectTrainConflict) conflict('the pull request has conflicts with the default branch')
    if (acceptedHead && pr.mergeable !== true && !inspectTrainConflict) wait('GitHub is still checking whether the pull request can merge')
    if (acceptedHead) await requireGithubChecks(repo, pr.head.sha, github)
    await command(['fetch', 'origin'])
    const repository = JSON.parse(await github(['api', 'repos/' + repo]))
    const baseName = String(repository.default_branch)
    if (pr.base.ref !== baseName) wait('pull request does not target the default branch')
    const base = await command(['rev-parse', remoteBranch(baseName)])
    candidate.base = base
    options.observedBase?.(base, baseName)
    await options.requireBase?.(baseName, base)
    const checkBranch = async (activeSignal = signal) => {
      // A tracked edit can be staged before the commit changes HEAD.
      const diffArgs = ['--no-color', '--binary', 'HEAD']
      const tracked = await command(['diff', ...diffArgs], folder, false, activeSignal)
      const staged = await command(['diff', '--cached', ...diffArgs], folder, false, activeSignal)
      const head = await command(['rev-parse', 'HEAD'], folder, true, activeSignal)
      validateBranch(head, createHash('sha256').update(JSON.stringify([tracked, staged])).digest('hex'))
      return head
    }
    const head = await checkBranch()
    if (head !== pr.head.sha) wait('pull request head changed')
    if (head === base) throw new EmptyMerge()
    const headTree = await command(['rev-parse', head + '^{tree}'])
    const validateChecks = async (activeSignal = signal) => {
      await checkBranch(activeSignal)
      validate()
    }
    if (!acceptedHead && (!task.reviewTree || task.reviewTree !== headTree)) wait('changed after review')
    const ancestor = await command(['merge-base', base, head])
    const reviewDiff = await runGit(folder, ['diff', ancestor, head])
    if (reviewDiff.code !== 0) wait('could not read the reviewed diff')
    const mergeMaxDiff = project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF
    const diffLength = diffCharacters(reviewDiff.stdout)
    const reviewedInParts = typeof review.id === 'string' && review.part?.group === review.id
      && Array.isArray(review.parts) && review.parts.length > 0 && review.parts.length === review.part?.total
      && review.parts.every(part => part?.state === 'approved')
    if (!acceptedHead && review.part && !reviewedInParts) wait('multipart review approval incomplete')
    if (!acceptedHead && !reviewedInParts) {
      const evidence = coverage(review)
      if (evidence === 'legacy') {
        // Oplog records are untrusted; out-of-range budgets retain the legacy limit.
        const requested = review.diffLimit
        const reviewerBudget = typeof requested === 'number' && Number.isInteger(requested) && requested > 0 && requested <= MAX_MERGE_MAX_DIFF
          ? requested : REVIEW_DIFF_LIMIT
        if (diffLength > reviewerBudget) wait('diff too large for the reviewer')
      } else if (evidence === 'unproved') {
        wait(`the reviewer did not confirm reading the whole diff (${review.read?.chars ?? 0} of ${review.covers?.chars ?? 0} characters)`)
      } else if (review.covers) {
        const covered = review.covers.chars
        if (diffLength > covered + Math.max(2_000, covered * 0.02)) {
          wait(`the change is larger than what the reviewer read (${diffLength} of ${covered} characters)`)
        }
      }
    }
    if (!acceptedHead && diffLength > mergeMaxDiff) wait(`the diff has ${diffLength} characters, over the ${mergeMaxDiff}-character limit for automatic merge`)
    const paths = (await command(['diff', '--no-renames', '--name-only', '-z', ancestor, head])).split('\0').filter(Boolean)
    const readBlob = (ref: string, path: string) => readSensitiveBlob(folder, ref, path, signal)
    const sensitive = await blockedSensitivePath(project, paths, readBlob, base, head, options.sensitivePaths)
    if (sensitive !== undefined) manual('changes ' + sensitive + ' (a sensitive path)')
    const readTestDiff = (args: string[], trim?: boolean) => command(args, folder, trim)
    const reduction = await testReduction(ancestor, head, readTestDiff)
    if (reduction) wait(TEST_REDUCTION_NOTICE + reduction)
    const stats = await command(['diff', '--numstat', ancestor, head])
    const { lines, binary } = countNumstat(stats)
    if (binary) manual('the size of a binary change cannot be counted')
    if (lines > (project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES)) manual(`${lines} changed lines, over the ${project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES}-line limit`)
    const diff = await command(['diff', '--unified=0', ancestor, head])
    if (looksSecret(diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n'))) wait('secret scan: added lines contain a possible secret')
    const checksAt = (ref: string) => readChecks(folder, undefined, async name => {
      const result = await runGit(folder, ['show', ref + ':' + name])
      return result.code === 0 ? result.stdout : undefined
    })
    const checksToRun = await checksAt(base)
    if (checksToRun.length === 0) wait('checks: no project checks configured')
    const { log, fields = mergeJournal(task) } = options.checkTurn ?? {}
    const full = project.access === 'full'
    const projectRoot = project.folder ?? folder
    finishPreflight()
    checkoutStarted = true
    const checkout = await measureMergePhase(options.checkTurn, 'checkout', candidate, async () => {
      if (!inspectTrainConflict) lease = await warmChecks.take(folder, project.id, projectRoot, full, base, head, discard, signal)
      candidate.worktreeReused = lease !== undefined
      if (lease) temporary = lease.path
      else {
        // No prune here: the project's other task checkouts share its registry, and a record on an unplugged
        // work-folder disk must survive. The temporary path is new each time; housekeeping clears stale records.
        temporary = await makeMergeTemp('perkos-merge-', true)
        await command(['worktree', 'add', '--detach', temporary, base])
      }
      const merged = await runGit(temporary, ['merge', '--no-commit', '--no-ff', head])
      if (merged.code !== 0) {
        const files = (await command(['diff', '--name-only', '--diff-filter=U', '-z'], temporary)).split('\0').filter(Boolean)
        if (inspectTrainConflict && files.length) return { files }
        conflict('conflicts with the default branch' + (files.length ? ' in ' + files.join(', ') : ''))
      }
      if (inspectTrainConflict) conflict('the pull request has conflicts with the default branch')
      return { tree: candidate.tree = await command(['write-tree'], temporary) }
    })
    if (checkout.files) return { outcome: 'blocked', notice: 'Merge train conflict in ' + checkout.files.join(', ') }
    const { tree } = checkout
    const failurePrefix = `Merge checks failed on tree ${tree}: `
    const configuration = checkConfiguration(checksToRun, full, project.checkMinutes)
    const checkKey = `${tree}:${configuration}`
    const retryPrefix = `Merge checks failed on tree ${tree} (checks ${configuration}): `
    const priorNotes = acceptedHead ? task.mergeRequest?.mergeCheckReuse : task.mergeCheckReuse
    // The board can resume a delayed retry in a separate call. The saved note binds it to the same tree and checks.
    const notes = whenIdle ? priorNotes?.split('\n') ?? [] : []
    const savedRetry = notes.find(note => note.startsWith(retryPrefix))
    const legacyFailure = notes.find(note => note.startsWith(failurePrefix))
    const retryingUntouched = options.untouchedRetries.has(checkKey) || savedRetry !== undefined
    const previouslyFailed = options.failedChecks.get(checkKey) ??
      (savedRetry ? [savedRetry.slice(retryPrefix.length)] : legacyFailure ? [legacyFailure.slice(failurePrefix.length)] : undefined)
    const baseTree = await command(['rev-parse', base + '^{tree}'])
    if (tree === baseTree) throw new EmptyMerge()
    if (base !== ancestor && tree !== headTree) {
      const reduction = await testReduction(base, tree, readTestDiff)
      if (reduction) wait(TEST_REDUCTION_NOTICE + reduction)
    }
    const progress = options.mergeTurn?.progress
    progress?.('Waiting for merge check preparation.')
    const onFinished = checkJournal(log, fields, { kind: 'merge', tree })
    const failures = new Map<TaskProof, { output: string | undefined; files: Parameters<CheckFinished>[3]; outsideTest?: OutsideTestError; firstError?: string; setupError?: string }>()
    const hostBase = async (activeSignal = signal): Promise<string> => {
      const request = github(['api', 'repos/' + repo + '/git/ref/heads/' + baseName])
      const result = JSON.parse(await (activeSignal ? untilStopped(request, activeSignal) : request))
      if (typeof result.object?.sha !== 'string' || !result.object.sha) throw new Error('Could not read the current default branch.')
      return result.object.sha
    }
    const tryHostBase = (activeSignal: AbortSignal | undefined) => hostBase(activeSignal).catch(error => {
      if (error instanceof GithubMergeLimited) throw error
      return null
    })
    const baseComparison = (comparison: string, actual: string): MergeComparison => ({
      comparison, expected: base, actual, reason: 'The live default branch differs from the checked base.',
    })
    // A failed final step is "main moved" only when main's own tip differs from the checked base.
    const failedComparison = async ({ actual, ...failure }: Omit<MergeComparison, 'actual'> & { actual?: MergeComparison['actual'] },
      group: string[] | undefined, activeSignal = signal): Promise<never> => {
      // Silent: If the live ref lookup fails, report the original failure with the current base unknown.
      const current = await tryHostBase(activeSignal)
      activeSignal?.throwIfAborted()
      const details = { ...failure, actual: actual === undefined ? current : actual }
      if (current !== null && current !== base) throw new MergeBaseMoved(current, details)
      throw new MergeFinalizationFailed(current, details, group)
    }
    let builderNote = options.builderComputer ? `Merge checks ran on the builder's computer (${options.builderComputer}).` : ''
    let checkNote = ''
    let computerNote = ''
    const reportChecks = (note: string, includeBaseMove = true) => {
      checkNote = [includeBaseMove && options.recheckedMain ? 'Merge checks ran again because main moved.' : '', note].filter(Boolean).join('\n')
      options.reusedChecks?.([computerNote, checkNote, ...options.checkNotes].filter(Boolean).join('\n'))
    }
    const requiredPeerChecks = typeof options.reviewerChecks === 'function' ? options.reviewerChecks : undefined
    const runLinkedChecks = async (checkedTree: string, heads?: string[], required = true) => {
      if (required ? !requiredPeerChecks : !options.peerChecks) return undefined
      const input: MergeCheckInput = { base, head: heads?.at(-1) ?? head, tree: checkedTree, full,
        ...(heads && { heads }), ...(fields.mergeAttemptId && { mergeAttemptId: fields.mergeAttemptId }),
        ...(!required && !heads && !settingsRerun && !previouslyFailed && { reuseLocalProof: true }) }
      const answer = required ? await requiredPeerChecks?.(input)
        : await options.peerChecks?.(input, options.mergeTurn, options.checkTurn?.ready)
      await validateChecks()
      const proof = answer && typeof answer === 'object' && peerMergeProof(answer.result, checkedTree, checksToRun)
      if (!answer || typeof answer !== 'object' || (!proof && answer.result !== 'checks-failed' && answer.result !== 'failed')) {
        if (answer === 'unavailable' || (required && answer && typeof answer === 'object')) {
          builderNote = "No linked computer could run the merge checks; they ran on the builder's computer."
        }
        return undefined
      }
      const checkNotes = proof ? peerMergeNotes(answer.name, proof) : []
      checkNotes.forEach(note => options.checkNotes.add(note))
      const passed = !!proof && proof.checks.every(line => line.exitCode === 0)
      if (proof && !passed) options.failedChecks.set(`${checkedTree}:${configuration}`, checksToRun.filter((_, i) => proof.checks[i]!.exitCode !== 0).map(check => check.label))
      computerNote = passed ? `Merge checks ran on ${answer.name}.` : `Merge checks failed on ${answer.name}.`
      reportChecks('')
      if (required && !passed) {
        const current = await hostBase()
        if (current !== base) throw new MergeBaseMoved(current, baseComparison('base after failed checks', current))
      }
      return { name: answer.name, passed, checkNotes, testCount: passed ? mergeTestCount(checksToRun, proof.checks) : undefined }
    }
    await validateChecks()
    let groupPassed = false
    let groupCount: MergeTestCount | undefined
    let groupTree: string | undefined
    let checkedTrain: MergeTrainCandidate | undefined
    let trainFailure: string | undefined
    let testedHeads: string[] | undefined
    let checkedGroupHeads: string[] | undefined
    let reusedTrainProof: { base: string; heads: string[] } | undefined
    const parallel = project.mergeTrain !== false ? options.train?.parallel : undefined
    const pending = precheck && !previouslyFailed ? parallel?.take(base, head) : undefined
    const record = pending || previouslyFailed ? undefined : options.groupProof?.(head)
    const validateTrain = async (heads: string[], activeSignal = signal) => {
      if (!options.train) return
      const remaining = heads.slice(1)
      const live = JSON.parse(await github(['api', prRoute]))
      if (live.state !== 'open' || live.head?.sha !== head || live.head.ref !== task.branch || live.base?.ref !== baseName) {
        options.train.invalidate?.()
        wait(BRANCH_CHANGED)
      }
      const eligible = await options.train.eligible(remaining, baseName)
      if (remaining.length !== eligible.length || remaining.some((member, index) => member !== eligible[index])) {
        await failedComparison({ comparison: 'train eligibility', expected: remaining, actual: eligible,
          reason: 'An approved task left the merge train.' }, heads, activeSignal)
      }
      const current = await hostBase(activeSignal)
      if (current !== base) throw new MergeBaseMoved(current, baseComparison('train base', current))
      await validateChecks(activeSignal)
    }
    const followsCheckedPrefix = async (original: string, heads: string[]) => {
      if (heads.length === 0) return base === original
      const rows = (await command(['rev-list', '--first-parent', '--parents', '--max-count=' + heads.length, base])).split('\n')
      if (rows.length !== heads.length) return false
      return rows.every((row, index) => {
        const [, parent, merged, ...rest] = row.split(' ')
        const position = heads.length - index - 1
        return merged === heads[position] && rest.length === 0 && (position !== 0 || parent === original)
      })
    }
    if (record?.base && (!requiredPeerChecks || record.checkNotes?.length)
      && await followsCheckedPrefix(record.base, record.heads.slice(0, record.heads.indexOf(head)))
      && (record.base === base || checkConfiguration(await checksAt(record.base), full, project.checkMinutes) === configuration)
      && await groupCovers(folder, record, base, head, signal)) {
      const remaining = record.heads.slice(record.heads.indexOf(head))
      if (!options.train || (await options.train.eligible(remaining.slice(1), baseName)).length === remaining.length - 1) {
        testedHeads = remaining
        await validateTrain(remaining)
        groupPassed = true
        groupCount = record.testCount
        groupTree = record.tree
        checkedGroupHeads = remaining
        reusedTrainProof = record
      }
    }
    if (groupPassed && record) {
      mergePhase(options.checkTurn, 'proof', { ...candidate, tree: record.tree, proofSource: 'group' })()
      computerNote = record.checkComputer ? `Merge checks ran on ${record.checkComputer}.` : builderNote
      record.checkNotes?.forEach(note => options.checkNotes.add(note))
      reportChecks(record.note, false)
      log?.write('info', 'merge.group_reused', { ...fields, data: { tree: record.tree, heads: record.heads.length } })
    } else {
      reportChecks('')
    }
    if (pending) await checkTrain(pending)
    const followers = !pending && !groupPassed && !previouslyFailed && (precheck || options.mergeTurn) ? options.groupFollowers?.() : undefined
    if (!previouslyFailed && !precheck && options.mergeTurn && (followers?.length || parallel?.has(head))) throw new RecheckTogether(recheck)
    if (recheck && !groupPassed) options.waitingToRetry?.(MERGE_BASE_MOVED)
    const candidates: string[] = []
    if (followers?.length && (!parallel || precheck)) {
      const eligible = options.train ? await options.train.eligible(followers, baseName) : followers
      for (const follower of eligible) {
        if ((await runGit(folder, ['cat-file', '-e', follower + '^{commit}'])).code !== 0) {
          const fetched = await runGit(folder, ['fetch', 'origin', follower])
          if (fetched.code !== 0) break
        }
        const start = await command(['merge-base', base, follower])
        if (await testReduction(start, follower, readTestDiff)) break
        if (!options.train) {
          candidates.push(follower)
          continue
        }
        const files = (await command(['diff', '--no-renames', '--name-only', '-z', start, follower])).split('\0').filter(Boolean)
        const change = await runGit(folder, ['diff', '--unified=0', start, follower])
        const size = countNumstat(await command(['diff', '--numstat', start, follower]))
        if (size.binary || size.lines > (project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES)
          || change.code !== 0 || diffCharacters(change.stdout) > (project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF)
          || looksSecret(change.stdout.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).join('\n'))
          || await blockedSensitivePath(project, files, readBlob, base, follower) !== undefined) break
        candidates.push(follower)
      }
    }
    if (parallel && candidates.length) {
      const prefixes: MergeTrainCandidate[] = []
      const ordered = [head, ...candidates].slice(0, MERGE_TRAIN_MAX)
      await mergeChain(folder, base, ordered, {
        signal, onMerged: prefix => {
          if (prefix.heads.length === prefixes.length + 1 && prefix.heads.at(-1) === ordered[prefixes.length]) prefixes.push(prefix)
        },
      })
      if (prefixes.length > 1) await checkTrain(parallel.start(base, prefixes, full))
    } else if (followers?.length && options.train && !options.train.parallel) {
      const train = options.train
      const started = performance.now()
      const conflicts = new Map<string, string[]>()
      const combined = await mergeChain(folder, base, [head, ...candidates], {
        skipConflicts: true, signal, onConflict: (member, files) => conflicts.set(member, files),
      })
      if (combined?.heads[0] === head) {
        let heads = combined.heads
        if (conflicts.size) {
          await validateTrain([head, ...candidates])
          const attempted = [head, ...candidates]
          const tasks = train.taskCodes?.(attempted)
          for (const [member, files] of conflicts) {
            if (!files.length || !train.reject(member, 'Merge train conflict in ' + files.join(', '), files)) {
              await failedComparison({ comparison: 'train conflict', expected: member, actual: null,
                reason: 'Could not remove the conflicting task from the merge train.' }, attempted)
            }
            log?.write('info', 'merge.group_checked', { ...fields, data: {
              result: 'conflict', heads: attempted, tasks, files, durationMs: Math.round(performance.now() - started),
            } })
          }
        }
        const runTrain = async (chain: typeof combined) => {
          const started = performance.now()
          const failures: string[] = []
          const executions: CheckExecution[] = []
          await validateTrain(heads)
          options.groupStarted?.(chain.heads.slice(1))
          const remote = await runLinkedChecks(chain.tree, chain.heads.length > 1 ? chain.heads : undefined)
          if (!remote) computerNote = builderNote
          const passed = remote?.passed ?? await checkGroup({
            folder, projectRoot: project.folder ?? folder, base, chain, checks: checksToRun, full,
            checkMinutes: project.checkMinutes, turn: { code: task.code ?? task.id, ...options.checkTurn, fields, whenIdle },
            onExecution: (_check, execution) => executions.push(execution),
            onFinished: (check, _duration, output, files, _startLoad, _outside, metrics) => {
              if (check.status !== 'failed') return
              if (check.timedOut || metrics?.setupError || checkStartupError(output)) return
              const names = [...(files?.own ?? []), ...(files?.untouched ?? [])]
              const diagnostic = (output ?? '').split('\n').map(errorLine).find(line => line && line.priority > 0
                && (/\bFAIL\s+\S|\.[a-z0-9]+(?:[:(]\d|\s|$)/i.test(line.line) || names.length))?.line
              if (names.length || diagnostic) failures.push([check.label, ...names, ...(diagnostic ? [String(redact(diagnostic))] : [])].join(' · '))
            },
          })
          log?.write('info', 'merge.group_checked', { ...fields, data: { base, heads: chain.heads, tasks: train.taskCodes?.(chain.heads), tree: chain.tree, passed, durationMs: Math.round(performance.now() - started) } })
          await validateTrain(heads)
          return { passed, failures, checkComputer: remote?.name, checkNotes: remote?.checkNotes,
            testCount: remote?.testCount ?? (passed ? mergeTestCount(checksToRun, executions) : undefined) }
        }
        let chain = combined
        while (heads.length > 1 || (heads.length === 1 && (conflicts.size > 0 || chain !== combined))) {
          const result = await runTrain(chain)
          if (result.passed) {
            groupPassed = true
            groupCount = result.testCount
            groupTree = chain.tree
            testedHeads = heads
            checkedGroupHeads = heads
            if (heads.length > 1) options.groupChecked?.({ base, heads, tree: chain.tree, passed: true,
              ...(result.checkComputer && { checkComputer: result.checkComputer }), ...(result.checkNotes && { checkNotes: result.checkNotes }),
              ...(groupCount && { testCount: groupCount }) })
            reportChecks(heads.length === 1 ? 'Merge checks ran again after an approved task left the train.'
              : 'Merge checks ran once for this task and ' + (heads.length - 1) + ' more approved tasks.')
            break
          }
          if (!result.failures.length) break
          // Find an adjacent passing and failing prefix. Later members can also fix earlier failures.
          let low = 0
          let high = heads.length
          let failure = result.failures
          while (high - low > 1) {
            const middle = Math.floor((low + high) / 2)
            const prefix = await mergeChain(folder, base, heads.slice(0, middle), { signal })
            if (!prefix) break
            const isolated = await runTrain(prefix)
            if (isolated.passed) low = middle
            else if (isolated.failures.length) {
              high = middle
              failure = isolated.failures
            } else break
          }
          if (high - low !== 1) break
          const cause = 'Merge train checks failed in ' + failure.join('; ')
          if (high === 1) {
            const baseline = await mergeChain(folder, base, [], { signal })
            if (baseline && (await runTrain(baseline)).passed) return { outcome: 'blocked', notice: cause }
            break
          }
          const member = heads[high - 1]!
          if (!train.reject(member, cause)) break
          heads = heads.filter(candidate => candidate !== member)
          const rebuilt = await mergeChain(folder, base, heads, { signal })
          if (!rebuilt || rebuilt.heads.length !== heads.length) {
            return await failedComparison({ comparison: 'rebuilt train heads', expected: heads, actual: rebuilt?.heads ?? null,
              reason: 'Could not rebuild the merge train with the remaining heads.' }, heads)
          }
          chain = rebuilt
        }
      }
    } else if (candidates.length && !options.train?.parallel) {
      const chain = await mergeChain(folder, base, [head, ...candidates], { skipConflicts: true, signal })
      if (chain?.heads[0] === head && chain.heads.length > 1) {
        const { heads, tree } = chain
        const startGroup = options.groupStarted && (() => options.groupStarted?.(chain.heads.slice(1)))
        let waited = false
        startGroup?.()
        const remote = await runLinkedChecks(tree, heads, !!requiredPeerChecks)
        const peerGroupPassed = remote?.passed === true
        const executions: CheckExecution[] = []
        if (!remote) computerNote = builderNote
        groupPassed = peerGroupPassed || ((!requiredPeerChecks || !remote) && await checkGroup({
          folder, projectRoot: project.folder ?? folder, base, chain, checks: checksToRun, full,
          checkMinutes: project.checkMinutes, cache: options.checkCache,
          onExecution: (_check, execution) => executions.push(execution),
          turn: {
            code: task.code ?? task.id, ...options.checkTurn, fields, whenIdle,
            ...(startGroup && {
              waiting: code => {
                waited = true
                options.checkTurn?.waiting?.(code)
              },
              ready: () => { if (waited) startGroup() },
            }),
          },
        }))
        await validateChecks()
        groupCount = remote?.testCount ?? (groupPassed ? mergeTestCount(checksToRun, executions) : undefined)
        groupTree = tree
        const others = heads.length - 1
        if (groupPassed) mergePhase(options.checkTurn, 'proof', { base, head, tree, scope: 'group', proofSource: peerGroupPassed ? 'peer' : 'local-group' })()
        log?.write('info', 'merge.group_checked', { ...fields, data: { tree, heads: heads.length, passed: groupPassed } })
        options.groupChecked?.({ base, heads, tree, passed: groupPassed, ...(remote?.passed && { checkComputer: remote.name, checkNotes: remote.checkNotes }),
          ...(groupCount && { testCount: groupCount }) })
        if (!groupPassed) throw new GroupChecksFailed('Merge checks failed for the approved tasks checked together. Checking this task alone.')
        testedHeads = heads
        checkedGroupHeads = heads
        reportChecks(`Merge checks ran once for this task and ${others} more approved tasks.`)
      }
    }
    async function checkTrain(pending: Promise<(MergeTrainCheck & { checkNotes?: string[] }) | undefined>): Promise<void> {
      const stop = new AbortController()
      const watch = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
      const moved = async () => {
        for (;;) {
          await delay(MERGE_TURN_POLL_MS, undefined, { signal: watch, ref: false })
          const current = await hostBase(watch).catch(() => undefined) // Silent: the required read below still verifies main.
          if (current && current !== base) throw new MergeBaseMoved(current, baseComparison('base during train checks', current))
        }
      }
      try {
        const result = await Promise.race([pending, moved()])
        if (!result) return
        await validateTrain([head])
        if (result.candidate.parent !== base || result.candidate.tree !== tree) {
          options.train?.invalidate?.()
          return
        }
        result.checkNotes?.forEach(note => options.checkNotes.add(note))
        if (result.result === 'checks-failed' && result.candidate.heads.length > 1) {
          options.train?.invalidate?.()
          if (result.checkNotes?.length) reportChecks('')
          trainFailure = `Merge train checks failed in the project suite on ${result.computer}.`
          return
        }
        if (result.result !== 'passed') {
          options.train?.invalidate?.()
          return
        }
        checkedTrain = result.candidate
        groupPassed = true
        groupCount = result.testCount
        groupTree = result.candidate.tree
        testedHeads = [head]
        checkedGroupHeads = result.candidate.heads
        computerNote = `Merge train checks passed on ${result.computer}.`
        reportChecks('')
      } finally {
        stop.abort()
      }
    }
    if (trainFailure) return { outcome: 'blocked', notice: trainFailure }
    // A combined proof can include tests added by later tasks. Check the tree this task will actually land.
    const reuseGroup = groupPassed && (groupCount === undefined || groupTree === tree)
    let testCount = reuseGroup ? groupCount : undefined
    const executions: CheckExecution[] = []
    const onExecution = (_check: Check, execution: CheckExecution) => { executions.push(execution) }
    const cached = !reuseGroup && (retryingUntouched || (!requiredPeerChecks && !settingsRerun && !previouslyFailed)) && options.checkCache &&
      await canReuseSetup(temporary!, project.folder ?? folder, full) &&
      await reuseChecks(temporary!, tree, checksToRun, full, options.checkCache, {
        signal, onFinished, onExecution, checkMinutes: project.checkMinutes,
      })
    if (cached) {
      await validateChecks()
      if (options.builderComputer) computerNote = `Reused merge checks on ${options.builderComputer}.`
      reportChecks(cached.map(check => `${check.label} · ${check.note}`).join('\n'))
    }
    let peerPassed = false
    let peerFailed = false
    if (!reuseGroup && !cached && !retryingUntouched) {
      if (requiredPeerChecks) {
        const remote = await runLinkedChecks(tree)
        // Main has not moved: run the checks here so the card names the failing checks and main's own failures.
        if (remote && !remote.passed) {
          peerFailed = true
          computerNote = `Merge checks failed on ${remote.name}; ran here to find which.`
          reportChecks('')
        }
        peerPassed = remote?.passed === true
        if (peerPassed) testCount = remote?.testCount
      } else if (precheck || options.mergeTurn) {
        const remote = await runLinkedChecks(tree, undefined, false)
        peerPassed = remote?.passed === true
        if (peerPassed) testCount = remote?.testCount
        peerFailed = remote?.passed === false
      }
    }
    if (peerPassed) mergePhase(options.checkTurn, 'proof', { ...candidate, proofSource: 'peer' })()
    const runLocalChecks = async ({ workers }: CheckSlot) => {
      if (options.untouchedRetries.get(checkKey) === 'started') return `${MERGE_CHECK_RETRY_STOPPED}: no passing proof for tree ${tree}.`
      const pressure = options.checkPressure?.()
      if (pressure) throw new MergeTurnDeferred(pressure)
      await validateChecks()
      if (builderNote && !peerFailed) {
        computerNote = builderNote
        reportChecks('')
      }
      progress?.('Waiting for merge dependencies to be prepared.')
      await measureMergePhase(options.checkTurn, 'dependency-preparation', candidate, async () => {
        const setupStarted = performance.now()
        const setupSignal = options.checkTurn?.signal
        const identity = await warmSetupIdentity(temporary!, projectRoot, full, setupSignal)
        setupSignal?.throwIfAborted()
        if (identity && !lease) lease = await warmChecks.identify(temporary!, folder, project.id, projectRoot, full, base, setupSignal)
        const setupFinished = checkJournal(log, fields, { phase: 'setup', kind: 'merge', tree })
        const warmed = lease && await warmChecks.useDependencies(lease, identity)
        setupSignal?.throwIfAborted()
        if (warmed && identity) {
          setupFinished?.({ label: 'Setup', command: identity.command, status: 'passed', at: Date.now() },
            Math.round(performance.now() - setupStarted), undefined, undefined, undefined, undefined, { setupMode: 'warm' })
        } else {
          const setup = await prepareMergeChecks({ projectRoot, worktreePath: temporary!, signal: setupSignal,
            allow: cmd => full || isSafeSetup(cmd), onFinished: setupFinished, ...(identity && { dependencyProfile: identity.key }) })
          if (setup === 'skipped') wait('checks: dependency setup needs permission')
          if (setup === 'done' && lease && identity) await warmChecks.rememberDependencies(lease, identity, tree)
        }
      })
      await validateChecks()
      progress?.('Waiting for merge checks to finish.')
      // A selected run cannot supply the suite count required by the merge gate.
      const affectedTestMode = process.env.PERKOS_AFFECTED_TESTS === 'enforce' ? 'shadow' : process.env.PERKOS_AFFECTED_TESTS ?? 'shadow'
      let firstError: string | undefined
      const checks = await runChecks({
        folder: temporary!, base, cache: options.checkCache, proofProducer: 'merge', fresh: settingsRerun || !!previouslyFailed || peerFailed, expectedTree: tree, checks: checksToRun, full, checkMinutes: project.checkMinutes, retryUntouchedInPlace: false, workers, measureWorkers: true, signal: options.checkTurn?.signal,
        diagnoseUntouched: retryingUntouched,
        onExecution,
        onCheck: retryingUntouched ? () => { options.untouchedRetries.set(checkKey, 'started') } : undefined,
        ...(!followers?.length && !settingsRerun && !previouslyFailed && !peerFailed && !whenIdle && log && affectedTestMode !== 'off' ? {
          affectedTests: {
            plan: () => planAffectedTests({
              mode: affectedTestMode,
              baseName, base, repo, github,
              diff: async () => {
                const diff = await runGit(temporary!, ['diff', '--raw', '--no-ext-diff', '--no-renames', '-z', base])
                return diff.code === 0 ? diff.stdout : undefined
              },
            }),
            report: result => log.write(
              result.mode === 'shadow' && result.selectedStatus === 'passed' && result.fullStatus === 'failed' ? 'warn' : 'info',
              'merge.affected_tests', { ...fields, data: { base, tree, ...result,
                ...(result.mode === 'shadow' && { miss: result.selectedStatus === 'passed' && result.fullStatus === 'failed' }),
              } },
            ),
          },
        } : {}),
        ...(options.filesRetried === undefined ? {} : { onRetried: options.filesRetried }),
        onLine: line => {
          progress?.()
          if (!retryingUntouched || firstError !== undefined) return
          const diagnostic = errorLine(line)?.line
          if (diagnostic && /\b[\w.]*(?:Error|Exception)\b[: ]|^→\s*expected\b/i.test(diagnostic)) firstError = diagnostic
        },
        onFinished: (check, duration, output, files, startLoad, outsideTest, metrics) => {
          progress?.()
          onFinished(check, duration, output, files, startLoad, outsideTest, metrics)
          if (check.status === 'failed') failures.set(check, { output, files, outsideTest, firstError, setupError: metrics?.setupError })
          firstError = undefined
        },
      })
      await validateChecks()
      reportChecks(checks.flatMap(check => check.reusedFrom === undefined ? [] : [`${check.label} · ${check.note}`]).join('\n'))
      const timedOut = checks.find(check => check.timedOut)
      if (timedOut && retryingUntouched) return `${MERGE_CHECK_RETRY_STOPPED}: ${timedOut.note} (${timedOut.label}).`
      retryTimedOutCheck(checks, 'Merge checks')
      const failed = checks.flatMap((check, index) => check.status === 'passed' ? [] : [{ check, index, ...failures.get(check) }])
      if (failed.length === 0) {
        retainWorktree = true
        return undefined
      }
      const loadFailure = failed.find(failure => failure.setupError)
      if (loadFailure) {
        const diagnostic = String(redact(loadFailure.setupError)).slice(0, 160)
        const reason = `Could not load ${loadFailure.check.label} in the temporary copy: ${diagnostic}`
        return retryingUntouched ? `${MERGE_CHECK_RETRY_STOPPED}: ${reason}` : `Merge check setup failed. ${reason}`
      }
      const startupFailures = failed.map(failure => !failure.files && checkStartupError(failure.output))
      const failedLabels = failed.filter(({ check }, i) => check.status === 'failed' && !startupFailures[i]).map(({ check }) => check.label)
      const untouchedFiles = failed.every(({ files }) => files !== undefined && files.own.length === 0 && files.untouched.length > 0)
        ? [...new Set(failed.flatMap(({ files }) => files?.untouched ?? []))] : []
      const untouchedNotice = untouchedFiles.length ? `Merge checks failed in tests this task did not change: ${untouchedFiles.join(', ')}` : undefined
      const exhausted = `${UNTOUCHED_FAILURES_STOP} ${untouchedFiles.join(', ')}`
      if (failedLabels.length) {
        options.failedChecks.set(checkKey, failedLabels)
        reportChecks((untouchedNotice ? retryPrefix : failurePrefix) + failedLabels.map(label => String(redact(label)).replace(/[\r\n]+/g, ' ')).join(', '), false)
      }
      const outsideTest = failed[0]?.outsideTest
      if (outsideTest && failed.every((failure, index) => failure.outsideTest !== undefined && !startupFailures[index])) {
        throw new MergeChecksOutsideTest({
          error: String(redact(outsideTest.error)).replace(/[.!?]+$/, ''),
          file: String(redact(outsideTest.file)),
        }, retryingUntouched)
      }
      options.failed?.(failed.map(({ check, output, files }) => ({ check, output, files })))
      const labels = failed.map(({ check }) => check.label)
      if (untouchedNotice && !retryingUntouched) {
        options.untouchedRetries.set(checkKey, 'scheduled')
        throw new MergeChecksNeedIdleRetry(untouchedNotice, exhausted)
      }
      const failedCommands = failed.map(({ index }) => checksToRun[index]!)
      const comparison = JSON.stringify([base, failedCommands])
      if ((untouchedNotice || !compared.has(comparison)) && failed.every(({ check, files }) => check.status === 'failed' && !files?.own.length)) {
        comparisonCandidate.base = base
        comparisonCandidate.head = head
        comparisonCandidate.tree = baseTree
        await measureMergePhase(options.checkTurn, 'checkout', comparisonCandidate, async () => {
          baseWorktree = await makeMergeTemp('perkos-merge-base-')
          await command(['worktree', 'add', '--detach', baseWorktree, base])
        })
        const baselineJournal = (phase: 'setup' | 'merge') => checkJournal(log, fields, { kind: 'merge', phase, tree: baseTree, scope: 'comparison' })
        const setup = await prepareMergeChecks({ projectRoot: project.folder ?? folder, worktreePath: baseWorktree!, signal, allow: cmd => full || isSafeSetup(cmd), onFinished: baselineJournal('setup') })
        if (setup !== 'skipped') {
          let currentError: ReturnType<typeof errorLine>
          let firstError: string | undefined
          let firstOutput: string | undefined
          const startupErrors = new Map<TaskProof, string>()
          const considerLine = (line: string) => {
            progress?.()
            const candidate = errorLine(line)
            if (candidate && (!currentError || candidate.priority > currentError.priority)) currentError = candidate
          }
          const baselineFinished = baselineJournal('merge')
          const baseline = await runChecks({
            folder: baseWorktree!, base, checks: failedCommands, full, checkMinutes: project.checkMinutes,
            retryUntouchedInPlace: false, workers, measureWorkers: true, signal,
            onLine: considerLine,
            onFinished: (check, duration, raw, files, startLoad, outside, metrics) => {
              baselineFinished(check, duration, raw, files, startLoad, outside, metrics)
              if (check.status === 'failed') {
                const startupError = metrics?.setupError ?? (!files && checkStartupError(raw))
                if (startupError) startupErrors.set(check, startupError)
                for (const line of (raw ?? '').split('\n')) considerLine(line)
                if (currentError?.priority) firstError ??= currentError.line
                firstOutput ??= currentError?.line
              }
              currentError = undefined
            },
          })
          await validateChecks()
          if (untouchedNotice) {
            if (baseline.length === failed.length && baseline.every(check => check.status === 'passed')) {
              const error = failed.map(failure => failure.firstError ?? (failure.output ?? '').split('\n')
                .map(errorLine).find(line => line?.priority)?.line).find(line => line !== undefined)
              return `${UNTOUCHED_REGRESSION}\n\nFailing files: ${untouchedFiles.join(', ')}\nFirst error: ${String(redact(error ?? 'No check error output'))}`
            }
            return exhausted
          }
          if (retryingUntouched && baseline.some(check => check.timedOut)) return `${MERGE_CHECK_RETRY_STOPPED}: the baseline comparison timed out.`
          retryTimedOutCheck(baseline, 'Merge checks without this change')
          compared.add(comparison)
          if (baseline.length === failed.length && baseline.every(check => startupErrors.has(check)) && startupFailures.every(Boolean)) {
            const diagnostic = String(redact(startupErrors.get(baseline[0]!) ?? '')).slice(0, 160)
            return `Merge check setup failed. Could not run ${labels.join(', ')} in the temporary copies: ${diagnostic}`
          }
          if (startupErrors.size === 0 && baseline.length === failed.length && baseline.every(check => check.status === 'failed')) {
            const line = firstError ?? firstOutput ?? 'No check output'
            const diagnostic = redact(line) === '[redacted]' ? '[redacted]' : line
            const summary = diagnostic.slice(0, 160)
            const key = createHash('sha256').update(JSON.stringify([[...labels].sort(), causeOf(diagnostic)])).digest('hex').slice(0, 16)
            options.failedWithout?.({ checks: labels, firstError: summary, base, key })
            return `${CHECKS_WITHOUT_CHANGE} ${labels.join(', ')}: ${summary}`
          }
        }
      }
      if (untouchedNotice) return exhausted
      if (retryingUntouched) return acceptedHead ? `${MERGE_CHECK_RETRY_STOPPED}: ${labels.join(', ')} failed.` : `Waiting for you: checks: ${labels.join(', ')}`
      return wait(`checks: ${labels.join(', ')}`)
    }
    const blocked = reuseGroup || cached || peerPassed ? undefined : await runMergeCheck({
      code: task.code ?? task.id, ...options.checkTurn, fields, kind: 'merge', whenIdle,
    }, runLocalChecks, options.mergeTurn?.runCheck)
    signal?.throwIfAborted()
    if (blocked !== undefined) return { outcome: 'blocked', notice: blocked }
    if ((await runGit(temporary!, ['diff', '--quiet'])).code !== 0 || await command(['write-tree'], temporary) !== tree) wait('checks changed tracked files')
    testCount ??= mergeTestCount(checksToRun, executions)
    const mainCountFile = options.mainTestCountDir && join(options.mainTestCountDir,
      createHash('sha256').update(JSON.stringify([project.id, repo.toLowerCase(), baseName])).digest('hex') + '.json')
    if (testCount) {
      const previous = readMainTestCount(mainCountFile)
      let baseline: MergeTestCount | undefined
      if (previous?.suite === testCount.suite && (previous.commit === base ||
        (await runGit(folder, ['merge-base', '--is-ancestor', previous.commit, base])).code === 0)) baseline = previous
      if (baseline !== previous || previous?.commit !== base) {
        progress?.('Checking the test count on main.')
        let main: MainCheckResult | undefined
        try {
          main = await runMainChecks(folder, base, { code: task.code ?? task.id, ...options.checkTurn,
            fields: { projectId: project.id, mergeAttemptId: fields.mergeAttemptId },
          }, () => project, { tree: baseTree, progress: () => progress?.(), reserved: options.mergeTurn?.runCheck, scope: 'comparison' })
        } catch (error) {
          signal?.throwIfAborted()
          if (error instanceof MergeTurnDeferred || error instanceof MergeTurnOverrun) throw error
        }
        if (main?.status === 'passed' && main.testCount?.suite === testCount.suite) {
          baseline = main.testCount
          saveMainTestCount(mainCountFile, base, baseline, previous)
        }
        await validateChecks()
      }
      if (baseline && testCount.total < baseline.total) {
        const current = await hostBase()
        if (current !== base) throw new MergeBaseMoved(current, baseComparison('base after comparing test counts', current))
        await validateChecks()
        options.train?.invalidate?.()
        wait(TEST_REDUCTION_NOTICE + `the merged tree ran ${testCount.total} tests and the last passing run on main ran ${baseline.total}`)
      }
    }
    const unstable = options.failedChecks.get(checkKey) ?? previouslyFailed
    if (unstable) {
      options.checkNotes.add(`Unstable test: ${unstable.join(', ')} failed before passing on retry (tree ${tree}).`)
      options.failedChecks.delete(checkKey)
      reportChecks(checkNote, false)
    }
    const finish: FinishCheckedMerge = turn => measureMergePhase(options.checkTurn, 'finalization', candidate, async () => {
      turn?.stopHolds?.()
      turn?.assertHeld()
      turn?.progress?.('Waiting for GitHub to confirm the checked pull request and main.')
      validate()
      const activeSignal = turn?.signal ?? signal
      // The checked tree was made from this head and base. Read the base again with the turn held.
      const current = await hostBase(activeSignal)
      const currentPr = JSON.parse(await github(['api', prRoute]))
      if (currentPr.head.sha !== head) wait(BRANCH_CHANGED)
      if (currentPr.state === 'closed' && currentPr.merged === true) return { outcome: 'already_merged', notice: 'Already merged' }
      if (currentPr.state !== 'open' || currentPr.base.ref !== baseName) wait('pull request identity changed')
      if (current === head || currentPr.base.sha === head) throw new EmptyMerge()
      const hasGithubChecks = !acceptedHead || await requireGithubChecks(repo, head, github)
      await validateChecks(turn?.signal)
      turn?.assertHeld()
      turn?.progress?.('Waiting for GitHub to merge the pull request.')
      if (current !== base) {
        if (precheck) throw new CheckedBaseMoved(current, baseComparison('finalization base', current))
        wait('default branch changed during checks')
      }
      let checkedCommit: string | undefined
      let mergeCommit: string | undefined
      const trainHeads = testedHeads
      const train = options.train
      if (options.submitPullRequestMerge && (!acceptedHead || trainHeads && train || options.checkSubmissionTarget)
        && (currentPr.number !== pr.number || currentPr.head.ref !== task.branch
          || currentPr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()
          || currentPr.base.repo?.full_name?.toLowerCase() !== repo.toLowerCase())) wait('pull request identity changed')
      if (trainHeads && train) {
        // A guarded branch update still needs a pull request that GitHub considers ready to merge.
        if (currentPr.mergeable === null || currentPr.mergeable_state === 'unknown') wait('GitHub is still checking whether the pull request can merge')
        if (repository.allow_merge_commit === false || currentPr.mergeable_state !== 'clean') {
          wait('GitHub has not cleared this pull request for a merge train')
        }
        const next = checkedTrain ?? await mergeChain(folder, base, [head], { signal: activeSignal })
        if (!next || next.heads.at(-1) !== head) {
          return await failedComparison({ comparison: 'train head', expected: head, actual: next?.heads[0] ?? null,
            reason: 'Could not reconstruct the approved head for the checked merge.' }, trainHeads, activeSignal)
        }
        if (next.tree !== tree) {
          return await failedComparison({ comparison: 'train tree', expected: tree, actual: next.tree,
            reason: 'The merge train produced a different tree for the approved head.' }, trainHeads, activeSignal)
        }
        if (checkedTrain) {
          if (currentPr.head.ref !== task.branch) wait(BRANCH_CHANGED)
        } else await validateTrain(trainHeads, activeSignal)
        turn?.assertHeld()
        try {
          await measureMergePhase(options.checkTurn, 'github-merge', candidate, async () => {
            const send = async () => ({ merged: await train.advance(folder, repo, baseName, base, next.commit, activeSignal) === 'advanced' })
            const evidence = { repository: repo.toLowerCase(), base, commit: next.commit, tree,
              groupBase: reusedTrainProof?.base ?? base, groupHeads: reusedTrainProof?.heads ?? checkedGroupHeads ?? trainHeads,
              groupTree: groupTree ?? tree }
            const result = await (options.submitPullRequestMerge?.(baseName, send, evidence, base, tree) ?? send())
            if (!result.merged) throw new Error('The guarded update was refused.')
          })
        } catch (error) {
          // Do not turn a lost response into a base-move retry or a fallback individual merge.
          if (error instanceof MergeSubmissionUnconfirmed) throw error
          return await failedComparison({ comparison: 'guarded update', expected: base, commit: next.commit,
            reason: 'Could not publish the checked merge: ' + String(redact(error instanceof Error ? error.message : String(error))),
            ...(error instanceof CheckedMainPushRefused && { pushOutput: error.output }),
          }, trainHeads, activeSignal)
        }
        checkedCommit = next.commit
      } else {
        // GitHub can answer "Base branch was modified" for a short while as it works out mergeability again, and its
        // ref can lag a fresh push. With main unchanged, ask again after each pause before sending it to the person.
        for (let refusal = 0; ; refusal++) {
          turn?.assertHeld()
          let declined: string | undefined
          try {
            const send = async (): Promise<PullRequestMergeResult> => JSON.parse(await measureMergePhase(options.checkTurn, 'github-merge', candidate, () =>
              github(['api', '--method', 'PUT', 'repos/' + repo + '/pulls/' + pr.number + '/merge', '-f', 'merge_method=merge', '-f', 'sha=' + head])))
            const result = await (options.submitPullRequestMerge?.(baseName, send, undefined, base, tree) ?? send())
            if (result.merged === true) mergeCommit = typeof result.sha === 'string' && /^[a-f0-9]{40,64}$/.test(result.sha) ? result.sha : undefined
            else if (typeof result.message === 'string' && isMergeBaseMoved(result.message)) declined = result.message
            else wait('GitHub refused the merge')
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            if (!isMergeBaseMoved(reason)) throw error
            declined = reason
          }
          if (declined === undefined) break
          const details = { comparison: 'GitHub merge', expected: base,
            reason: 'GitHub declined to merge the pull request: ' + String(redact(declined.replace(/^GitHub could not merge pull request: /i, ''))) }
          const pauseMs = GITHUB_DECLINED_PAUSES_MS[refusal]
          if (pauseMs === undefined) return await failedComparison(details, checkedGroupHeads, activeSignal)
          // Silent: an unreadable ref is read again after the pause, and the last refusal reports it.
          const current = await tryHostBase(activeSignal)
          activeSignal?.throwIfAborted()
          if (current !== null && current !== base) throw new MergeBaseMoved(current, { ...details, actual: current })
          log?.write('info', 'merge.retry', { ...fields, data: { reason: details.reason } })
          turn?.progress?.('GitHub declined the merge with main unchanged. Asking again shortly.')
          await options.pause!(pauseMs)
          activeSignal?.throwIfAborted()
        }
      }
      const mergeNotice = `Merged by PerkOS Runtime after ${review.agentName}'s review`
      const githubNote = hasGithubChecks ? '' : 'GitHub reported no checks.'
      const beforeMergeNote = checkNote
      const reportAfterMerge = (warning = '', detail = '') => {
        const warnings = [warning, githubNote].filter(Boolean).join(' ')
        reportChecks([warnings, detail, beforeMergeNote].filter(Boolean).join('\n'), false)
      }
      let actual: string | undefined
      let mergedTree: string | undefined
      let readError: string | undefined
      try {
        for (let retry = 0; ; retry++) {
          actual = await hostBase(activeSignal)
          if (actual !== base) break
          // Confirm an unchanged API ref with Git before treating it as the post-merge snapshot.
          const remote = await command(['ls-remote', 'origin', `refs/heads/${baseName}`], folder, true, activeSignal)
          actual = remote.split('\t', 1)[0]
          if (actual !== base) break
          if (!mergeCommit) {
            if (!checkedCommit) throw new Error('Main still reports the pre-merge commit')
            break
          }
          if (retry === GITHUB_MERGED_REF_RETRIES) {
            // Neither ref shows the merge yet. Compare the commit GitHub confirmed it created.
            actual = mergeCommit
            break
          }
          const pause = options.pause!(GITHUB_MERGED_REF_PAUSE_MS)
          await (activeSignal ? untilStopped(pause, activeSignal) : pause)
        }
        if (!actual || !/^[a-f0-9]{40,64}$/.test(actual)) throw new Error('GitHub did not return the main commit')
        await command(['fetch', 'origin', actual], folder, true, activeSignal)
        mergedTree = await command(['rev-parse', actual + '^{tree}'], folder, true, activeSignal)
      } catch (error) {
        readError = String(error)
      }
      const landed = checkedCommit ?? mergeCommit
      if (options.verifiedMain && project.merger?.nodeId === nodeId && baseName === 'main' && landed && (!reuseGroup || groupTree === tree)) {
        let landedTree = actual === landed ? mergedTree : undefined
        if (actual !== landed) {
          try {
            await command(['fetch', 'origin', landed], folder, true, activeSignal)
            landedTree = await command(['rev-parse', landed + '^{tree}'], folder, true, activeSignal)
          } catch (error) {
            log?.error('work.merge_check', 'reviewer-merge.ts read landed commit for update evidence', error, { ...fields, expected: true })
          }
        }
        if (landedTree === tree) options.verifiedMain({ repository: repo.toLowerCase(), commit: landed, tree })
      }
      // Each train update lands one prefix of the checked chain, whose tree is the single merge tree.
      if (testedHeads) {
        if (mergedTree !== tree || (checkedCommit && actual !== checkedCommit)) {
          log?.write('error', 'merge.group_checked', { ...fields, data: { result: 'tree mismatch', heads: testedHeads, expected: tree, reason: readError ?? 'Main differs from the tested train' } })
          options.groupChecked?.({ base, heads: record?.heads ?? testedHeads, tree: record?.tree ?? tree, passed: false })
          if (checkedTrain) options.train?.invalidate?.()
        } else if (checkedCommit) {
          log?.write('info', 'merge.group_checked', { ...fields, data: {
            result: testedHeads.length === 1 ? 'train verified' : 'merge verified', heads: testedHeads, tree,
          } })
          if (checkedTrain) options.train?.parallel?.landed(head)
          else if (testedHeads.length === 1) options.train?.invalidate?.()
        }
      }
      if (mergedTree === tree) {
        if (testCount && actual) saveMainTestCount(mainCountFile, actual, testCount, readMainTestCount(mainCountFile))
        options.checksMerged?.(checksToRun.length)
        if (checkedCommit && actual !== checkedCommit) reportAfterMerge('The remaining tasks must be checked again.')
        else if (githubNote) reportAfterMerge()
      } else if (actual && mergedTree !== undefined) {
        const main = actual
        const previous = readMainTestCount(mainCountFile)
        const warning = 'Merged, not the checked code.'
        return { outcome: 'merged', notice: `${mergeNotice}\n\n${warning}`, recheckMain: async turn => {
          reportAfterMerge(warning)
          const currentProject = () => {
            const current = options.currentProject ? options.currentProject() : project
            return current?.folder === project.folder ? current : undefined
          }
          // Silent: a failed recheck is reported on the card and leaves the merge recorded.
          const checked = await runMainChecks(folder, main, turn, currentProject, { tree: mergedTree })
            .catch<MainCheckResult>(() => ({ status: 'unavailable' }))
          const result: MainCheckResult = turn.signal?.aborted ? { status: 'cancelled' } : checked
          if (result.status === 'passed') {
            options.checksMerged?.(result.count)
            if (result.testCount) saveMainTestCount(mainCountFile, main, result.testCount, previous)
          }
          reportAfterMerge(warning, result.status === 'passed' ? 'Checks on main passed.' : 'Checks on main did not pass.')
          return result
        } }
      } else {
        options.checksMerged?.(checksToRun.length)
        reportAfterMerge(testedHeads ? 'Main could not be verified after this merge. Remaining tasks must be checked again.' : 'Main could not be verified after this merge.')
      }
      return { outcome: 'merged', notice: mergeNotice }
    })
    const beforeTake = async (activeSignal: AbortSignal) => {
      const latest = JSON.parse(await untilStopped(github(['api', prRoute]), activeSignal))
      if (latest.state !== 'open') return
      if (latest.head.sha && latest.base.sha === latest.head.sha) throw new EmptyMerge()
      // The pull request's base.sha is the base GitHub last computed for it and lags behind main after other merges:
      // only main's own tip tells whether main moved since the checks.
      const current = await hostBase(activeSignal)
      if (current !== base) throw new MergeBaseMoved(current, baseComparison('base before taking the turn', current))
    }
    return precheck ? { finish, beforeTake, train: checkedTrain !== undefined } : await finish(options.mergeTurn)
  } catch (error) {
    retainWorktree = false
    if (!checkoutStarted) finishPreflight(signal?.aborted ? 'stopped' : 'failed')
    throw error
  } finally {
    // Both cleanups update the same repository's worktree metadata.
    candidate.worktreeRetained = false
    if (retainWorktree && lease && !signal?.aborted) {
      const finishedLease = lease
      await measureMergePhase(options.checkTurn, 'cleanup', candidate, async () => {
        candidate.worktreeRetained = await warmChecks.release(finishedLease, discard)
      })
    } else if (lease) {
      const discardedLease = lease
      await measureMergePhase(options.checkTurn, 'cleanup', candidate, () => discard(discardedLease))
    } else if (temporary !== undefined) await removeCheckWorktree(folder, temporary, options.checkTurn, candidate)
    if (baseWorktree !== undefined) await removeCheckWorktree(folder, baseWorktree, options.checkTurn, comparisonCandidate)
  }
}
