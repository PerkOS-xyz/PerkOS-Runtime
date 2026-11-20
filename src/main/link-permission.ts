import type { Context } from '@deepseek-ai/cordis'
import { LINK_ACTIONS, type LinkAction, type LinkPermission, type LinkPermissionDraft, type LiveTurnView, type Project, type ProjectOverview, type Task } from '../shared/contract'
import { projectChatId, sparkyChatId } from '../shared/chats'
import { PERSON_APPROVALS, VIEW_CALLS } from './api'
import { TASK_RUN_EVIDENCE } from './core/task-run-evidence'

const [see, assign, talk, approve, agents, settings] = LINK_ACTIONS
const groups: ReadonlyArray<readonly [LinkAction, string]> = [
  [assign, `tasks.create tasks.update tasks.remove tasks.start tasks.stop tasks.resolve tasks.moveWaitingBuild
    coordination.done coordination.act router.handover plans.draft plans.update plans.discard`],
  [talk, `tasks.note chats.send chats.stop chats.clear projects.chat.send projects.chat.stop projects.chat.clear
    projects.sparky.send projects.sparky.stop projects.sparky.clear home.send nodes.send nodes.cancel`],
  [approve, 'tasks.reviewAgain tasks.sendBack projects.setMergeAfterApproval projects.setMerger'],
  [agents, 'bots.create bots.update bots.remove bots.copy'],
  [settings, `tasks.writeFile tasks.finishEditing chats.setAccess chats.pickFolder chats.setFolderPath chats.clearFolder
    desks.create desks.pickFolder desks.look orgs.create orgs.rename reports.setDailyHour notices.setPrefs notices.test
    runtimes.act projects.create projects.adopt projects.update projects.remove projects.pickFolder projects.setFolderPath
    projects.clearFolder projects.git.branch projects.git.commit projects.git.push projects.git.pull
    projects.git.openPullRequest projects.setAccess projects.setAllowed projects.closeCycle projects.closeCurrentCycle
    projects.setRebalanceWaiting projects.setAutoRun projects.setReviewLimit projects.setReviewRoundLimit
    projects.setSelfRepair projects.changeSetting checks.setSlots profile.update connections.connect
    connections.disconnect knowledge.write knowledge.remove knowledge.open nodes.setBuilderLimit brakes.stop brakes.resume`],
]
const byMethod = new Map(groups.flatMap(([action, names]) => names.split(/\s+/).map(name => [name, action] as const)))
const approvalSettings = new Set(['projects.setReview', 'projects.setMergePolicy', 'projects.setMergeAfterApproval', 'projects.setMerger'])
const approvalFields = new Set(['review', 'mergeAfterApproval', 'merger', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes'])
const projectOnly = new Set(`projects.git.status projects.git.diff projects.git.pullRequest projects.git.branch
  projects.git.commit projects.git.push projects.git.pull projects.git.openPullRequest projects.pickFolder
  projects.setFolderPath projects.clearFolder projects.setAllowed projects.setAccess projects.update
  projects.closeCycle projects.closeCurrentCycle reports.digest`.split(/\s+/))
const unscoped = new Set('nodes.self nodes.named runtimes.list bots.creationOptions folders.info'.split(' '))
const syncReads = new Set('oplog.vector oplog.since knowledge.sync.hello knowledge.sync.entries knowledge.sync.read'.split(' '))

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

export function permissionDraft(value: unknown): LinkPermissionDraft {
  function selection(key: string): 'all' | string[] {
    const selected = field(value, key)
    if (selected === 'all') return selected
    if (Array.isArray(selected) && selected.every(id => typeof id === 'string' && id !== '')) return [...new Set<string>(selected)]
    throw new Error('Choose all or select individual agents and projects.')
  }
  const may = field(value, 'may')
  if (!Array.isArray(may) || may.some(action => !LINK_ACTIONS.includes(action))) throw new Error('Choose what this computer may do.')
  const until = field(value, 'until')
  if (until !== undefined && (typeof until !== 'number' || !Number.isFinite(new Date(until).getTime()))) throw new Error('Choose a valid end date.')
  const taskLimit = field(value, 'taskLimit')
  if (taskLimit !== undefined && (typeof taskLimit !== 'number' || !Number.isSafeInteger(taskLimit) || taskLimit < 1)) throw new Error('The task limit must be a positive whole number.')
  return { agents: selection('agents'), projects: selection('projects'), may: [...new Set<LinkAction>(may)], until, taskLimit }
}

export function permissionEnd(permission: LinkPermission, now = Date.now()): number | undefined {
  if (permission.until !== undefined && permission.until <= now) return Math.min(permission.until, permission.endedAt ?? Infinity)
  return permission.endedAt
}

export function endMessage(at: number): string {
  return "This link's permission ended on " + new Date(at).toISOString() + '.'
}

export function includesId(scope: LinkPermission['agents'], id: unknown): boolean {
  return scope === 'all' || (typeof id === 'string' && scope.includes(id))
}

export function taskInPermission(permission: LinkPermission, task: Task): boolean {
  return includesId(permission.projects, task.projectId)
    && (task.agentId === undefined || includesId(permission.agents, task.agentId))
}

function turnInPermission(ctx: Context, permission: LinkPermission, { botId, chatId }: LiveTurnView): boolean {
  if (!includesId(permission.agents, botId)) return false
  if (chatId === botId) return true
  const projects = ctx.get('projects')
  if (chatId.startsWith('task-')) {
    const task = projects?.task(chatId.slice('task-'.length))
    return task !== undefined && taskInPermission(permission, task)
  }
  const ids = permission.projects === 'all' ? projects?.list().map(project => project.id) ?? [] : permission.projects
  return ids.some(id => chatId === projectChatId(id) || chatId === projectChatId(id, botId) || chatId === sparkyChatId(id))
}

function showProject(permission: LinkPermission, project: Project): Project {
  if (permission.agents === 'all') return project
  const { team, merger, ...details } = project
  return { ...details, team: team?.filter(seat => includesId(permission.agents, seat.agentId)),
    merger: includesId(permission.agents, merger?.agentId) ? merger : undefined }
}

type CallRule = { action: string; allowed: boolean; filter?: (result: unknown) => unknown }

/** Authorize the actual call before selecting handlers based on the caller's identity. */
export function linkCall(ctx: Context, permission: LinkPermission, method: string, args: unknown[], ended = permissionEnd(permission)): CallRule {
  const [first, second, third] = args
  const action = PERSON_APPROVALS.has(method) ? approve : byMethod.get(method)
    ?? (VIEW_CALLS.has(method) || unscoped.has(method) || syncReads.has(method) ? see : settings)
  const allResources = permission.agents === 'all' && permission.projects === 'all'
  const may = (each: LinkAction) => permission.may.includes(each)
  const allow = (allowed: boolean, filter?: CallRule['filter']): CallRule => ({ action, allowed, filter })
  if (ended !== undefined || !may(action)) return allow(false)
  if (allResources && LINK_ACTIONS.every(may)) return allow(true)
  if (syncReads.has(method) || unscoped.has(method)) return allow(true)
  // Raw sync writes can change assignments, approvals and settings in one batch. Only a full grant can apply them.
  if (!(VIEW_CALLS.has(method) || byMethod.has(method) || PERSON_APPROVALS.has(method))) return allow(false)
  if (method === 'tasks.create' || method === 'tasks.update') {
    const status = field(method === 'tasks.create' ? first : second, 'status')
    if ((status === 'Done' || status === 'Review') && !may(approve)) return { action: approve, allowed: false }
  }
  if (method === 'plans.approve' && !may(assign)) return { action: assign, allowed: false }
  if (method === 'plans.approve' && third === true && !may(settings)) return { action: settings, allowed: false }
  if (method === 'tasks.note' && third === true && !may(assign)) return { action: assign, allowed: false }
  if (method === 'tasks.resolve') {
    const conflict = typeof first === 'string' ? ctx.get('projects')?.task(first)?.conflicts?.find(each => each.id === second) : undefined
    if (conflict?.field === 'status' && !may(approve)) return { action: approve, allowed: false }
    if (permission.agents !== 'all' && (conflict?.field === 'agentId' || conflict?.field === 'ownerNode')) return allow(false)
  }
  if (approvalSettings.has(method) && !may(settings)) return { action: settings, allowed: false }
  const setting = method === 'projects.changeSetting' ? field(second, 'field') : undefined
  if (typeof setting === 'string' && approvalFields.has(setting) && !may(approve)) return { action: approve, allowed: false }
  if (allResources) return allow(true)
  if (method === 'bots.list') return allow(true, result => (result as { id: string }[]).filter(bot => includesId(permission.agents, bot.id)))
  if (method === 'projects.list') {
    return allow(true, result => (result as Project[]).filter(project => includesId(permission.projects, project.id))
      .map(project => showProject(permission, project)))
  }
  if (method === 'projects.overview') {
    return allow(true, result => (result as ProjectOverview[]).filter(project => includesId(permission.projects, project.projectId)).map(project => {
      if (permission.agents === 'all') return project
      const threads = project.threads.filter(thread => includesId(permission.agents, thread.botId))
      return { ...project, threads, working: threads.filter(each => each.state === 'working').length,
        waiting: threads.filter(each => each.state === 'waiting').length, waitingSince: undefined }
    }))
  }
  if (method === 'tasks.list' || method === 'tasks.snapshot') {
    const visible = (tasks: Task[]) => tasks.filter(task => taskInPermission(permission, task))
    return allow(includesId(permission.projects, first), result => {
      if (method === 'tasks.list') return visible(result as Task[])
      const snapshot = result as { tasks: Task[] }
      return { ...snapshot, tasks: visible(snapshot.tasks) }
    })
  }
  if (method === 'tasks.create') {
    const assigned = field(first, 'agentId')
    return allow(includesId(permission.projects, field(first, 'projectId'))
      && (assigned === undefined ? permission.agents === 'all' || field(first, 'ownerNode') === undefined : includesId(permission.agents, assigned)))
  }
  if (method === 'tasks.update' || TASK_CALLS.has(method)) {
    const project = method === 'tasks.update' ? third : method === TASK_RUN_EVIDENCE ? first : undefined
    const id = method === TASK_RUN_EVIDENCE ? second : first
    const projects = ctx.get('projects')
    const board = typeof project === 'string' && method === 'tasks.update' && includesId(permission.projects, project)
      ? projects?.board(project) : undefined
    const task = typeof id !== 'string' ? undefined : board === undefined ? projects?.task(id)
      : board.find(each => each.id === id) ?? board.find(each => each.code === id)
    if (task === undefined || !taskInPermission(permission, task)) return allow(false)
    if ((project !== undefined && project !== task.projectId)
      || (method === 'proof.image' && third !== undefined && third !== task.projectId)) return allow(false)
    if (permission.agents !== 'all' && method === 'tasks.start' && !includesId(permission.agents, ctx.get('work')?.assignedAgent(task))) return allow(false)
    if (permission.agents !== 'all' && method === 'tasks.update' && field(second, 'ownerNode') !== undefined && field(second, 'agentId') === undefined) return allow(false)
    const assigned = method === 'tasks.update' ? field(second, 'agentId')
      : method === 'tasks.moveWaitingBuild' ? third : method === 'router.handover' ? field(second, 'agentId') : undefined
    return allow(assigned === undefined || includesId(permission.agents, assigned))
  }
  if (method.startsWith('bots.')) {
    return allow(method === 'bots.create' || method === 'bots.copy' ? permission.agents === 'all' : includesId(permission.agents, first))
  }
  if (method === 'chats.answer') {
    const turn = ctx.get('live')?.list().find(each => each.approvals.some(item => item.id === first && item.state === 'asking'))
    return allow(turn !== undefined && turnInPermission(ctx, permission, turn))
  }
  if (method === 'chats.live') {
    return allow(true, result => (result as LiveTurnView[]).filter(turn => turnInPermission(ctx, permission, turn)))
  }
  if (method.startsWith('chats.')) {
    return allow(typeof first === 'string' && includesId(permission.agents, first) && ctx.get('bots')?.get(first) !== undefined)
  }
  if (method.startsWith('projects.chat.')) return allow(includesId(permission.projects, first)
    && includesId(permission.agents, method === 'projects.chat.send' ? third : second))
  if (projectOnly.has(method)) {
    const returnsProject = method === 'projects.update' || method === 'projects.closeCycle'
    return allow(includesId(permission.projects, first), returnsProject ? result => showProject(permission, result as Project) : undefined)
  }
  if (method.startsWith('projects.') || method.startsWith('plans.') || method.startsWith('coordination.') || method === 'tasks.buildWaits') {
    return allow(permission.agents === 'all' && includesId(permission.projects, first)
      && method !== 'projects.create' && method !== 'projects.adopt')
  }
  // Calls that span resources or take indirect identifiers need a trusted lookup before they can be scoped.
  return allow(false)
}

const TASK_CALLS = new Set([
  'tasks.remove', 'tasks.start', 'tasks.stop', 'tasks.note', 'tasks.moveWaitingBuild', 'tasks.resolve',
  'tasks.reviewAgain', 'tasks.sendBack', 'tasks.approve', 'tasks.mergeDecision', 'tasks.windowMergeDecision',
  'tasks.writeFile', 'tasks.finishEditing', 'tasks.folder', 'tasks.file', 'tasks.diff', 'tasks.reviewEvidence',
  'proof.image', TASK_RUN_EVIDENCE, 'router.handover',
])
