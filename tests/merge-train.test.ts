import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CheckLine } from '../src/main/core/check-line'
import * as repository from '../src/main/core/git'
import { untilStopped, type MergeCheckInput } from '../src/main/core/merge-check-computer'
import type { MergeTurnStore } from '../src/main/core/merge-turn'
import { mergeReviewedTask } from '../src/main/core/reviewer-merge'
import * as shell from '../src/main/core/shell'
import { Work } from '../src/main/core/work'
import type { Project, Task, TaskReview } from '../src/shared/contract'

const pool = vi.hoisted(() => ({ scope: undefined as AsyncLocalStorage<CheckLine> | undefined }))
vi.mock('../src/main/core/check-line', async importOriginal => {
  const original = await importOriginal<typeof import('../src/main/core/check-line')>()
  return { ...original, checkLine: new Proxy(original.checkLine, {
    get(fallback, key) {
      const line = pool.scope?.getStore() ?? fallback
      const value = Reflect.get(line, key)
      return typeof value === 'function' ? value.bind(line) : value
    },
  }) }
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt']
type Rpc = (id: string, method: string, args: unknown[]) => Promise<unknown>

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it.each(['passes', 'out of order', 'followers already waiting', 'person approves', 'third fails', 'main moves', 'setting off', 'one computer'])('runs the approved merge line when %s', async scenario => {
  const parallel = scenario !== 'setting off' && scenario !== 'one computer'
  const waitingFollowers = scenario === 'followers already waiting'
  const person = scenario === 'person approves' || waitingFollowers
  const dir = mkdtempSync(join(tmpdir(), 'perkos-merge-train-'))
  const gates = files.map(gate)
  const latePeer = gate()
  const rebuilt = gate()
  const releaseChecks = () => {
    for (const gate of gates) gate.resolve()
    rebuilt.resolve()
  }
  let run: Promise<void> | undefined
  try {
    git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin')
    const origin = join(dir, 'origin')
    git(dir, 'clone', '-q', origin, 'studio')
    const studio = join(dir, 'studio')
    git(studio, 'config', 'user.name', 'Test')
    git(studio, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(studio, 'perkos.json'), JSON.stringify({ checks: ['node -e "process.exit(0)"'] }))
    git(studio, 'add', 'perkos.json')
    git(studio, 'commit', '-qm', 'Configure checks')
    git(studio, 'push', '-qu', 'origin', 'main')
    const base = git(origin, 'rev-parse', 'main')
    git(dir, 'clone', '-q', origin, 'laptop')
    const laptop = join(dir, 'laptop')
    // Resolve GitHub's repository identity while keeping Git traffic in the fixture.
    const runGit = repository.git
    let followerPreflight = false
    vi.spyOn(repository, 'git').mockImplementation((folder, args, ...rest) => {
      const command = args.join(' ')
      if (waitingFollowers && folder === join(dir, 'task-2') && command === 'fetch origin') followerPreflight = true
      if (folder === laptop && command === 'remote get-url origin') {
        return Promise.resolve({ code: 0, stdout: 'https://github.com/a/b.git', stderr: '' })
      }
      return runGit(folder, args, ...rest)
    })
    const project: Project = {
      id: 'p', orgId: 'o', name: 'P', goal: '', folder: studio, review: person ? 'person' : 'reviewer', access: 'full',
      merger: { nodeId: 'studio', agentId: 'reviewer', name: 'Mac Studio' }, mergingOrder: ['laptop', 'studio'],
      mergeTrain: scenario === 'setting off' ? false : undefined, mergeAfterApproval: person, createdAt: 1, updatedAt: 1,
    }
    const board: Task[] = files.map((file, index) => {
      const id = String(index + 1)
      const branch = 'task-' + id
      const worktree = join(dir, branch)
      git(studio, 'worktree', 'add', '-qb', branch, worktree, base)
      writeFileSync(join(worktree, file), branch)
      git(worktree, 'add', file)
      git(worktree, 'commit', '-qm', branch)
      git(worktree, 'push', '-q', 'origin', branch)
      return {
        id, projectId: project.id, name: branch, prompt: '', agentId: 'author', ownerNode: 'studio',
        branch, worktree, pr: `https://github.com/a/b/pull/${id}`, pushRepo: 'a/b', status: 'Review',
        dispatchState: 'awaiting_merge', priority: 'Medium', createdAt: 1, updatedAt: 1,
        approvalBy: person ? 'person' : 'reviewer', reviewedAt: index + 1, approvedHead: git(worktree, 'rev-parse', 'HEAD'),
        ...(person && { mergeApproval: { at: index + 1 } }),
        reviewTree: git(worktree, 'rev-parse', 'HEAD^{tree}'),
      }
    })
    const studioLine = new CheckLine(), laptopLine = new CheckLine()
    studioLine.choose(2)
    laptopLine.choose(2)
    const scope = pool.scope = new AsyncLocalStorage<CheckLine>()
    const main = () => git(origin, 'rev-parse', 'main')
    const landed: { id: string; tree: string; parent: string }[] = []
    const recordLand = (head: string, parent: string) => {
      expect(held).toBe(true)
      expect(git(origin, 'rev-parse', 'main^1')).toBe(parent)
      const member = board.find(task => task.approvedHead === head)!
      landed.push({ id: member.id, parent, tree: git(origin, 'rev-parse', 'main^{tree}') })
    }
    const github = async (args: string[]) => {
      const route = args.find(arg => arg.startsWith('repos/'))
      if (route === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
      if (route === 'repos/a/b/git/ref/heads/main') return JSON.stringify({ object: { sha: main() } })
      if (route?.endsWith('/check-runs?per_page=100')) return JSON.stringify({ total_count: 1, check_runs: [{ conclusion: 'success' }] })
      if (route?.endsWith('/status')) return JSON.stringify({ total_count: 0 })
      const match = /^repos\/a\/b\/pulls\/(\d+)(\/merge)?$/.exec(route ?? '')
      if (!match) throw new Error(`Unexpected GitHub request ${route}`)
      const task = board[Number(match[1]) - 1]!
      if (args.includes('PUT')) {
        const parent = main()
        git(studio, 'pull', '-q', '--ff-only')
        git(studio, 'merge', '-q', '--no-ff', '--no-edit', task.approvedHead!)
        git(studio, 'push', '-q', 'origin', 'main')
        recordLand(task.approvedHead!, parent)
        return JSON.stringify({ merged: true })
      }
      const merged = landed.some(merge => merge.id === task.id)
      const repo = { full_name: 'a/b' }
      return JSON.stringify({
        number: Number(task.id), state: merged ? 'closed' : 'open', merged, mergeable: true, mergeable_state: 'clean',
        head: { ref: task.branch, sha: task.approvedHead, repo }, base: { ref: 'main', repo },
      })
    }
    const checked: { files: string[]; after: string; tree: string; computer: string }[] = []
    const active = new Set<number>()
    let held = false
    let takes = 0
    let releases = 0
    const turns: MergeTurnStore = {
      async take(expiresAt) {
        expect(held).toBe(false)
        if (!parallel) expect(active.size).toBe(0)
        takes += 1
        held = true
        return { lease: { version: 'turn', expiresAt } }
      },
      async release() { held = false; releases += 1 },
    }
    vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd, signal }) => {
      expect(held).toBe(false)
      const present = files.filter(file => existsSync(join(cwd, file)))
      checked.push({ files: present, after: main(), tree: git(cwd, 'write-tree'),
        computer: scope.getStore() === studioLine ? 'Mac Studio' : 'Laptop' })
      const position = present.length
      active.add(position)
      try {
        if (parallel && checked.length <= 4) await untilStopped(gates[position - 1]!.promise, signal!)
        if (scenario === 'main moves' && checked.length > 4) await untilStopped(rebuilt.promise, signal!)
        const code = scenario === 'third fails' && present.includes('c.txt') ? 1 : 0
        return { code, signal: null, timedOut: false, output: code ? 'FAIL third.test.ts' : '' }
      } finally {
        active.delete(position)
      }
    })
    const projects = {
      board: () => board, task: (id: string) => board.find(task => task.id === id), owns: () => true,
      recordMergeTrain: (_id: string, entries: { id: string; state: Task['mergeTrain'] | null }[]) => {
        for (const { id, state } of entries) projects.task(id)!.mergeTrain = state ?? undefined
      },
    }
    const linked = { id: 'laptop', name: 'Laptop', state: 'online' }
    const local = { id: 'studio', name: 'Mac Studio', state: 'online' }
    const computer = (self: typeof local, folder: string, nodes: (typeof local)[], call?: Rpc): Work =>
      Object.assign(Object.create(Work.prototype), {
        ctx: { projects: { ...projects, project: () => ({ ...project, folder }) }, get: () => undefined,
          nodes: { self: () => self, list: () => nodes, call }, oplog: { write: () => {}, changedAt: () => new Map() } },
        gone: () => false, braked: () => false, workFolderReady: () => true, workFinished: () => {},
        peerMergeJobs: new Map(), peerMergeReservations: new Map(), testedTrains: new Map(),
        mergeTrains: new Map(), retiringMergeTrains: new Map(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(),
        mergeLineHolder: new Map(), mergeWaitNotifications: new Map(), recentMergeCheckTime: async () => undefined,
        mergeOptions: (task: Task, controller: AbortController) => ({ checkTurn: { code: task.id, signal: controller.signal } }),
        inTaskStep: (_id: string, _kind: string, job: () => Promise<unknown>) => job(),
      })
    const peer = computer(linked, laptop, [])
    const rpc = vi.fn(async (_id: string, method: string, args: unknown[]) => scope.run(laptopLine, async () => {
      if (method === 'tasks.mergeCheckComputer') return args[2] === true ? peer.mergeCheckComputer(project.id, true, true) : undefined
      const [id, token, expires, input] = args as [string, string, number, MergeCheckInput | undefined]
      if (waitingFollowers && id === '4' && input?.train) await latePeer.promise
      return peer.peerMergeCheck(local.id, id, token, expires, input)
    }))
    const work = computer(local, studio, scenario === 'one computer' ? [] : [linked], rpc)
    Object.assign(work, {
      github, mergeTurnStore: () => turns,
      trainAdvance: async (folder: string, _repo: string, branch: string, parent: string, commit: string) => {
        if (main() !== parent) return 'moved'
        git(folder, 'push', '-q', 'origin', commit + ':refs/heads/' + branch)
        recordLand(git(folder, 'rev-parse', commit + '^2'), parent)
        return 'advanced'
      },
    })
    const notices: string[] = []
    const queued = new Set<string>()
    const merge = async (task: Task) => {
      const review = { state: 'approved', agentId: 'reviewer', agentName: 'Reviewer', finishedAt: task.reviewedAt } as TaskReview
      const notice = await work['inMergeLine'](task, options => mergeReviewedTask(task.worktree!, project, task, review,
        local.id, github, () => task.status === 'Review', person ? task.approvedHead : undefined, {
          ...options, waitingToRetry: (_notice, wait?: Task['mergeTurnWait']) => { if (wait?.holder) queued.add(task.id) },
        }))
      notices[Number(task.id) - 1] = notice
      task.status = notice.startsWith('Merged by ') ? 'Done' : 'In progress'
    }
    run = scope.run(studioLine, async () => {
      if (!waitingFollowers) {
        for (const task of board) await merge(task)
        return
      }
      const followers = Promise.all(board.slice(1).map(merge))
      try {
        await expect.poll(() => queued.size).toBe(3)
      } finally {
        await Promise.all([merge(board[0]!), followers])
      }
    })
    const waitForRelease = (count: number) => expect.poll(() => releases, { timeout: 10_000 }).toBe(count)
    const initialChecks = () => checked.slice(0, 4).sort((a, b) => a.files.length - b.files.length)
    let moved: string | undefined
    if (parallel) {
      const running = waitingFollowers ? 3 : 4
      await expect.poll(() => active.size, { timeout: 10_000 }).toBe(running)
      expect(takes).toBe(0)
      expect([studioLine.running, laptopLine.running]).toEqual([2, running - 2])
      expect(initialChecks().map(({ files: present, computer, after }) => [present, computer, after])).toEqual(
        files.slice(0, running).map((_, index) => [files.slice(0, index + 1), index < 2 ? 'Mac Studio' : 'Laptop', base]))
      expect(board.map(task => task.mergeTrain)).toEqual(files.map((_, index) => expect.objectContaining({
        position: index + 1, size: 4, computer: index < 2 ? 'Mac Studio' : 'Laptop', state: 'checking',
      })))
      if (scenario === 'passes' || waitingFollowers) {
        gates[0]!.resolve()
        await waitForRelease(1)
        expect(landed.map(result => result.id)).toEqual(['1'])
        expect([...active].sort()).toEqual(waitingFollowers ? [2, 3] : [2, 3, 4])
        expect(held).toBe(false)
        expect(takes).toBe(1)
        if (waitingFollowers) {
          // The peer gets this request after the first card has left the approval line and its commit is on main.
          await expect.poll(() => board[0]?.status).toBe('Done')
          const prefix = main()
          latePeer.resolve()
          await expect.poll(() => checked.length, { timeout: 10_000 }).toBe(4)
          expect(checked[3]).toMatchObject({ after: prefix, files, computer: 'Laptop' })
          await expect.poll(() => followerPreflight, { timeout: 10_000 }).toBe(true)
          expect([...active].sort()).toEqual([2, 3, 4])
          expect(takes).toBe(1)
          expect(held).toBe(false)
          gates[1]!.resolve()
          await waitForRelease(2)
          expect(landed.map(result => result.id)).toEqual(['1', '2'])
          expect([...active].sort()).toEqual([3, 4])
          expect(held).toBe(false)
          expect(takes).toBe(2)
        }
      }
      if (scenario === 'out of order') {
        gates[3]!.resolve()
        gates[1]!.resolve()
        await expect.poll(() => [board[1]?.mergeTrain?.state, board[3]?.mergeTrain?.state], { timeout: 10_000 }).toEqual(['passed', 'passed'])
        expect(landed).toEqual([])
        expect(takes).toBe(0)
        gates[0]!.resolve()
        await waitForRelease(2)
        expect(landed.map(result => result.id)).toEqual(['1', '2'])
        expect([...active]).toEqual([3])
        expect(takes).toBe(2)
      }
      if (scenario === 'main moves') {
        writeFileSync(join(studio, 'elsewhere.txt'), 'An outside change')
        git(studio, 'add', 'elsewhere.txt')
        git(studio, 'commit', '-qm', 'Advance main outside PerkOS')
        git(studio, 'push', '-q', 'origin', 'main')
        moved = main()
        await expect.poll(() => checked.length, { timeout: 15_000 }).toBe(8)
        expect(takes).toBe(0)
      }
    }
    releaseChecks()
    await run
    expect(held).toBe(false)
    expect(board.every(task => !task.mergeTrain)).toBe(true)
    expect(landed.map(result => result.id)).toEqual(scenario === 'third fails' ? ['1', '2', '4'] : ['1', '2', '3', '4'])
    expect(takes).toBe(landed.length)
    expect(releases).toBe(takes)
    if (scenario === 'third fails') {
      expect(notices[2]).toBe('Merge train checks failed in the project suite on Laptop.')
      expect(checked.slice(4)).toEqual([expect.objectContaining({ files: ['a.txt', 'b.txt', 'd.txt'], after: landed[2]!.parent })])
    } else if (scenario === 'main moves') {
      expect(checked.slice(4).map(check => check.after)).toEqual(Array(4).fill(moved))
      expect(landed[0]?.parent).toBe(moved)
    } else {
      expect(checked).toHaveLength(4)
    }
    const finalChecks = moved ? checked.slice(4) : checked
    for (const { id, tree } of landed) {
      const file = files[Number(id) - 1]
      const matching = finalChecks.filter(check => check.files.at(-1) === file).at(-1)
      expect(tree).toBe(matching?.tree)
    }
    if (!parallel) {
      expect(checked.map(check => check.after)).toEqual(landed.map(result => result.parent))
      expect(rpc.mock.calls.some(([, method, args]) => method === 'tasks.peerMergeCheck' && args[3] !== undefined)).toBe(false)
    }
  } finally {
    latePeer.resolve()
    releaseChecks()
    await run?.catch(() => undefined)
    pool.scope = undefined
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  }
}, 40_000)
