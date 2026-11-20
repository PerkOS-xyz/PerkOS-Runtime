import { createHash } from 'node:crypto'
import type { Task } from '../../shared/contract'

export const PR_DIAGNOSIS = 'tasks.pullRequestDiagnosis'
export const PR_RETRY = 'tasks.retryPullRequest'
export const PULL_REQUEST_OPENED = 'Pull request opened. Review it on GitHub.'
const FAILED = 'GitHub pull request failed.'
const RETRIED = 'Waiting for you: GitHub pull request retry stopped. '

export interface PullRequestDiagnosis {
  computer: string
  explanation: string
  token?: string
}

function githubProblem(reason: string) {
  if (/x509|certificate|OSStatus -26276/i.test(reason)) return 'certificate'
  if (/install.*github cli|install it \(brew install gh\)/i.test(reason)) return 'cli'
  if (/gh auth login|gh is signed in|bad credentials|not logged|authentication|HTTP 401/i.test(reason)) return 'sign-in'
  if (/HTTP 403|resource not accessible|permission|forbidden/i.test(reason)) return 'permission'
  if (/timed? ?out|timeout|no such host|connection refused|network is unreachable/i.test(reason)) return 'network'
  return 'other'
}

const explanations = {
  certificate: 'GitHub’s certificate could not be verified.',
  'sign-in': 'GitHub did not accept the GitHub CLI sign-in.',
  cli: 'The GitHub CLI is missing.',
  permission: 'GitHub refused access to the repository.',
  network: 'The connection to GitHub failed.',
  other: 'GitHub could not open or look up the pull request.',
}

export function githubFix(reason: string, computer: string): string {
  const where = 'On ' + computer + ', '
  if (reason === 'No pull request was opened.') return where + 'check that the task’s branch has changes compared with the default branch before opening a pull request.'
  if (reason === 'The task branch changed.') return where + 'restore the task’s recorded branch in its working copy before opening a pull request.'
  if (/branch on GitHub has commits this one does not have/i.test(reason)) return where + 'bring the GitHub branch’s newer commits into the task’s working copy and review the result before opening a pull request.'
  switch (githubProblem(reason)) {
    case 'certificate':
      if (process.platform === 'darwin' || /OSStatus/i.test(reason)) {
        return where + 'open Terminal and run `gh auth status --hostname github.com` from your logged-in macOS session. '
          + 'If it works there, reopen PerkOS Runtime in that session with access to your login keychain. '
          + 'If Terminal shows the same certificate error, ask your administrator to fix certificate verification for api.github.com on that Mac.'
      }
      return where + 'ask your administrator to fix certificate verification for api.github.com, then run `gh auth status --hostname github.com` in a terminal.'
    case 'sign-in':
      return where + 'run `gh auth login --hostname github.com` in Terminal with an account that can open pull requests in this repository.'
    case 'cli':
      return where + 'install the GitHub CLI, then run `gh auth login --hostname github.com` in Terminal.'
    case 'permission':
      return where + 'sign in to the GitHub CLI with an account allowed to open pull requests in this repository and authorize any required organization SSO.'
    case 'network':
      return where + 'restore access to github.com and api.github.com through the network, VPN or proxy, then run `gh auth status --hostname github.com` in Terminal.'
    default:
      return where + 'open the task’s branch on GitHub and try creating the pull request there. GitHub can show which repository requirement is blocking it.'
  }
}

export function pullRequestNotice(reason: string): string {
  // The raw CLI output can include private information.
  return 'Waiting for you: ' + FAILED + ' ' + explanations[githubProblem(reason)]
}

export function isPullRequestFailureNotice(notice: string): boolean {
  return notice.startsWith(FAILED) || notice.startsWith('Waiting for you: ' + FAILED)
    || /^(?:Waiting for you: )?.*api\.github\.com\/graphql/i.test(notice)
}

export function isPullRequestHandoff(notice = ''): boolean {
  return notice === PULL_REQUEST_OPENED || notice.startsWith(RETRIED) || isPullRequestFailureNotice(notice)
}

export function pullRequestRetryNotice(instruction: string): string {
  return RETRIED + instruction
}

export function pullRequestFailure(task: Task): { explanation: string; token?: string } | undefined {
  if (task.status !== 'Review' || task.dispatchState === 'awaiting_merge' || !task.worktree || !task.pushRepo || !task.branch) return undefined
  const notice = task.reviewNotice ?? ''
  if (notice.startsWith(RETRIED)) return { explanation: notice.slice(RETRIED.length) }
  // Older reviewer handoffs kept the GitHub error in the review notice.
  if (!isPullRequestFailureNotice(notice)) return undefined
  const explanation = Object.values(explanations).find(value => notice === 'Waiting for you: ' + FAILED + ' ' + value)
    ?? explanations[githubProblem(notice)]
  const token = createHash('sha256').update(JSON.stringify([
    task.id, task.ownerNode, task.updatedAt, task.attempt, task.worktree, task.branch, task.pushRepo, task.pr, notice,
  ])).digest('hex')
  return { explanation, token }
}
