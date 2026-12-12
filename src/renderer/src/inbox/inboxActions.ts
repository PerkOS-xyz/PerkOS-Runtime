import { isTaskStopProposal, sparkyChatId } from '../../../shared/chats'
import type { CoordinationMessage, PerkosApi, Project, ProjectPlan, Task } from '../../../shared/contract'
import { wasMerged } from '../../../shared/leftover'
import { canRetryMergeCard, canRetryOwnerMerge, mergeCardState } from '../../../shared/merges'
import { needsYou } from '../../../shared/needs-you'
import { APPROVE_EXACT_REVIEW, manualMergeLine, reviewApprovalError, reviewApprovalRevision, reviewDeliveryRevision, savedFolderDelivery, SEND_BACK_REVIEW, sensitiveMergeApproval } from '../../../shared/review'
import { personApprovalLine } from '../../../shared/review-exits'
import { sparkyOf } from '../../../shared/setup'
import { taskHasMergeTarget } from '../../../shared/tasks'
import { isSparkyAnswer } from '../../../shared/sparky-status'
import type { BoardStore } from '../work/activity-store'

type Reminder = Pick<CoordinationMessage, 'id' | 'ts'>
type TaskTarget = { projectId: string; taskId: string; revision: string }

export type InboxDecision = { nodeId: string } & (
  | (TaskTarget & { kind: 'task'; choice: 'approve' | 'send-back' | 'done'; reminders?: readonly Reminder[] })
  | (TaskTarget & { kind: 'merge'; requestId: string; accept: boolean })
  | { kind: 'plan'; projectId: string; planId: string; revision: string }
  | { kind: 'coordination'; projectId: string; messageId: string; revision: string; choice: 'act' | 'done' }
  | { kind: 'approval'; chatId: string; turnId: string; approvalId: string; allow: boolean }
  | { kind: 'proposal'; projectId?: string; chatId: string; proposalId: string; accept: boolean }
)

export type InboxViewAction = {
  id: string
  label: string
  requiresFeedback?: boolean
  offersAutoRun?: boolean
  disabledReason?: string
  decision?: InboxDecision
}

export type InboxDecisionInput = { feedback?: string; autoRun?: boolean }

export const taskDecisionRevision = (task: Task): string => JSON.stringify([
  task.updatedAt, task.status, task.statusAt, task.dispatchState, task.attempt?.attemptId,
  task.result, task.reviewAttempt, task.reviewTree, task.editedAt, task.approvalBy, task.approvedHead,
  task.mergeRequest?.id, task.mergeRequest?.head, task.mergeRequest?.state,
])
export function inboxRequiresReview(task: Task | undefined): boolean {
  return task !== undefined && (savedFolderDelivery(task) !== undefined || task.worktree !== undefined || taskHasMergeTarget(task))
}
export const planDecisionRevision = (plan: ProjectPlan): string => JSON.stringify([plan.createdAt, plan.tasks])
export const messageDecisionRevision = (message: CoordinationMessage): string => JSON.stringify([
  message.ts, message.from, message.taskId, message.text, message.detail, message.action,
])

export class InboxFollowUpError extends Error {
  constructor(message: string, readonly retry: () => Promise<void>) {
    super(message)
  }
}

const reason = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure)
function requireCurrent(current: unknown): asserts current {
  if (!current) throw new Error('This Inbox decision changed. Check the refreshed request.')
}
const openMessage = (message: CoordinationMessage): boolean => message.to === 'person' && message.ok !== true

type ActionApi = Pick<PerkosApi, 'nodes' | 'tasks' | 'projects' | 'plans' | 'coordination' | 'chats' | 'home' | 'bots'>

