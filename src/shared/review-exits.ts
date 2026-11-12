/**
 * Every notice a task in Review can show, and its way out. Sparky reads this
 * table to move stuck work on its own; a notice that matches nothing goes to
 * the person, and a test fails when the code writes a notice missing here.
 */

/** What moves a task out of a notice. */
export type ReviewExitKind =
  /** The cause passes: review the task again with fresh attempts. */
  | 'retry'
  /** The reviewer could not judge it: review again with someone else first. */
  | 'another reviewer'
  /** The builder must change the work: send it back with the reason. */
  | 'send back'
  /** Only the person can decide or act. */
  | 'person'
  /** Nothing is stuck. */
  | 'none'

export interface ReviewExit {
  kind: ReviewExitKind
  /** A short, stable name for the cause, used in signatures and on the card. */
  reason: string
  /** For a send back: what the builder is asked to do. */
  note?: string
}

interface Rule extends ReviewExit { match: RegExp }

/** What a builder is asked when the latest main conflicts with its branch; never "rebase", which agents did by copying files. */
export function mergeMainNote(files: readonly string[] = []): string {
  return `Merge the latest main into this branch yourself: run \`git fetch origin main\` and \`git merge origin/main\` in this folder, resolve the conflicts${files.length === 0 ? '' : ` in ${files.join(', ')}`} without changing behavior, run the tests, and commit the merge. Do not copy files from main and do not leave changes uncommitted.`
}

const REBASE = mergeMainNote()

/** What a builder is asked when the app merged the latest main into its folder and left the conflicts there to resolve. */
export function resolveConflictsNote(files: readonly string[]): string {
  return `The app merged the latest main into this folder and stopped at conflicts in ${files.join(', ')}. Open those files and resolve every conflict marker (<<<<<<<, =======, >>>>>>>) so that both changes keep working, then run the tests. Do not run git and do not copy files from main: the app records the merge when you finish.`
}

export const REVIEW_EXITS: readonly Rule[] = [
  { match: /^(Merged by |Already merged|Merged\b)/, kind: 'none', reason: 'merged' },
  // Sparky is already on it: rethinking the task, or waiting for the person's answer.
  { match: /^Sparky is rethinking|^Sparky asked you about it/, kind: 'none', reason: 'Sparky is on it' },
  // Passing causes: the reviewer or its computer was not there, or the work moved while it looked.
  { match: /timed out|before the deadline/i, kind: 'retry', reason: 'the reviewer timed out' },
  { match: /^Review was interrupted/, kind: 'retry', reason: 'the review was interrupted' },
  { match: /^Paused by the emergency stop/, kind: 'retry', reason: 'the emergency stop paused it' },
  { match: /cancelled because the task or project changed/, kind: 'retry', reason: 'the review was cancelled' },
  { match: /runtime is not available|is not available\. Open Settings/i, kind: 'retry', reason: "the reviewer's runtime was not available" },
  { match: /^Sign in to |is signed out/, kind: 'retry', reason: 'the reviewer read as signed out' },
  { match: /^No reachable reviewer|^Available reviewers cannot guarantee/, kind: 'retry', reason: 'no reviewer was reachable' },
  { match: /Content changed while preparing review|changed after review|changed after you (approved|looked at) it|pull request head changed|during checks|could not read the reviewed diff/i, kind: 'retry', reason: 'the work changed during the review' },
  { match: /diff too large for the reviewer|reviewer approval missing/, kind: 'retry', reason: 'the review must run again before merging' },
  { match: /GitHub is still checking whether the pull request can merge/, kind: 'retry', reason: 'GitHub was still checking the pull request' },
  { match: /GitHub refused the merge|^Waiting for you: (git|gh|fetch|push|merge|rev-parse|diff): /, kind: 'retry', reason: 'GitHub or git failed for a moment' },
  { match: /GitHub could not .*(HTTP (5\d\d|429)|timed? ?out|ECONN|ETIMEDOUT|EAI_AGAIN|network|socket)/i, kind: 'retry', reason: 'GitHub failed for a moment' },
  { match: /GitHub could not /, kind: 'person', reason: 'GitHub refused the request' },
  // The reviewer could not judge it.
  { match: /invalid verdict/i, kind: 'another reviewer', reason: 'the reviewer gave no clear verdict' },
  { match: /diff too large for |is larger than \d+\s?KB/i, kind: 'another reviewer', reason: 'the diff was too large for the reviewer' },
  { match: /Stopped after 3 review attempts/, kind: 'another reviewer', reason: 'three review attempts failed' },
  { match: /reviewer is the author/, kind: 'another reviewer', reason: 'the reviewer was the author' },
  // The builder must change the work.
  { match: /The pull request has conflicts|conflict with the default branch|^Needs a manual merge on GitHub: the pull request has conflicts/i, kind: 'send back', reason: 'the pull request has conflicts', note: REBASE },
  { match: /checks changed tracked files/, kind: 'send back', reason: 'the checks changed tracked files', note: 'The project checks changed tracked files. Commit what they generate, or fix the check, without changing behavior.' },
  { match: /^Waiting for you: checks: (?!no project checks|dependency setup)/, kind: 'send back', reason: 'checks failed', note: 'These checks failed before the merge. Fix them without changing behavior.' },
  // Only the person.
  { match: /Stopped after 3 reviewer rounds/, kind: 'person', reason: 'the reviewer sent it back three times' },
  { match: /^Needs a manual merge on GitHub:/, kind: 'person', reason: 'it needs a manual merge on GitHub' },
  { match: /^Person decided|^Review stopped\./, kind: 'person', reason: 'the person stopped it' },
  { match: /sensitive path/, kind: 'person', reason: 'it changes a sensitive path' },
  { match: /secret scan/, kind: 'person', reason: 'it may add a secret' },
  { match: /^Waiting for you: size: /, kind: 'person', reason: 'it is larger than the merge limit' },
  { match: /no project checks configured|dependency setup needs permission/, kind: 'person', reason: 'the checks need the person' },
  { match: /no GitHub destination|person review required|only the owner computer may merge|does not target the default branch|pull request identity changed/, kind: 'person', reason: 'the merge needs the person' },
]

/** @returns the way out of a notice; an unknown notice goes to the person. */
export function reviewExit(notice: string | undefined): ReviewExit {
  if (notice === undefined || notice === '') return { kind: 'none', reason: 'nothing' }
  const rule = REVIEW_EXITS.find(each => each.match.test(notice))
  if (rule === undefined) return { kind: 'person', reason: 'unknown' }
  // Failed checks name which ones failed, so the builder knows where to look.
  const checks = /^Waiting for you: checks: (.+)$/.exec(notice)?.[1]
  const note = rule.note === undefined ? undefined : checks !== undefined && rule.reason === 'checks failed' ? `${rule.note} Failed: ${checks}.` : rule.note
  return { kind: rule.kind, reason: rule.reason, ...(note === undefined ? {} : { note }) }
}
