import { createHash } from 'node:crypto'
import type { Task } from '../../shared/contract'
import { ASKS_TO_DECIDE, BUILD_SIZE_RETRY_STOPPED } from '../../shared/review-exits'
import type { ProposedAction } from '../../shared/sparky-proposal'
import { taskLabel } from '../../shared/tasks'

export const MAX_REVIEW_ATTEMPTS = 3
export const REVIEW_ATTEMPTS_EXHAUSTED = 'Stopped after 3 review attempts. The person needs to review this task.'

export function retrySource(task: Task): string {
  return createHash('sha256').update(JSON.stringify([task.name, task.prompt, task.acceptance, task.result, task.proof, task.worktree, task.reviewTree])).digest('hex')
}

export function taskStop(task: Task, version: string) {
  const notice = task.reviewNotice ?? ''
  let kind: 'round-limit' | 'decision' | 'retries' | undefined
  if (task.status === 'Review' && task.reviewAttempt === undefined && task.dispatchState !== 'awaiting_merge'
    && task.dispatchState !== 'working' && task.dispatchState !== 'queued' && !task.reviewedBy) {
    const retry = task.reviewRetry
    const lastReview = task.reviews?.at(-1)
    const failed = retry?.failed ?? (lastReview?.finishedAt !== undefined
      && (lastReview.state === 'failed' || lastReview.state === 'not started') && lastReview.note === notice)
    const exhausted = failed && retry?.version === version
      && retry.attempts >= MAX_REVIEW_ATTEMPTS && retry.source === retrySource(task)
    if (/^Stopped after \d+ reviewer rounds\b/.test(notice)) kind = 'round-limit'
    else if (notice.startsWith(ASKS_TO_DECIDE + ' (')) kind = 'decision'
    else if (notice === REVIEW_ATTEMPTS_EXHAUSTED || notice.startsWith(BUILD_SIZE_RETRY_STOPPED)
      || /^(Both reviewers ran out of time|The reviewer ran out of time twice|Multipart review failed\.)/.test(notice)
      || exhausted) kind = 'retries'
  } else if (task.status !== 'Done' && task.dispatchState === 'failed') kind = 'retries'
  if (kind === undefined) return undefined
  const key = createHash('sha256').update(JSON.stringify([
    task.id, kind, task.ownerNode, task.statusAt, task.attempt?.runId, task.reviews?.at(-1)?.id, task.failures,
  ])).digest('hex')
  return { kind, key }
}

const detail = (text: string | undefined): string => text?.replace(/\s+/g, ' ').trim().slice(0, 420) ?? ''
const bashDenied = /\bBash\b[^.!?\n]{0,100}\b(?:denied|blocked|not allowed)\b|\b(?:denied|blocked)\b[^.!?\n]{0,100}\bBash\b/i
const diffCheck = /\b(?:check|compare|inspect|read|review)\b[^.!?\n]{0,140}\bdiffs?\b/i

export function explainTaskStop(task: Task, kind: NonNullable<ReturnType<typeof taskStop>>['kind']) {
  const label = taskLabel(task)
  const result = detail(task.result)
  const decision = kind === 'decision' ? task.reviewNotice?.replace(/^The reviewer asks you to decide \([^)]+\):\s*/, '') : undefined
  const reviewer = detail(decision) || detail(task.reviews?.findLast(review => review.note.trim() !== '')?.note)
    || (task.feedbackBy === 'reviewer' ? detail(task.feedback) : '')
  const sendBack = detail(task.sendBackNotes?.findLast(note => note.trim() !== ''))
  const error = detail(task.error)
  const reason = kind === 'round-limit' ? 'reached the reviewer round limit'
    : kind === 'decision' ? 'is waiting for your decision'
      : 'stopped retrying'
  const denied = bashDenied.test(task.result ?? '') || bashDenied.test(error)
  const needsDiff = kind === 'round-limit' && (diffCheck.test(reviewer) || diffCheck.test(sendBack))
  const retryDetail = kind === 'retries' && task.status === 'Review' && task.reviewNotice !== REVIEW_ATTEMPTS_EXHAUSTED
    ? detail(task.reviewNotice?.replace(/^Waiting for you:\s*/, '').replace(/\s*The person needs to review this task\.$/, '')) : ''
  const evidence = [
    denied ? 'Bash was denied, which likely blocked the builder from finishing its checks.'
      : task.commandAttempt?.denied && !task.commandAttempt.ran ? 'The builder was denied a command and ran no commands.' : '',
    error && error !== result ? 'Recorded error — ' + error : '',
    retryDetail && retryDetail !== reviewer && retryDetail !== error ? 'Review stopped with — ' + retryDetail : '',
    result ? 'Builder’s last result — ' + result : 'The builder’s last result is missing.',
    reviewer ? 'Reviewer feedback — ' + reviewer : 'Reviewer feedback is missing.',
    sendBack && sendBack !== reviewer ? 'Last send-back note — ' + sendBack : '',
    !sendBack && !reviewer && !error && !result && !retryDetail ? 'There is too little evidence to identify the cause.' : '',
  ].filter(Boolean).join('\n\n')
  const subject = task.code ?? task.name.slice(0, 70)
  const name = kind === 'decision' ? 'Prepare decision options for ' + subject
    : needsDiff ? 'Check the related diffs for ' + subject : 'Investigate what stopped ' + subject
  const step = kind === 'decision'
    ? 'Summarize the reviewer’s question, the available options and their trade-offs for the person to decide.'
    : needsDiff
      ? 'Compare the related task diffs to see what work is already covered and report what is still needed.'
      : 'Read the available task evidence, identify what blocked progress, and report the smallest safe way to resume.'
  const action: ProposedAction = {
    kind: 'create', name,
    prompt: step + ' Refer to ' + label + '. Keep the stopped task, its code and project settings unchanged. Do not approve, merge or change access.',
    acceptance: 'Give the person a short report with the evidence and call out any evidence you could not read.',
  }
  return { intro: label + ' ' + reason + '.\n\n' + evidence, action }
}
