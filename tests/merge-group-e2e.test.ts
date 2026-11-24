import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { mergeReviewedTask } from '../src/main/core/reviewer-merge'
import * as shell from '../src/main/core/shell'
import type { MergeGroup, Project, ReviewRecord, Task } from '../src/shared/contract'
import { followersInLine, passedGroup } from '../src/shared/merge-group-line'

vi.setConfig({ testTimeout: 60_000 })

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const computer = 'owner'
const files = ['first.txt', 'second.txt', 'third.txt']
const project: Project = {
  id: 'p', orgId: 'o', name: 'P', goal: '', review: 'reviewer', access: 'full', createdAt: 1, updatedAt: 1,
}

it.each([
  { scenario: 'all approvals stay in line', sendBack: false, failGroup: false, order: [1, 2, 3], checksAfter: [[]] },
  { scenario: 'the second approval is sent back', sendBack: true, failGroup: false, order: [1, 3], checksAfter: [[], [1]] },
  { scenario: 'the combined check fails', sendBack: false, failGroup: true, order: [1, 2, 3], checksAfter: [[], [], [1], [1, 2]] },
  { scenario: 'a train passes', train: true, order: [1, 2, 3], checksAfter: [[]] },
  { scenario: 'a train member fails', train: true, badMember: true, order: [1, 3], checksAfter: [[], [], [], []] },
  { scenario: 'a train member conflicts', train: true, conflict: true, order: [1, 3], checksAfter: [[]] },
  { scenario: 'main moves at the guarded update', train: true, leaseMoves: true, order: [1, 2, 3], checksAfter: [[], []] },
  { scenario: 'main moves during a train check', train: true, mainMoves: true, order: [1, 2, 3], checksAfter: [[], []] },
  { scenario: 'a branch moves during a train check', train: true, branchMoves: true, order: [1, 3], checksAfter: [[], []] },
])('merges approved tasks when $scenario', async ({ sendBack, failGroup, order, checksAfter, train, badMember, conflict, mainMoves, leaseMoves, branchMoves }) => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-group-e2e-'))
  try {
    git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin')
    const origin = join(dir, 'origin')
    const clone = (name: string) => {
      git(dir, 'clone', '-q', 'origin', name)
      const checkout = join(dir, name)
      git(checkout, 'config', 'user.name', 'Test')
      git(checkout, 'config', 'user.email', 'test@example.com')
      return checkout
    }
    const repo = clone('repo')
    writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks: ['node -e "process.exit(0)"'] }))
    git(repo, 'add', 'perkos.json')
    git(repo, 'commit', '-qm', 'Configure checks')
    const base = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'push', '-qu', 'origin', 'main')

    const board: Task[] = files.map((file, index) => {
      const approval = index + 1
      const branch = `task-${approval}`
      git(repo, 'switch', '-qc', branch, base)
      writeFileSync(join(repo, file), `${branch}\n`)
      if (conflict && index < 2) writeFileSync(join(repo, files[1]!), branch + '\n')
      git(repo, 'add', '--all')
      git(repo, 'commit', '-qm', branch)
      git(repo, 'push', '-q', 'origin', branch)
      return {
        id: branch, projectId: project.id, name: branch, prompt: '', agentId: 'author', ownerNode: computer,
        branch, pr: `https://github.com/a/b/pull/${approval}`, pushRepo: 'a/b', status: 'Review',
        dispatchState: 'awaiting_merge', priority: 'Medium', createdAt: 1, updatedAt: 1,
        approvalBy: 'reviewer', reviewedAt: approval, approvedHead: git(repo, 'rev-parse', 'HEAD'),
        reviewTree: git(repo, 'rev-parse', 'HEAD^{tree}'),
      }
    })

    // A checkout of the bare origin stands in for GitHub's server-side merge.
    const host = clone('host')
    const merged: number[] = []
    const rejected = new Map<string, string>()
    const moved = new Set<string>()
    let leaseMoved = false
    const github = async (args: string[]) => {
      const route = args.find(arg => arg.startsWith('repos/'))
      if (route === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
      if (route === 'repos/a/b/git/ref/heads/main') {
        return JSON.stringify({ object: { sha: git(origin, 'rev-parse', 'main') } })
      }
      const match = /^repos\/a\/b\/pulls\/(\d+)(\/merge)?$/.exec(route ?? '')
      if (!match) throw new Error(`Unexpected GitHub route: ${args.join(' ')}`)
      const number = Number(match[1])
      const task = board[number - 1]!
      if (args.includes('PUT')) {
        expect(match[2]).toBe('/merge')
        expect(args).toContain('merge_method=merge')
        expect(args).toContain(`sha=${task.approvedHead}`)
        git(host, 'merge', '--no-ff', '--no-edit', task.approvedHead!)
        git(host, 'push', '-q', 'origin', 'main')
        merged.push(number)
        return JSON.stringify({ merged: true })
      }
      const repo = { full_name: 'a/b' }
      const closed = merged.includes(number)
      return JSON.stringify({
        number, state: closed ? 'closed' : 'open', merged: closed, mergeable_state: 'clean',
        head: { ref: task.branch, sha: task.approvedHead, repo }, base: { ref: 'main', repo },
      })
    }

    const checked: Array<{ after: number[]; files: string[] }> = []
    const runShell = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
      const present = files.filter(file => existsSync(join(cwd, file)))
      checked.push({ after: [...merged], files: present })
      // Only the initial combined check fails when it includes the third file.
      if (mainMoves && checked.length === 1) {
        git(host, 'commit', '--allow-empty', '-qm', 'Main advanced')
        git(host, 'push', '-q', 'origin', 'main')
      }
      if (branchMoves && checked.length === 1) {
        moved.add(board[1]!.approvedHead!)
        git(repo, 'branch', '-f', board[1]!.branch!, base)
        git(repo, 'push', '-qf', 'origin', board[1]!.branch!)
      }
      const code = (failGroup && merged.length === 0 && present.includes('third.txt'))
        || (badMember && present.includes('second.txt')) ? 1 : 0
      return { code, signal: null, timedOut: false, output: code ? 'FAIL second.test.ts' : '' }
    })
    const groups: MergeGroup[] = []
    const inLine = (task: Task) => task.status === 'Review' && task.dispatchState === 'awaiting_merge'
    const merge = async (task: Task) => {
      git(repo, 'switch', '-q', task.branch!)
      const review: ReviewRecord = {
        id: task.id, projectId: project.id, taskId: task.id, round: 1, agentId: 'reviewer',
        agentName: 'Reviewer', nodeId: computer, nodeName: 'Owner', state: 'approved', note: '',
        createdAt: 1, finishedAt: task.reviewedAt!, source: '', prompt: '',
      }
      const notice = await mergeReviewedTask(repo, project, task, review, computer, github, () => inLine(task), undefined, {
        beforeTurn: () => {},
        runAttempt: run => run(),
        groupFollowers: () => board.find(inLine) === task
          ? followersInLine(board, task, Date.now()).flatMap(follower => follower.approvedHead ? [follower.approvedHead] : [])
          : [],
        ...(train ? { train: {
          advance: async (_folder: string, _repo: string, name: string, expected: string, commit: string) => {
            if (leaseMoves && !leaseMoved) {
              leaseMoved = true
              git(host, 'commit', '--allow-empty', '-qm', 'Main advanced before the update')
              git(host, 'push', '-q', 'origin', name)
            }
            if (git(origin, 'rev-parse', name) !== expected) return 'moved' as const
            const head = git(repo, 'rev-parse', commit + '^2')
            git(repo, 'push', '-q', 'origin', commit + ':refs/heads/' + name)
            git(host, 'pull', '-q', '--ff-only')
            merged.push(board.findIndex(task => task.approvedHead === head) + 1)
            return 'advanced' as const
          },
          eligible: async (heads: string[]) => heads.filter(head => !moved.has(head) && board.some(card => card.approvedHead === head && inLine(card))),
          reject: (head: string, cause: string) => {
            rejected.set(head, cause)
            board.find(member => member.approvedHead === head)!.status = 'In progress'
            return true
          },
        } } : {}),
        groupChecked: group => {
          task.mergeGroup = { ...group, at: Date.now(), nodeId: computer }
          groups.push(task.mergeGroup)
        },
        groupProof: head => {
          const group = passedGroup(board, head, Date.now())
          return group && { ...(train ? { base: group.base } : {}), heads: group.heads, tree: group.tree, note: 'Reused combined merge checks.' }
        },
      })
      expect(notice, task.id).toBe("Merged by PerkOS Runtime after Reviewer's review")
      task.status = 'Done'
    }

    await merge(board[0]!)
    if (sendBack) board[1]!.status = 'In progress'
    if (!branchMoves && inLine(board[1]!)) await merge(board[1]!)
    if (inLine(board[2]!)) await merge(board[2]!)

    expect(merged).toEqual(order)
    expect(runShell).toHaveBeenCalledTimes(checksAfter.length)
    expect(checked.map(check => check.after)).toEqual(checksAfter)
    if (train) {
      const group = groups.at(-1)!
      expect(group.heads).toEqual(order.map(number => board[number - 1]!.approvedHead))
      expect(git(origin, 'rev-parse', 'main^{tree}')).toEqual(group.tree)
      if (mainMoves || leaseMoves) expect(group.base).not.toBe(base)
      if (badMember || conflict) {
        expect(rejected.get(board[1]!.approvedHead!)).toContain(badMember ? 'second.test.ts' : 'second.txt')
        expect(rejected.size).toBe(1)
      } else expect(rejected.size).toBe(0)
      return
    }
    expect(checked.map(check => check.files)).toEqual(failGroup
      ? [files, files.slice(0, 1), files.slice(0, 2), files]
      : sendBack ? [files, [files[0], files[2]]] : [files])
    expect(groups).toEqual([expect.objectContaining({
      base, heads: board.map(task => task.approvedHead), passed: !failGroup, nodeId: computer,
    })])
    expect(git(origin, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(
      ['perkos.json', ...order.map(number => files[number - 1]!)].sort(),
    )
    if (!sendBack && !failGroup) {
      expect(git(origin, 'rev-parse', 'main^{tree}')).toBe(board[0]!.mergeGroup!.tree)
    }
  } finally {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  }
})
