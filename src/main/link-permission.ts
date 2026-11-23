import type { Context } from '@deepseek-ai/cordis'
import { LINK_ACTIONS, type CoreEvent, type KnowledgeScope, type Bot, type LinkShare, type WorkState, type LinkAction, type LinkPermission, type LinkPermissionDraft, type LiveTurnView, type Project, type ProjectOverview, type Task } from '../shared/contract'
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
    projects.setSelfRepair projects.setLearnAlone projects.changeSetting checks.setSlots profile.update connections.connect
    connections.disconnect knowledge.write knowledge.remove knowledge.open nodes.setBuilderLimit nodes.requestUpdate brakes.stop brakes.resume`],
]
const byMethod = new Map(groups.flatMap(([action, names]) => names.split(/\s+/).map(name => [name, action] as const)))
const approvalSettings = new Set(['projects.setReview', 'projects.setMergePolicy', 'projects.setMergeAfterApproval', 'projects.setMerger'])
const approvalFields = new Set(['review', 'mergeAfterApproval', 'merger', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes'])
const projectOnly = new Set(`projects.folderReady projects.git.status projects.git.diff projects.git.pullRequest projects.git.branch
  projects.git.commit projects.git.push projects.git.pull projects.git.openPullRequest projects.pickFolder
  projects.setFolderPath projects.clearFolder projects.setAllowed projects.setAccess projects.update
  projects.closeCycle projects.closeCurrentCycle reports.digest`.split(/\s+/))
const unscoped = new Set('nodes.self nodes.named runtimes.list bots.creationOptions folders.info'.split(' '))
const syncReads = new Set('oplog.vector oplog.since knowledge.sync.hello knowledge.sync.entries knowledge.sync.read'.split(' '))

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

// RemoteAccess starts before the core services and owns the on-disk grants.
export const linkGrants = new WeakMap<Context, (nodeId: string) => LinkPermission | undefined>()

function visibleBots(permission: LinkPermission, bots: Bot[]): Bot[] {
  return bots.filter(bot => includesId(permission.agents, bot.id)).map(bot => {
    if (permission.projects === 'all' || bot.commandDeniedUntil === undefined) return bot
    const commandDeniedUntil = Object.fromEntries(Object.entries(bot.commandDeniedUntil)
      .filter(([id]) => includesId(permission.projects, id)))
    return { ...bot, commandDeniedUntil }
  })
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

function turnInPermission(ctx: Context, permission: LinkPermission, { botId, chatId }: Pick<LiveTurnView, 'botId' | 'chatId'>): boolean {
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
  const { team, merger, router, ...details } = project
  return { ...details, router: router === undefined ? undefined : { ...router, settings: undefined }, team: team?.filter(seat => includesId(permission.agents, seat.agentId)),
    merger: includesId(permission.agents, merger?.agentId) ? merger : undefined }
}

function visibleTasks(permission: LinkPermission, tasks: Task[]): Task[] {
  const selected = tasks.filter(task => taskInPermission(permission, task))
  if (permission.agents === 'all') return selected
  return selected.map(task => {
    const { reviews, attempt, pin, ...details } = task
    return {
      ...details,
      reviews: reviews?.filter(review => includesId(permission.agents, review.agentId)),
      attempt: includesId(permission.agents, attempt?.agentId) ? attempt : undefined,
      pin: pin?.agentId === undefined || includesId(permission.agents, pin.agentId) ? pin : undefined,
    }
  })
}

export function fullShare(permission: LinkPermission): boolean {
  return permission.agents === 'all' && permission.projects === 'all' && permission.may.includes(see)
    && permissionEnd(permission) === undefined
}

export function sharesScope(permission: LinkPermission, scope: unknown): boolean {
  if (!permission.may.includes(see) || permissionEnd(permission) !== undefined || typeof scope !== 'string') return false
  return scope === 'global' ? fullShare(permission)
    : scope.startsWith('project:') && includesId(permission.projects, scope.slice('project:'.length))
}

/** A peer on an older version has no advertised scope. */
export function readsScope(share: LinkShare | undefined, scope: string): boolean {
  if (share === undefined) return true
  return scope === 'global' ? share.agents === 'all' && share.projects === 'all'
    : includesId(share.projects, scope.slice('project:'.length))
}

export function workInPermission(permission: LinkPermission, work: WorkState): boolean {
  return includesId(permission.agents, work.agentId) && includesId(permission.projects, work.projectId)
}

/** Project log history includes previous assignments and cannot be redacted without changing shared records. */
export function sharesLog(permission: LinkPermission, scope: unknown): boolean {
  return permission.agents === 'all' && sharesScope(permission, scope)
}

export function versionForLink(computer: { version?: string; versionCommit?: string; updateRequestsSupported?: true }) {
  return { version: computer.version, versionCommit: computer.versionCommit, updateRequestsSupported: computer.updateRequestsSupported }
}

export function linkEvent(ctx: Context, permission: LinkPermission, event: CoreEvent): CoreEvent | undefined {
  if (fullShare(permission)) return event
  if (event.type === 'computer-name') return event
  if (event.type === 'computer') return { ...event, computer: versionForLink(event.computer) }
  if (!permission.may.includes(see) || permissionEnd(permission) !== undefined) return undefined
  if ('botId' in event && 'chatId' in event) return turnInPermission(ctx, permission, event) ? event : undefined
  switch (event.type) {
    case 'bots': return { ...event, bots: visibleBots(permission, event.bots) }
    case 'projects': return { ...event, projects: event.projects.filter(project => includesId(permission.projects, project.id))
      .map(project => showProject(permission, project)) }
    case 'tasks': return includesId(permission.projects, event.projectId)
      ? { ...event, tasks: visibleTasks(permission, event.tasks) } : undefined
    case 'work': return { ...event, work: event.work.filter(work => workInPermission(permission, work)) }
    case 'plan':
    case 'coordination': return permission.agents === 'all' && includesId(permission.projects, event.projectId) ? event : undefined
    case 'knowledge': return sharesScope(permission, event.scopeId) ? event : undefined
    case 'oplog': return sharesLog(permission, event.scope) ? event : undefined
    case 'activity':
    case 'task/milestone': {
      const task = event.taskId === undefined ? undefined : ctx.get('projects')?.task(event.taskId)
      if (task === undefined || !includesId(permission.projects, task.projectId)) return undefined
      if (permission.agents === 'all') return event
      const agentId = ctx.get('work')?.states().find(run => run.taskId === task.id)?.agentId ?? task.agentId
      return includesId(permission.agents, agentId) ? event : undefined
    }
    default: return undefined
  }
}

type CallRule = { action: string; allowed: boolean; filter?: (result: unknown) => unknown }

/** Authorize the actual call before selecting handlers based on the caller's identity. */
export function linkCall(ctx: Context, permission: LinkPermission, method: string, args: unknown[], ended = permissionEnd(permission)): CallRule {
  if (method === 'tasks.confirmSplit') return { action: approve, allowed: false }
  const [first, second, third] = args
  const action = PERSON_APPROVALS.has(method) ? approve : byMethod.get(method)
    ?? (VIEW_CALLS.has(method) || unscoped.has(method) || syncReads.has(method) ? see : settings)
  const allResources = permission.agents === 'all' && permission.projects === 'all'
  const may = (each: LinkAction) => permission.may.includes(each)
  const allow = (allowed: boolean, filter?: CallRule['filter']): CallRule => ({ action, allowed, filter })
  if (ended !== undefined || !may(action)) return allow(false)
  if (method === 'nodes.requestUpdate') return allow(allResources)
  if (allResources && LINK_ACTIONS.every(may)) return allow(true)
  if (method === 'nodes.self' && !allResources) return allow(true, result => {
    const { id, name } = result as { id: string; name: string }
    return { id, name, ...versionForLink(result as Parameters<typeof versionForLink>[0]) }
  })
  if (method === 'knowledge.sync.hello') return allow(true, allResources ? undefined : result => ({ id: field(result, 'id'), links: [] }))
  if (method.startsWith('knowledge.sync.') && syncReads.has(method)) return allow(sharesScope(permission, first))
  if (method === 'oplog.since' || method === 'oplog.vector') {
    if (first === 'global' && !allResources) return allow(true, () => method === 'oplog.since' ? [] : {})
    return allow(sharesLog(permission, first))
  }
  if (permission.projects !== 'all' && (method === 'runtimes.list' || method === 'bots.creationOptions' || method === 'folders.info')) {
    return method === 'runtimes.list' ? allow(true, () => []) : allow(false)
  }
  if (unscoped.has(method)) return allow(true)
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
  if (method === 'bots.list') return allow(true, result => visibleBots(permission, result as Bot[]))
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
  if (method === 'tasks.work') return allow(true, result => (result as WorkState[]).filter(work => workInPermission(permission, work)))
  if (method === 'knowledge.scopes') return allow(true, result => (result as KnowledgeScope[]).filter(scope => sharesScope(permission, scope.id)))
  if (method === 'knowledge.notes' || method === 'knowledge.read' || method === 'knowledge.overview') return allow(sharesScope(permission, first))
  if (method === 'tasks.list' || method === 'tasks.snapshot') {
    const visible = (tasks: Task[]) => visibleTasks(permission, tasks)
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
    if (method === 'tasks.reviewEvidence' && permission.agents !== 'all'
      && !task.reviews?.some(review => review.id === second && includesId(permission.agents, review.agentId))) return allow(false)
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
    && (permission.agents === 'all' || includesId(permission.agents, method === 'projects.chat.send' ? third : second)))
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
