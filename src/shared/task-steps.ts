import { personApprovalLine } from './review-exits'
/**
 * The steps a task goes through on its way to Done, as its card shows them: the work, the checks, the review and
 * the merge. Each step says whether it is done, going on now, stopped or still to come, so a glance at the card
 * tells where a task is and why it waits, without opening it.
 */
import type { Project, Task, TaskReview } from './contract'
import { checksOf } from './proof'
import { manualMergeLine, waitingForReviewer } from './review'
import { REVIEW_AGAIN } from './review-exits'

export type StepState = 'done' | 'now' | 'stopped' | 'todo'

export interface TaskStep {
  id: 'work' | 'checks' | 'review' | 'merge'
  /** The word on the card. */
  label: string
  state: StepState
  /** What the step is doing or why it stopped, in one short sentence. */
  note: string
}

type StepTask = Pick<Task, 'status'> & Partial<Pick<Task, 'proof' | 'dispatchState' | 'error' | 'result' | 'reviewNotice' | 'reviewedBy' | 'lookAfterMerge' | 'mergeRequest' | 'pr' | 'pushRepo' | 'worktree'>>

const WORDS: Record<StepState, string> = { done: 'done', now: 'going on now', stopped: 'stopped', todo: 'to come' }

/**
 * @param mode - who reviews in the project.
 * @param task - the task of the card.
 * @param pending - the review going on, when a reviewer agent has one queued or running.
 * @returns the steps in order, or undefined for a task that has not started or is already Done.
 */
export function taskSteps(mode: Project['review'], task: StepTask, pending?: Pick<TaskReview, 'state' | 'agentName'>): TaskStep[] | undefined {
  if (task.status !== 'In progress' && task.status !== 'Review') return undefined
  const working = task.status === 'In progress'
  const steps: TaskStep[] = []

  const gaveUp = working && task.dispatchState === 'failed'
  steps.push({ id: 'work', label: 'Work', state: gaveUp ? 'stopped' : working ? 'now' : 'done', note: gaveUp ? 'The agent stopped trying.' : working ? 'The agent is working.' : 'The agent finished.' })

  const checks = checksOf(task.proof).filter(line => line.status !== 'skipped')
  const failed = checks.filter(line => line.status === 'failed').length
  if (working ? task.worktree !== undefined : checks.length > 0) {
    steps.push({
      id: 'checks', label: 'Checks', state: working ? 'todo' : failed > 0 ? 'stopped' : 'done',
      note: working ? 'The app runs the checks when the work is finished.' : failed > 0 ? `${failed} of ${checks.length} failed.` : checks.length === 1 ? 'The check passed.' : `All ${checks.length} passed.`,
    })
  }

  // A notice after an approval is about the merge; before one, it is about the review.
  // News of a merge, or of the person's own decision, stops nothing.
  const approval = personApprovalLine(task)
  const notice = task.reviewNotice !== undefined && approval === undefined && !/^(Merged|Already merged|Person decided)/.test(task.reviewNotice) ? task.reviewNotice : undefined
  const manual = manualMergeLine(task) !== undefined
  const approved = approval !== undefined || task.reviewedBy !== undefined || task.dispatchState === 'awaiting_merge' || manual
  const mergeNotice = notice !== undefined && (approved || notice.startsWith('Waiting for you:'))
  const review: TaskStep = working ? { id: 'review', label: 'Review', state: 'todo', note: mode === 'person' ? 'You review it when the work is finished.' : 'A reviewer agent reads it when the work is finished.' }
    : mode === 'reviewer' && notice === REVIEW_AGAIN ? { id: 'review', label: 'Review', state: 'now', note: REVIEW_AGAIN }
    : pending !== undefined ? { id: 'review', label: 'Review', state: 'now', note: `${pending.agentName} ${pending.state === 'queued' ? 'is queued to review it' : 'is reviewing it'}.` }
    : approved || mergeNotice ? { id: 'review', label: 'Review', state: 'done', note: task.reviewedBy === undefined ? 'Approved.' : `Approved by ${task.reviewedBy}${task.lookAfterMerge === undefined ? '' : ', with a look for after the merge'}.` }
    : notice !== undefined && !waitingForReviewer(notice) ? { id: 'review', label: 'Review', state: 'stopped', note: notice.startsWith('The reviewer asks you to decide') ? 'The reviewer asks you to decide.' : notice.startsWith('The reviewer asks you to look:') ? 'The reviewer asks you to look at it.' : 'The review stopped.' }
    : { id: 'review', label: 'Review', state: 'now', note: mode === 'person' ? 'Waiting for your review.' : notice === undefined ? 'Waiting for its review.' : 'Waiting for a reviewer.' }
  steps.push(review)

  if (task.pushRepo !== undefined || task.pr !== undefined) {
    const blocked = manual || task.mergeRequest?.state === 'blocked' || (review.state === 'done' && mergeNotice)
    steps.push({
      id: 'merge', label: 'Merge',
      state: review.state !== 'done' ? 'todo' : blocked ? 'stopped' : approval !== undefined || task.dispatchState === 'awaiting_merge' ? 'now' : 'todo',
      note: review.state !== 'done' ? 'It is merged after it is approved.' : manual ? 'It needs a merge by hand on GitHub.' : blocked ? 'The merge stopped.' : approval ?? (task.dispatchState === 'awaiting_merge' ? 'Approved. Waiting for its merge.' : 'Approved. Waiting for the next step.'),
    })
  }
  return steps
}

/** @returns the steps as one sentence, for a screen reader and the tooltip, such as "Work done, Review going on now". */
export function stepsLabel(steps: readonly TaskStep[]): string {
  return steps.map(step => `${step.label} ${WORDS[step.state]}`).join(', ')
}
