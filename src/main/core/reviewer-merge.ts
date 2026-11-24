import { mergePhase, measureMergePhase, type Candidate } from './merge-telemetry'
import { mergeJournal } from './attempt-journal'
import { checkLine, type CheckTurn } from './check-line'
import { checkGroup, groupCovers, mergeChain } from './merge-group'
import { MergeTurnOverrun, MergeTurnWaitExpired, type MergeTurn } from './merge-turn'
import { untilStopped, type MergeCheckInput } from './merge-check-computer'
import { DEFAULT_CHECK_MINUTES, diffCharacters, DEFAULT_MERGE_MAX_LINES, DEFAULT_MERGE_MAX_DIFF, MAX_MERGE_MAX_DIFF, REVIEW_DIFF_LIMIT } from '../../shared/review'
import { CHECKS_OUTSIDE_TEST, CHECKS_WITHOUT_CHANGE, isMergeBaseMoved, isMergeTurnOverrun, MERGE_BASE_MOVED, MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, MERGE_CHECK_TIMEOUT, MERGE_TURN_OVERRUN_LIMIT, MERGE_TURN_RETRY_MS } from '../../shared/review-exits'
import { coverage } from '../../shared/review-coverage'
import type { MergeAttemptOutcome } from '../../shared/journal-events'
/** One-shot host policy. A verdict is input, never permission to bypass a gate. */
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, matchesGlob } from 'node:path'
import type { MergeTurnOverruns, Project, TaskReview, Task, TaskProof } from '../../shared/contract'
import { agentEnvironment } from './agent-env'
import { makeMergeTemp, removeMergeTemp, removeRunTemp } from './run-temp'
import type { LogFields } from '../../shared/logs'
import { git, gitFresh, hostGithub } from './git'
import { causeOf } from './health'
import { redact } from './log'
import { looksSecret } from './knowledge/note'
import { checkJournal, isSafeCheck, readChecks, reuseChecks, runChecks, type CheckFinished, type CheckRetried, type OutsideTestError } from './proof'
import { isSafeSetup, readSetup, readSetupCommand, runWorktreeSetup } from './worktree-setup'

import type { CheckCache } from './check-cache'

export const DEFAULT_SENSITIVE_PATHS = ['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum']

/** GitHub check runs and legacy commit statuses both gate a person-approved merge. */
export async function requireGithubChecks(repo: string, head: string, github = hostGithub): Promise<void> {
  const checks = JSON.parse(await github(['api', `repos/${repo}/commits/${head}/check-runs?per_page=100`]))
  const failed = (checks.check_runs ?? []).filter((c: { conclusion: string }) => !['success', 'neutral', 'skipped'].includes(c.conclusion))
  if (checks.total_count > 100) throw new Error('There are too many checks to read')
  if (failed.length) throw new Error('Checks failed or are still running: ' + failed.map((c: { name: string }) => c.name).join(', '))
  const status = JSON.parse(await github(['api', `repos/${repo}/commits/${head}/status`]))
  if (status.total_count > 0 && status.state !== 'success') throw new Error('Checks failed or are still running: ' + (status.statuses ?? []).filter((s: { state: string }) => s.state !== 'success').map((s: { context: string }) => s.context).join(', '))
}

/** Capture all content, including untracked files, without changing the real index. */
export async function reviewedTree(folder: string): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), 'perkos-review-index-'))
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
  const { signal, log, fields } = turn
  return checkLine.run({ ...turn, kind: 'merge', whenIdle: true }, async ({ workers }) => {
    const project = currentProject()
    if (project?.folder !== folder) return false
    const full = project.access === 'full'
    const candidate = { base, scope: 'base-recheck' as const }
    const temporary = await makeMergeTemp('perkos-base-recheck-')
    try {
      await measureMergePhase(turn, 'checkout', candidate, async () => {
        const added = await git(folder, ['worktree', 'add', '--detach', temporary, base], undefined, signal)
        if (added.code !== 0) throw new Error('Could not prepare the base check folder')
      })
      const checks = (await readChecks(temporary)).filter(check => labels.includes(check.label))
      if (!labels.length || !labels.every(label => checks.some(check => check.label === label))) return false
      const onFinished = checkJournal(log, fields ?? {}, { kind: 'merge' })
      const setup = await prepareMergeChecks({ projectRoot: folder, worktreePath: temporary, signal, allow: cmd => full || isSafeSetup(cmd), onFinished })
      if (setup === 'skipped') return false
      const results = await runChecks({ folder: temporary, base, checks, full, retryUntouchedInPlace: false, checkMinutes: project.checkMinutes, workers, measureWorkers: true, signal, onFinished })
      signal?.throwIfAborted()
      return results.every(check => check.status === 'passed')
    } finally {
      await removeCheckWorktree(folder, temporary, { log, fields }, candidate)
    }
  })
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
    const main = await fetchMergeBase(folder, task.pushRepo!, hostGithub, signal)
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

