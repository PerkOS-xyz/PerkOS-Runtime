import type { Context } from '@deepseek-ai/cordis'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { availableParallelism, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkLine } from './check-line'
import { git, gitFresh, githubRepo } from './git'
import { MAIN_TEST_RUN_MS, type MainTestResult } from './main-test-call'
import { redact } from './log'
import { withRunTemp } from './run-temp'
import { runShell } from './shell'
import { isSafeSetup, runWorktreeSetup } from './worktree-setup'
import type {} from '../plugins/node-load/sampler'

/** Run only the requested Vitest file from the Runtime repository's main branch. */
export async function checkTestOnMain(ctx: Context, projectId: string, file: string): Promise<MainTestResult | undefined> {
  if (!/^(?:[\w@-][\w@.-]*\/)*[\w@-][\w@.-]*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) return
  const folder = ctx.projects.project(projectId)?.folder
  const repo = githubRepo(ctx.nodes.updateOrigin)?.toLowerCase()
  const work = ctx.get('work')
  const storage = work?.workFolder
  const paused = () => ctx.nodes.updater?.updating || ctx.get('brakes')?.stopped || work?.diskHold !== undefined || storage?.available() === false
  if (!folder || !repo || paused() || work?.computerBusy() || checkLine.running > 0 || checkLine.depth > 0
    || (loadavg()[0] ?? 0) / availableParallelism() > 0.8
    || (ctx.get('nodeLoad')?.read().latest?.cpuBusy ?? 0) >= 75) return

  const signal = AbortSignal.timeout(MAIN_TEST_RUN_MS)
  return checkLine.run<MainTestResult | undefined>({ code: 'test on main', whenIdle: true, signal }, async ({ workers }) => {
    if (paused()) return
    const origin = await git(folder, ['remote', 'get-url', 'origin'], undefined, signal)
    if (origin.code !== 0 || githubRepo(origin.stdout)?.toLowerCase() !== repo) return
    const ref = 'refs/remotes/origin/main'
    const fetched = await git(folder, ['fetch', 'origin', `+refs/heads/main:${ref}`], undefined, signal)
    if (fetched.code !== 0) return
    const head = await gitFresh(folder, ['rev-parse', '--verify', ref], undefined, signal)
    const commit = head.stdout.trim()
    if (head.code !== 0 || !/^[a-f0-9]{40,64}$/.test(commit)) return

    const root = storage?.workTmp() ?? await realpath(tmpdir())
    const npmCache = storage?.npmCache()
    if (paused()) return
    return withRunTemp({ root, kind: 'main-test', ...(npmCache === undefined ? {} : { npmCache }) }, async temporary => {
      const checkout = join(temporary, 'main')
      try {
        const added = await git(folder, ['worktree', 'add', '--detach', checkout, commit], undefined, signal)
        if (added.code !== 0) return
        const target = join(checkout, file)
        if (!(await lstat(target)).isFile()) return
        const setup = await runWorktreeSetup({ projectRoot: folder, worktreePath: checkout, signal, allow: isSafeSetup })
        const activity = work?.load()
        if (setup === 'skipped' || paused() || checkLine.running > 1 || checkLine.depth > 0
          || (activity && activity.agents + activity.reviews + activity.merges + activity.queued > 0)) return

        const load = loadavg()
        const at = Date.now()
        const run = await runShell({
          command: `node node_modules/vitest/vitest.mjs run --maxWorkers=${workers} --reporter=default --reporter=json --outputFile.json=../result.json ./${file}`,
          cwd: checkout, env: { CI: '1' }, signal,
        })
        if (run.timedOut || signal.aborted) return
        const report = JSON.parse(await readFile(join(temporary, 'result.json'), 'utf8')) as {
          success?: boolean
          numPassedTests?: number
          testResults?: Array<{ name: string; status: string; message?: string }>
        }
        const test = report.testResults?.[0]
        if (report.testResults?.length !== 1 || !test || resolve(checkout, test.name) !== target) return
        const status = run.code === 0 && report.success === true && test.status === 'passed' && (report.numPassedTests ?? 0) > 0 ? 'passed'
          : run.code === 1 && report.success === false && test.status === 'failed' ? 'failed' : undefined
        if (status) return { status, commit, load, at, output: String(redact((test.message || run.output).slice(-900))) }
      } finally {
        await git(folder, ['worktree', 'remove', '--force', checkout])
      }
    })
  }).catch(() => { // Silent: An error leaves the peer result unavailable, so the caller uses the existing fix-task flow.
    return undefined
  })
}