export function createInboxActionHandler({
  api, boards, refresh, atWindow,
}: {
  api: ActionApi
  boards: BoardStore
  refresh: () => void | Promise<void>
  atWindow: () => boolean
}) {
  async function refreshAfterFailure(error: unknown): Promise<never> {
    try { await refresh() }
    // Silent: keep the saved decision's follow-up error and its retry action.
    catch (refreshError) {
      if (!(error instanceof InboxFollowUpError)) {
        throw new Error(reason(error) + ' Could not refresh Inbox. ' + reason(refreshError))
      }
    }
    throw error
  }

  return async (_row: unknown, action: InboxViewAction, input: InboxDecisionInput): Promise<void> => {
    const decision = action.decision
    if (action.disabledReason) throw new Error(action.disabledReason)
    const feedback = input.feedback?.trim()
    if (decision?.kind === 'task' && decision.choice === 'send-back' && !feedback) {
      throw new Error('Enter feedback before sending the task back.')
    }

    try {
      requireCurrent(decision?.nodeId && decision)
      const { id: localId } = await api.nodes.self()
      const { nodeId } = decision
      const remote = nodeId !== localId
      // Peer calls use the existing link scopes. Window-only actions enter through a local handler.
      const atSource = <T>(method: string, args: unknown[], local: () => Promise<T>): Promise<T> =>
        remote ? api.nodes.call<T>(nodeId, method, args) : local()
      const readTasks = async (projectId: string, source?: string) => {
        const board = await boards.ensure(projectId, source)
        requireCurrent(board)
        return board.tasks
      }

      if (decision.kind === 'task' || decision.kind === 'merge') {
        const { projectId, taskId } = decision
        const localProject = (await api.projects.list()).find(project => project.id === projectId)
        if (decision.kind === 'merge' && (!atWindow() || !localProject)) {
          throw new Error('Open the project in PerkOS Runtime to decide this merge.')
        }
        const project = localProject ?? (await atSource<Project[]>('projects.list', [], () => Promise.resolve([])))
          .find(each => each.id === projectId)
        requireCurrent(project)
        const tasks = await readTasks(projectId, remote ? nodeId : undefined)
        const task = tasks.find(each => each.id === taskId && each.projectId === projectId)
        requireCurrent(task && taskDecisionRevision(task) === decision.revision && !task.conflicts?.length)

        if (localProject && remote) {
          const localTask = (await readTasks(projectId)).find(each => each.id === taskId && each.projectId === projectId)
          requireCurrent(localTask && localTask.ownerNode === task.ownerNode
            && taskDecisionRevision(localTask) === decision.revision && !localTask.conflicts?.length)
        }

        if (decision.kind === 'merge') {
          const ownerRetry = decision.requestId === taskId && decision.accept && canRetryOwnerMerge(task)
          requireCurrent((ownerRetry ? task.ownerNode : project.merger?.nodeId ?? localId) === nodeId)
          const request = task.mergeRequest
          const sensitive = project.merger !== undefined && decision.accept && sensitiveMergeApproval(task)?.request === decision.requestId
          requireCurrent(ownerRetry || sensitive || (request && request.id === decision.requestId
            && mergeCardState(project, task) && !manualMergeLine(task)
            && (request.state === 'ready' || (decision.accept ? canRetryMergeCard(request) : request.state === 'dismissed'))))
          await api.tasks.mergeDecision(taskId, decision.requestId, decision.accept)
        } else {
          const owner = task.ownerNode ?? task.createdOn ?? (localProject ? localId : nodeId)
          requireCurrent(owner === nodeId)
          const { choice } = decision
          const inactive = task.dispatchState !== 'working' && task.dispatchState !== 'queued'
          const awaitingMerge = task.dispatchState === 'awaiting_merge'
          const pendingReview = needsYou(project, tasks).some(item => item.taskId === taskId && item.action === 'open')
          requireCurrent(inactive && (choice === 'done'
            ? task.status !== 'Done' && wasMerged(task)
            : task.status === 'Review' && !wasMerged(task) && task.dispatchState !== 'failed'
              && (awaitingMerge ? choice === 'send-back' : pendingReview)))
          const send = <T>(method: string, args: unknown[], local: () => Promise<T>): Promise<T> =>
            localProject ? local() : atSource(method, args, local)
          if (choice === 'approve') {
            if (inboxRequiresReview(task)) throw new Error('Open Review to inspect and approve this delivery.')
            const revision = await reviewApprovalRevision(task)
            const supportRevision = task.supportDeliveries?.at(-1)?.revision
            const args = supportRevision === undefined ? [taskId, revision] : [taskId, revision, supportRevision]
            try { await send(APPROVE_EXACT_REVIEW, args, () => api.tasks.approveExactReview(taskId, revision, supportRevision)) }
            catch (error) { throw reviewApprovalError(error) }
          } else if (choice === 'send-back') {
            const revision = reviewDeliveryRevision(task)
            await send(SEND_BACK_REVIEW, [taskId, feedback, revision], () => api.tasks.sendBackReview(taskId, feedback!, revision))
          }
          else await send('tasks.update', [taskId, { status: 'Done' }], () => api.tasks.update(taskId, { status: 'Done' }))

          const reminders = decision.reminders
          if (reminders?.length) {
            const settled = new Set<string>()
            const settle = async () => {
              const { messages } = await send('coordination.get', [projectId], () => api.coordination.get(projectId))
              for (const message of messages) {
                if (openMessage(message) && !settled.has(message.id) && message.action?.kind !== 'accept-rule'
                  && message.taskId === taskId
                  && reminders.some(reminder => reminder.id === message.id && reminder.ts === message.ts)) {
                  await send('coordination.done', [projectId, message.id], () => api.coordination.done(projectId, message.id))
                  settled.add(message.id)
                }
              }
            }
            try { await settle() }
            catch (error) {
              throw new InboxFollowUpError('Task decision saved. Could not mark its reminders handled. ' + reason(error), async () => {
                try { await settle() }
                catch (failure) { await refreshAfterFailure(failure) }
                await refresh()
              })
            }
          }
        }
      } else if (decision.kind === 'plan') {
        const { projectId, planId } = decision
        const plan = await atSource('plans.get', [projectId], () => api.plans.get(projectId))
        requireCurrent(plan?.id === planId && plan.projectId === projectId && plan.state === 'plan_proposed'
          && planDecisionRevision(plan) === decision.revision)
        const autoRun = input.autoRun === true
        await atSource('plans.approve', [projectId, planId, autoRun], () => api.plans.approve(projectId, planId, autoRun))
      } else if (decision.kind === 'coordination') {
        const { projectId, messageId, choice } = decision
        const { messages } = await atSource('coordination.get', [projectId], () => api.coordination.get(projectId))
        const message = messages.find(each => each.id === messageId)
        requireCurrent(message && openMessage(message) && messageDecisionRevision(message) === decision.revision
          && (choice === 'done' || message.action !== undefined))
        if (message.taskId !== undefined && message.action?.kind !== 'accept-rule') {
          const tasks = await readTasks(projectId, remote ? nodeId : undefined)
          const task = tasks.find(each => each.id === message.taskId && each.projectId === projectId)
          requireCurrent(task?.status !== 'Done' && !(task && personApprovalLine(task) !== undefined))
        }
        await atSource('coordination.' + choice, [projectId, messageId], () => api.coordination[choice](projectId, messageId))
      } else if (decision.kind === 'approval') {
        const { chatId, turnId, approvalId, allow } = decision
        const turns = await atSource('chats.live', [], () => api.chats.live())
        requireCurrent(turns.some(turn => turn.chatId === chatId && turn.turnId === turnId
          && turn.approvals.some(approval => approval.id === approvalId && approval.state === 'asking')))
        await atSource('chats.answer', [approvalId, allow], () => api.chats.answer(approvalId, allow))
      } else {
        const { projectId, chatId, proposalId, accept } = decision
        if (remote || !atWindow()) throw new Error('Confirm this proposal in PerkOS Runtime on its source computer.')
        requireCurrent(projectId === undefined ? sparkyOf(await api.bots.list())?.id === chatId : sparkyChatId(projectId) === chatId)
        const [history, turns] = await Promise.all([
          projectId === undefined ? api.chats.history(chatId) : api.projects.sparky.history(projectId),
          api.chats.live(),
        ])
        const shown = history.find(message => message.id === proposalId && message.role === 'assistant'
          && (projectId === undefined || (isSparkyAnswer(message.card) && !isTaskStopProposal(message.id.replace(/^result-/, '')))))
        requireCurrent(shown?.card?.kind === 'proposal' && shown.card.available
          && !history.some(message => message.id === 'result-' + proposalId))
        if (turns.some(turn => turn.chatId === chatId)) throw new Error('Wait for Sparky to finish answering.')
        if (projectId === undefined) await api.home.decideProposal(proposalId, accept, 'button')
        else await api.projects.sparky.decideProposal(projectId, proposalId, accept, 'button')
      }
    } catch (error) { await refreshAfterFailure(error) }

    try { await refresh() }
    catch (error) {
      throw new InboxFollowUpError('Decision saved. Could not refresh Inbox. ' + reason(error), async () => { await refresh() })
    }
  }
}