/** Recreate the coordinator's checked tree from this project's own origin and configuration. */
export async function checkPeerMerge(project: Project, task: Task, input: MergeCheckInput, turn: CheckTurn, cache?: CheckCache): Promise<boolean> {
  const folder = project.folder!
  const signal = turn.signal!
  const { base, head, heads, tree, full } = input
  const candidate = { base, head, tree, scope: 'peer' as const }
  if (heads !== undefined && (!Array.isArray(heads) || heads.length < 2 || heads.length > 10
    || heads.at(-1) !== head || !heads.every(sha => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))) return false
  return checkLine.run(turn, async ({ workers }) => {
    if (await fetchMergeBase(folder, task.pushRepo!, hostGithub, signal) !== base) return false
    const chain = heads === undefined ? undefined : await mergeChain(folder, base, heads, { signal })
    if (heads !== undefined && chain?.tree !== tree) return false
    const temporary = await makeMergeTemp('perkos-merge-peer-')
    const run = (args: string[], cwd = temporary) => git(cwd, args, undefined, signal)
    try {
      const checks = await measureMergePhase(turn, 'checkout', candidate, async () => {
        if ((await run(['worktree', 'add', '--detach', temporary, chain?.commit ?? base], folder)).code !== 0) return false
        const configured = await readChecks(temporary, undefined, async name => {
          const result = await run(['show', base + ':' + name])
          return result.code === 0 ? result.stdout : undefined
        })
        if (!configured.length || (!chain && (await run(['merge', '--no-commit', '--no-ff', head])).code !== 0)) return false
        return configured
      })
      if (!checks) return false
      const matches = async () => {
        const indexed = await run(['write-tree'])
        return indexed.code === 0 && indexed.stdout.trim() === tree && (await run(['diff', '--quiet'])).code === 0
      }
      if (!await matches()) return false
      const journal = (phase: 'setup' | 'merge') => checkJournal(turn.log, turn.fields ?? {}, { kind: 'merge', phase, tree })
      if (cache && input.reuseLocalProof === true && !heads &&
        await canReuseSetup(temporary, folder, full) &&
        await reuseChecks(temporary, tree, checks, full, cache, signal, journal('merge'))) return await matches()
      const setup = await prepareMergeChecks({
        projectRoot: folder, worktreePath: temporary, signal, allow: cmd => full || isSafeSetup(cmd), onFinished: journal('setup'),
      })
      if (setup === 'skipped') return false
      const results = await runChecks({
        folder: temporary, base, checks, full, workers, measureWorkers: true, signal, expectedTree: tree, retryUntouchedInPlace: false,
        cache: heads === undefined ? cache : undefined, fresh: true, proofProducer: 'merge',
        checkMinutes: project.checkMinutes, onFinished: journal('merge'),
      })
      signal.throwIfAborted()
      return results.length === checks.length && results.every(check => check.status === 'passed') && await matches()
    } finally {
      await removeCheckWorktree(folder, temporary, turn, candidate)
    }
  })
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

export interface MergeOptions {
  peerChecks?: (input: MergeCheckInput, turn: MergeTurn | undefined, ready?: () => void) => Promise<boolean>
  /** Check the merged tree before requesting the project merge turn. */
  beforeTurn?: () => void
  groupFollowers?: () => string[]
  groupStarted?: (heads: string[]) => void
  groupChecked?: (group: { base: string; heads: string[]; tree: string; passed: boolean }) => void
  groupProof?: (head: string) => { heads: string[]; tree: string; note: string } | undefined
  mergeTurn?: MergeTurn
  checkCache?: CheckCache
  reusedChecks?: (note: string) => void
  currentProject?: () => Project | undefined
  attemptFinished?: (result: MergeAttempt) => void
  /** Passing project checks for a successful merge, including verified reuse. */
  checksMerged?: (passed: number) => void
  checkTurn?: CheckTurn
  /** A try made again for untouched tests: its checks wait for an idle check line and it does not wait 10 minutes for another. */
  idle?: boolean
  /** Serialize merge attempts while letting other tasks merge during the retry delay. */
  runAttempt?: <T>(run: (turn?: MergeTurn) => Promise<T>, validate: () => void, waiting?: (notice: string) => void, fullTime?: boolean, beforeTake?: (signal: AbortSignal) => Promise<void>, mergeAttemptId?: string) => Promise<T>
  turnOverruns?: (overruns: MergeTurnOverruns | undefined) => void
  observedBase?: (base: string) => void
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

class MergeBaseMoved extends Error {}
class GroupChecksFailed extends Error {}

class CheckedBaseMoved extends Error {}
class RecheckTogether extends Error {
  constructor() {
    super('Main moved. Checking together with the approved tasks behind it.')
  }
}

type MergeResult = { outcome: 'merged' | 'already_merged' | 'blocked'; notice: string }
type FinishCheckedMerge = (turn?: MergeTurn) => Promise<MergeResult>
export const NOTHING_TO_MERGE = 'Nothing to merge: the branch has no change over main.'
class EmptyMerge extends Error {
  constructor() { super(NOTHING_TO_MERGE) }
}

class MergeChecksNeedIdleRetry extends Error {}

class MergeChecksOutsideTest extends Error {
  constructor(readonly failure: OutsideTestError) {
    super(CHECKS_OUTSIDE_TEST + ' ' + failure.error + ' in ' + failure.file + ". This is not this task's change.")
  }
}

const MERGE_SETTINGS = ['access', 'review', 'merger', 'mergeAfterApproval', 'mergeSensitivePaths', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes'] as const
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
  let checksTried = false
  let groupChecksFailed = false
  let idleRetry = options.idle === true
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
    const startedAt = performance.now()
    let head = acceptedHead ?? task.approvedHead ?? null
    const finished = (outcome: MergeAttempt['outcome'], reason: string | null, retryMs?: number): void => {
      options.attemptFinished?.({
        attempt, head, ...(mergeAttemptId ? { mergeAttemptId } : {}), durationMs: Math.round(performance.now() - startedAt), outcome, reason,
        permanent: outcome === 'blocked' && retryMs === undefined && reason !== CATCH_UP_NOTICE && !MERGE_CHECK_TIMEOUT.test(reason ?? ''),
        retryAt: retryMs === undefined ? null : Date.now() + retryMs,
      })
    }
    let result: MergeResult
    try {
      const run = (turn?: MergeTurn, precheck = false, recheck = false) => {
        const attemptOptions = {
          ...options,
          groupFollowers: options.beforeTurn && options.runAttempt && !groupChecksFailed && (precheck || !retriedTogether)
            ? options.groupFollowers : undefined,
          mergeTurn: turn,
          recheckedMain,
          observedBase: (sha: string) => { base = sha },
          checkTurn: options.checkTurn || turn ? {
            code: task.code ?? task.id, ...options.checkTurn, fields: attemptFields,
            signal: turn?.signal ?? signal,
            ...(retryingBaseMove || recheck ? { waiting: undefined, ready: undefined } : {}),
          } : undefined,
        }
        const validateAttempt = () => {
          turn?.assertHeld()
          validate()
        }
        return mergeOnce(folder, project, task, review, nodeId, github, validateAttempt, acceptedHead, attemptOptions, idleRetry, compared, settingsRerun || recheck, precheck, recheck, observed => {
          head = observed
          if (branch && observed !== branch.head) throw new Error(BRANCH_CHANGED)
        }, (localHead, diff) => {
          if (branch && (localHead !== branch.head || diff !== branch.diff)) throw new Error(BRANCH_CHANGED)
          branch ??= { head: localHead, diff }
        })
      }
      const finishInTurn = async (turn?: MergeTurn, checked?: FinishCheckedMerge): Promise<MergeResult> => {
        if (checked) {
          try {
            return await checked(turn)
          } catch (error) {
            if (!(error instanceof CheckedBaseMoved)) throw error
            recheckedMain = true
          }
        }
        const finished = await run(turn, false, checked !== undefined)
        if ('finish' in finished) throw new Error('Merge completion requires its project turn.')
        return finished
      }
      const runInTurn: NonNullable<MergeOptions['runAttempt']> = async (run, validate, waiting, fullTime, beforeTake) => {
        const finishWait = mergePhase(telemetry, 'project-queue', { base, head: head ?? undefined, approvalAt })
        let entered = false
        try {
          return await options.runAttempt!(turn => {
            entered = true
            finishWait()
            return run(turn)
          }, validate, waiting, fullTime, beforeTake, mergeAttemptId)
        } finally {
          if (!entered) finishWait(signal?.aborted ? 'stopped' : 'failed')
        }
      }
      if (options.beforeTurn && options.runAttempt) {
        validate()
        options.beforeTurn()
        const checked = await run(undefined, true)
        result = 'finish' in checked
          ? await runInTurn(turn => finishInTurn(turn, checked.finish), validate, options.waitingToRetry, fullTime, checked.beforeTake)
          : checked
      } else {
        result = await (options.runAttempt ? runInTurn(finishInTurn, validate, options.waitingToRetry, fullTime) : finishInTurn())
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
      const reason = error instanceof Error ? error.message : String(error)
      if (error instanceof MergeTurnOverrun && head) {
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
      if (error instanceof MergeBaseMoved) {
        consecutiveBaseMoves += 1
        const { log, fields = mergeJournal(task) } = options.checkTurn ?? {}
        log?.write('info', 'merge.base_moved', { ...fields, data: { attempt } })
        if (consecutiveBaseMoves === 5) {
          finished('blocked', MERGE_BASE_MOVED_STOP)
          return MERGE_BASE_MOVED_BLOCK
        }
        finished('blocked', MERGE_BASE_MOVED, 0)
        options.waitingToRetry?.(MERGE_BASE_MOVED)
        retryingBaseMove = true
        attempt += 1
        limit += 1 // A host merge race has its own retry budget.
        continue
      }
      consecutiveBaseMoves = 0
      if (error instanceof RecheckTogether) {
        retriedTogether = true
        recheckedMain = true
        retryingBaseMove = true
        finished('blocked', MERGE_BASE_MOVED, 0)
        options.waitingToRetry?.(MERGE_BASE_MOVED)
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
        settingsRerun = true
        compared.clear()
        continue
      }
      if (error instanceof MergeChecksNeedIdleRetry) {
        if (!stillApproved()) {
          finished('blocked', TASK_CHANGED)
          return `Waiting for you: ${TASK_CHANGED}`
        }
        if (idleRetry || attempt >= limit) {
          finished('blocked', reason)
          return reason
        }
        idleRetry = true
        checksTried = true
        finished('blocked', reason, 10 * 60_000)
        options.waitingToRetry?.(`${reason}. Retrying in 10 minutes.`)
        options.retried?.(reason, attempt)
        await pause(10 * 60_000)
        if (signal?.aborted) return 'Merge stopped by the person.'
        if (!stillApproved()) return `Waiting for you: ${TASK_CHANGED}`
        attempt += 1
        continue
      }
      if (error instanceof MergeChecksOutsideTest) {
        if (!stillApproved()) {
          finished('blocked', TASK_CHANGED)
          return 'Waiting for you: ' + TASK_CHANGED
        }
        if (checksTried || attempt >= limit) {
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
    finished(result.outcome, result.outcome === 'blocked' ? result.notice : null)
    return result.notice
  }
}

/** One try of the merge, including any comparison against the base. */
async function mergeOnce(folder: string, project: Project, task: Task, review: TaskReview, nodeId: string, github: typeof hostGithub, validate: () => void, acceptedHead: string | undefined, options: MergeOptions & { recheckedMain: boolean }, whenIdle: boolean, compared: Set<string>, settingsRerun: boolean, precheck: boolean, recheck: boolean, observedHead: (head: string) => void, validateBranch: (head: string, diff: string) => void): Promise<MergeResult | { finish: FinishCheckedMerge; beforeTake: (signal: AbortSignal) => Promise<void> }> {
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
    if (pr.mergeable === false) conflict('the pull request has conflicts with the default branch')
    if (acceptedHead && pr.mergeable !== true) wait('GitHub is still checking whether the pull request can merge')
    if (acceptedHead) await requireGithubChecks(repo, pr.head.sha, github)
    await command(['fetch', 'origin'])
    const baseName = await defaultBranch(repo, github)
    if (pr.base.ref !== baseName) wait('pull request does not target the default branch')
    const base = await command(['rev-parse', remoteBranch(baseName)])
    candidate.base = base
    options.observedBase?.(base)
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
    for (const path of paths) if (['perkos.json', 'package.json', ...(project.mergeSensitivePaths ?? DEFAULT_SENSITIVE_PATHS)].some(glob => matchesGlob(path.toLowerCase(), glob.toLowerCase()))) manual(`changes ${path} (a sensitive path)`)
    const stats = await command(['diff', '--numstat', ancestor, head])
    const { lines, binary } = countNumstat(stats)
    if (binary) manual('the size of a binary change cannot be counted')
    if (lines > (project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES)) manual(`${lines} changed lines, over the ${project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES}-line limit`)
    const diff = await command(['diff', '--unified=0', ancestor, head])
    if (looksSecret(diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n'))) wait('secret scan: added lines contain a possible secret')
    const checksToRun = await readChecks(folder, undefined, async name => {
      const result = await runGit(folder, ['show', base + ':' + name])
      return result.code === 0 ? result.stdout : undefined
    })
    if (checksToRun.length === 0) wait('checks: no project checks configured')
    const { log, fields = mergeJournal(task) } = options.checkTurn ?? {}
    const full = project.access === 'full'
    finishPreflight()
    checkoutStarted = true
    const tree = await measureMergePhase(options.checkTurn, 'checkout', candidate, async () => {
      await command(['worktree', 'prune'])
      temporary = await makeMergeTemp('perkos-merge-')
      await command(['worktree', 'add', '--detach', temporary, base])
      const merged = await runGit(temporary, ['merge', '--no-commit', '--no-ff', head])
      if (merged.code !== 0) conflict('conflicts with the default branch')
      return candidate.tree = await command(['write-tree'], temporary)
    })
    const baseTree = await command(['rev-parse', base + '^{tree}'])
    if (tree === baseTree) throw new EmptyMerge()
    const progress = options.mergeTurn?.progress
    progress?.()
    const onFinished = checkJournal(log, fields, { kind: 'merge', tree })
    const failures = new Map<TaskProof, { output: string | undefined; files: Parameters<CheckFinished>[3]; outsideTest?: OutsideTestError }>()
    const reportChecks = (note: string) => options.reusedChecks?.(
      [options.recheckedMain ? 'Merge checks ran again because main moved.' : '', note].filter(Boolean).join('\n'),
    )
    await validateChecks()
    let groupPassed = false
    const record = options.groupProof?.(head)
    if (record && await groupCovers(folder, record, base, head, signal)) {
      await validateChecks()
      groupPassed = true
      mergePhase(options.checkTurn, 'proof', { ...candidate, tree: record.tree, proofSource: 'group' })()
      options.reusedChecks?.(record.note)
      log?.write('info', 'merge.group_reused', { ...fields, data: { tree: record.tree, heads: record.heads.length } })
    } else {
      reportChecks('')
    }
    const followers = !groupPassed && (precheck || options.mergeTurn) ? options.groupFollowers?.() : undefined
    if (!precheck && options.mergeTurn && followers?.length) throw new RecheckTogether()
    if (recheck && !groupPassed) options.waitingToRetry?.(MERGE_BASE_MOVED)
    if (followers?.length) {
      const chain = await mergeChain(folder, base, [head, ...followers], { skipConflicts: true, signal })
      if (chain?.heads[0] === head && chain.heads.length > 1) {
        const { heads, tree } = chain
        const startGroup = options.groupStarted && (() => options.groupStarted?.(chain.heads.slice(1)))
        let waited = false
        startGroup?.()
        const peerGroupPassed = await options.peerChecks?.({ base, head: heads.at(-1)!, tree, full, heads, ...(fields.mergeAttemptId ? { mergeAttemptId: fields.mergeAttemptId } : {}) }, options.mergeTurn, options.checkTurn?.ready)
        groupPassed = peerGroupPassed || await checkGroup({
          folder, projectRoot: project.folder ?? folder, base, chain, checks: checksToRun, full,
          checkMinutes: project.checkMinutes, cache: options.checkCache,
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
        })
        await validateChecks()
        const others = heads.length - 1
        if (groupPassed) mergePhase(options.checkTurn, 'proof', { base, head, tree, scope: 'group', proofSource: peerGroupPassed ? 'peer' : 'local-group' })()
        log?.write('info', 'merge.group_checked', { ...fields, data: { tree, heads: heads.length, passed: groupPassed } })
        options.groupChecked?.({ base, heads, tree, passed: groupPassed })
        if (!groupPassed) throw new GroupChecksFailed('Merge checks failed for the approved tasks checked together. Checking this task alone.')
        reportChecks(`Merge checks ran once for this task and ${others} more approved tasks.`)
      }
    }
    const cached = !groupPassed && !settingsRerun && options.checkCache &&
      await canReuseSetup(temporary!, project.folder ?? folder, full) &&
      await reuseChecks(temporary!, tree, checksToRun, full, options.checkCache, signal, onFinished)
    if (cached) {
      await validateChecks()
      reportChecks(cached.map(check => `${check.label} · ${check.note}`).join('\n'))
    }
    const peerPassed = !groupPassed && !cached && (precheck || options.mergeTurn) && await options.peerChecks?.({ base, head, tree, full,
      ...(!settingsRerun ? { reuseLocalProof: true } : {}), ...(fields.mergeAttemptId ? { mergeAttemptId: fields.mergeAttemptId } : {}) }, options.mergeTurn, options.checkTurn?.ready)
    if (peerPassed) mergePhase(options.checkTurn, 'proof', { ...candidate, proofSource: 'peer' })()
    const blocked = groupPassed || cached || peerPassed ? undefined : await checkLine.run({ code: task.code ?? task.id, ...options.checkTurn, fields, kind: 'merge', whenIdle }, async ({ workers }) => {
      await validateChecks()
      progress?.()
      const setup = await prepareMergeChecks({ projectRoot: project.folder ?? folder, worktreePath: temporary!, signal: options.checkTurn?.signal, allow: cmd => full || isSafeSetup(cmd), onFinished: checkJournal(log, fields, { phase: 'setup', kind: 'merge', tree }) })
      await validateChecks()
      progress?.()
      if (setup === 'skipped') wait('checks: dependency setup needs permission')
      const checks = await runChecks({
        folder: temporary!, base, cache: options.checkCache, proofProducer: 'merge', fresh: settingsRerun, expectedTree: tree, checks: checksToRun, full, checkMinutes: project.checkMinutes, retryUntouchedInPlace: false, workers, measureWorkers: true, signal: options.checkTurn?.signal,
        diagnoseUntouched: whenIdle,
        ...(options.filesRetried === undefined ? {} : { onRetried: options.filesRetried }),
        onLine: progress,
        onFinished: (check, duration, output, files, startLoad, outsideTest, metrics) => {
          progress?.()
          onFinished(check, duration, output, files, startLoad, outsideTest, metrics)
          if (check.status === 'failed') failures.set(check, { output, files, outsideTest })
        },
      })
      await validateChecks()
      reportChecks(checks.flatMap(check => check.reusedFrom === undefined ? [] : [`${check.label} · ${check.note}`]).join('\n'))
      retryTimedOutCheck(checks, 'Merge checks')
      const failed = checks.flatMap((check, index) => check.status === 'passed' ? [] : [{ check, index, ...failures.get(check) }])
      if (failed.length === 0) return undefined
      const startupFailures = failed.map(failure => !failure.files && checkStartupError(failure.output))
      const outsideTest = failed[0]?.outsideTest
      if (outsideTest && failed.every((failure, index) => failure.outsideTest !== undefined && !startupFailures[index])) {
        throw new MergeChecksOutsideTest({
          error: String(redact(outsideTest.error)).replace(/[.!?]+$/, ''),
          file: String(redact(outsideTest.file)),
        })
      }
      options.failed?.(failed.map(({ index: _index, outsideTest: _outsideTest, ...failure }) => failure))
      const labels = failed.map(({ check }) => check.label)
      if (failed.every(({ files }) => files !== undefined && files.own.length === 0 && files.untouched.length > 0)) {
        const names = new Set(failed.flatMap(({ files }) => files?.untouched ?? []))
        throw new MergeChecksNeedIdleRetry(`Merge checks failed in tests this task did not change: ${[...names].join(', ')}`)
      }
      const failedCommands = failed.map(({ index }) => checksToRun[index]!)
      const comparison = JSON.stringify([base, failedCommands])
      if (!compared.has(comparison) && failed.every(({ check, files }) => check.status === 'failed' && !files?.own.length)) {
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
                const startupError = !files && checkStartupError(raw)
                if (startupError) startupErrors.set(check, startupError)
                for (const line of (raw ?? '').split('\n')) considerLine(line)
                if (currentError?.priority) firstError ??= currentError.line
                firstOutput ??= currentError?.line
              }
              currentError = undefined
            },
          })
          await validateChecks()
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
      return wait(`checks: ${labels.join(', ')}`)
    })
    signal?.throwIfAborted()
    if (blocked !== undefined) return { outcome: 'blocked', notice: blocked }
    if ((await runGit(temporary!, ['diff', '--quiet'])).code !== 0 || await command(['write-tree'], temporary) !== tree) wait('checks changed tracked files')
    const finish: FinishCheckedMerge = turn => measureMergePhase(options.checkTurn, 'finalization', candidate, async () => {
      turn?.assertHeld()
      validate()
      // The checked tree was made from this head and base. Read the base again with the turn held.
      const current = JSON.parse(await github(['api', `repos/${repo}/git/ref/heads/${baseName}`]))
      const currentPr = JSON.parse(await github(['api', prRoute]))
      if (currentPr.head.sha !== head) wait(BRANCH_CHANGED)
      if (currentPr.state === 'closed' && currentPr.merged === true) return { outcome: 'already_merged', notice: 'Already merged' }
      if (currentPr.state !== 'open' || currentPr.base.ref !== baseName) wait('pull request identity changed')
      if (current.object.sha === head || currentPr.base.sha === head) throw new EmptyMerge()
      if (acceptedHead) await requireGithubChecks(repo, head, github)
      await validateChecks(turn?.signal)
      turn?.assertHeld()
      turn?.progress?.()
      if (current.object.sha !== base) {
        if (precheck) throw new CheckedBaseMoved()
        wait('default branch changed during checks')
      }
      const raw = await measureMergePhase(options.checkTurn, 'github-merge', candidate, () => github(['api', '--method', 'PUT', `repos/${repo}/pulls/${pr.number}/merge`, '-f', 'merge_method=merge', '-f', `sha=${head}`])).catch(error => {
        if (isMergeBaseMoved(error instanceof Error ? error.message : String(error))) throw new MergeBaseMoved()
        throw error
      })
      const result = JSON.parse(raw)
      if (result.merged !== true && typeof result.message === 'string' && isMergeBaseMoved(result.message)) throw new MergeBaseMoved()
      if (result.merged !== true) wait('GitHub refused the merge')
      options.checksMerged?.(checksToRun.length)
      return { outcome: 'merged', notice: `Merged by PerkOS Runtime after ${review.agentName}'s review` }
    })
    const beforeTake = async (activeSignal: AbortSignal) => {
      const latest = JSON.parse(await untilStopped(github(['api', prRoute]), activeSignal))
      if (latest.state !== 'open') return
      if (latest.head.sha && latest.base.sha === latest.head.sha) throw new EmptyMerge()
      if (latest.base.sha && latest.base.sha !== base) throw new MergeBaseMoved()
    }
    return precheck ? { finish, beforeTake } : await finish(options.mergeTurn)
  } catch (error) {
    if (!checkoutStarted) finishPreflight(signal?.aborted ? 'stopped' : 'failed')
    throw error
  } finally {
    // Both removals update the same repository's worktree metadata.
    if (temporary !== undefined) await removeCheckWorktree(folder, temporary, options.checkTurn, candidate)
    if (baseWorktree !== undefined) await removeCheckWorktree(folder, baseWorktree, options.checkTurn, comparisonCandidate)
  }
}
