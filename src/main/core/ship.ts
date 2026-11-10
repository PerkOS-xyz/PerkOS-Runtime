/**
 * Shipping a task's work once the person approves it, in one step: commit
 * what its agent changed in the task's worktree, push the branch, and open a
 * pull request to the base branch, or reuse the one already open. The texts
 * come from the task: its name, the work's final summary (one or two sentences), the checks.
 * The commit is the computer's own git user's; nothing is added to it.
 */
import type { GitPullRequest, Task } from '../../shared/contract'
import { checksOf } from '../../shared/proof'
import { gitCommit, gitCommitsAhead, gitExclude, gitOpenPullRequest, gitPullRequestAt, gitPush, gitStatus } from './git'

/** Opening and reading pull requests; the GitHub CLI signed in on this computer unless a test gives its own. */
export interface PullRequests {
  open(folder: string, title: string, body: string, destination?: { github: string; branch: string }): Promise<GitPullRequest>
  view(folder: string, ref: string): Promise<GitPullRequest | undefined>
}

export const githubPullRequests: PullRequests = { open: gitOpenPullRequest, view: gitPullRequestAt }

/** What approving did with the work. */
export type Shipped =
  | { kind: 'pr'; pr: GitPullRequest }
  /** Committed on its branch; the repository has no GitHub origin to open a pull request on. */
  | { kind: 'branch'; branch: string }
  /** The agent changed no file. */
  | { kind: 'nothing' }


/** @returns the commit message and pull request title: the task's name, on one line. */
export function commitMessage(task: Pick<Task, 'name'>): string {
  const line = task.name.split('\n')[0]?.trim() ?? ''
  if (line.length <= 72) return line
  const cut = line.slice(0, 72)
  return cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 72).trimEnd()
}

/** One line of Markdown without its list or quote mark or its emphasis marks. */
function plain(line: string): string {
  return line.replace(/^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?/, '').replace(/[*_`]/g, '').trim()
}

/**
 * The final summary of an agent's result. A result holds every piece of text
 * the agent wrote, progress first and the summary last. Code blocks and table
 * rows are dropped; then the section under the last "Summary" or "Done"
 * heading is taken if there is one, otherwise the last paragraph; of it, the
 * first one or two sentences.
 */
function summaryOf(text: string): string {
  const lines = text.replace(/```[\s\S]*?(```|$)/g, '\n').split('\n').filter(each => !/^\s*\|/.test(each))
  const isHeading = (each: string): boolean => /^\s*#+\s/.test(each)
  const named = lines.map((each, at) => (isHeading(each) && /^(summary|done)\b/i.test(each.replace(/^\s*#+\s*/, '').replace(/[*_`]/g, '').trim()) ? at : -1)).filter(at => at >= 0)
  let section = lines
  if (named.length > 0) {
    const from = named[named.length - 1]! + 1
    const next = lines.findIndex((each, at) => at >= from && isHeading(each))
    section = lines.slice(from, next < 0 ? undefined : next)
  }
  const paragraphs = section.filter(each => !isHeading(each)).join('\n').split(/\n\s*\n/)
    .map(para => para.split('\n').map(plain).filter(each => each !== '').join(' '))
    .filter(each => each !== '')
  const flat = (named.length > 0 ? paragraphs[0] : paragraphs[paragraphs.length - 1]) ?? ''
  const sentences = flat.match(/.+?[.!?]+(?=\s|$)/g)?.slice(0, 2).map(each => each.trim()).join(' ') ?? flat
  return sentences.length > 400 ? `${sentences.slice(0, 397).trimEnd()}…` : sentences
}

/**
 * @param task - the approved task.
 * @returns the pull request's title, and a short description: what the work did and how its checks went.
 */
export function pullRequestText(task: Pick<Task, 'name' | 'prompt' | 'result' | 'proof'>): { title: string; body: string } {
  const summary = summaryOf(task.result ?? '') || summaryOf(task.prompt)
  const checks = checksOf(task.proof)
  const line = checks.length === 0 ? '' : `Checks: ${checks.map(each => `${each.label} ${each.status}`).join(', ')}.`
  return { title: commitMessage(task), body: [summary, line].filter(part => part !== '').join('\n\n') }
}

/**
 * Commit, push and open the pull request for a task's worktree.
 * @param folder - the task's worktree.
 * @param task - the task, with the work and its checks.
 * @param pullRequests - where pull requests open.
 * @returns what was shipped.
 */
export async function shipTask(folder: string, task: Pick<Task, 'name' | 'prompt' | 'result' | 'proof' | 'branch' | 'pushRepo'>, pullRequests: PullRequests): Promise<Shipped> {
  // The app's own notes in the worktree (its setup's log) never go into the work.
  await gitExclude(folder, '.perkos/')
  let status = await gitStatus(folder)
  if (!status.repo) throw new Error('The task\'s working copy is not a git repository any more.')
  if (status.files.length > 0) status = await gitCommit(folder, commitMessage(task))
  if (await gitCommitsAhead(folder) === 0) return { kind: 'nothing' }
  if (task.pushRepo === undefined && status.github !== undefined) throw new Error('This task has no recorded GitHub destination. Start a fresh task before shipping.')
  if (task.pushRepo === undefined) return { kind: 'branch', branch: status.branch ?? '' }
  // Pushed first, so a pull request already open gets the new commits too.
  if (!task.branch) throw new Error('The task has no recorded branch.')
  await gitPush(folder, { github: task.pushRepo, branch: task.branch })
  const { title, body } = pullRequestText(task)
  return { kind: 'pr', pr: await pullRequests.open(folder, title, body, { github: task.pushRepo, branch: task.branch }) }
}
