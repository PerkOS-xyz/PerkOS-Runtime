/**
 * Shipping a task's work once the person approves it, in one step: commit
 * what its agent changed in the task's worktree, push the branch, and open a
 * pull request to the base branch, or reuse the one already open. The texts
 * come from the task: its name, the first sentence of the work, the checks.
 * The commit is the computer's own git user's; nothing is added to it.
 */
import type { GitPullRequest, Task, TaskProof } from '../../shared/contract'
import { gitCommit, gitCommitsAhead, gitExclude, gitOpenPullRequest, gitPullRequestAt, gitPush, gitStatus } from './git'

/** Opening and reading pull requests; the GitHub CLI signed in on this computer unless a test gives its own. */
export interface PullRequests {
  open(folder: string, title: string, body: string): Promise<GitPullRequest>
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

/** Proof lines about shipping, not checks: they are written again on each approval. */
const SHIPPING = /^(Pull request|Committed|Merged)\b/

/** @returns the proof lines that are checks of the work. */
export const checksOf = (proof: readonly TaskProof[] | undefined): TaskProof[] => (proof ?? []).filter(line => !SHIPPING.test(line.label))

/** @returns the commit message and pull request title: the task's name, on one line. */
export function commitMessage(task: Pick<Task, 'name'>): string {
  const line = task.name.split('\n')[0]?.trim() ?? ''
  if (line.length <= 72) return line
  const cut = line.slice(0, 72)
  return cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 72).trimEnd()
}

/** The first sentence of a text, without Markdown marks. */
function firstSentence(text: string): string {
  const line = text.split('\n').map(each => each.replace(/^[\s#>*\-+\d.)]+/, '').replace(/[*_`]/g, '').trim()).find(each => each !== '') ?? ''
  const end = /[.!?](\s|$)/.exec(line)
  const sentence = end === null ? line : line.slice(0, end.index + 1)
  return sentence.length > 300 ? `${sentence.slice(0, 297).trimEnd()}…` : sentence
}

/**
 * @param task - the approved task.
 * @returns the pull request's title, and a short description: what the work did and how its checks went.
 */
export function pullRequestText(task: Pick<Task, 'name' | 'prompt' | 'result' | 'proof'>): { title: string; body: string } {
  const summary = firstSentence(task.result ?? '') || firstSentence(task.prompt)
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
export async function shipTask(folder: string, task: Pick<Task, 'name' | 'prompt' | 'result' | 'proof'>, pullRequests: PullRequests): Promise<Shipped> {
  // The app's own notes in the worktree (its setup's log) never go into the work.
  await gitExclude(folder, '.perkos/')
  let status = await gitStatus(folder)
  if (!status.repo) throw new Error('The task\'s working copy is not a git repository any more.')
  if (status.files.length > 0) status = await gitCommit(folder, commitMessage(task))
  if (await gitCommitsAhead(folder) === 0) return { kind: 'nothing' }
  if (status.github === undefined) return { kind: 'branch', branch: status.branch ?? '' }
  // Pushed first, so a pull request already open gets the new commits too.
  if (status.upstream === undefined || status.ahead > 0) await gitPush(folder)
  const { title, body } = pullRequestText(task)
  return { kind: 'pr', pr: await pullRequests.open(folder, title, body) }
}
