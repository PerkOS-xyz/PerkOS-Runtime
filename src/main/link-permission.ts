import { EXACT_BUILD_STOP_RECEIPT, STOP_EXACT_BUILD } from '../shared/build-stop'
import { EXACT_TASK_NOTE } from '../shared/task-note'
import { SEND_BACK_REVIEW_ANCHOR } from '../shared/review-feedback'
import { FOLDER_DELIVERY_FILE, LINK_FOLDER_CRITERION_EVIDENCE } from '../shared/folder-delivery'
import type { Context } from '@deepseek-ai/cordis'
import type { ComputerVersion } from '../shared/contract'
import { LINK_ACTIONS, type CoreEvent, type ChatMessage, type InboxProposal, type KnowledgeScope, type HomeSummary, type Bot, type LinkShare, type WorkState, type LinkAction, type LinkPermission, type LinkPermissionDraft, type LiveTurnView, type Project, type ProjectOverview, type Task } from '../shared/contract'
import { LINKED_DESK_HANDOFF_OFFER, LINKED_DESK_HANDOFF_PREFLIGHT, LINKED_DESK_HANDOFF_RESULT } from '../shared/desk-handoff'
import { projectChatId, sparkyChatId, sparkyChatProject } from '../shared/chats'
import { PERSON_APPROVALS, VIEW_CALLS } from './api'
import { scopeProject } from './core/board'
import { NOT_TO_LINKED_COMPUTERS } from './events'
import { MAIN_TEST_CALL } from './core/main-test-call'
import { PR_DIAGNOSIS, PR_RETRY } from './core/pull-request-retry'
import { FINISH_LINKED_REPLACEMENT, FINISH_REVIEW } from '../shared/sparky-proposal'
import { TASK_RUN_EVIDENCE } from './core/task-run-evidence'
import { APPROVE_FOLDER_DELIVERY, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT, REVIEW_SEND_BACK_RECEIPT, SEND_BACK_REVIEW } from '../shared/review'
import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CHECKS, REVIEW_CRITERION_CAPTURE, REVIEW_CRITERION_CHECK, REVIEW_CRITERION_DIFF } from '../shared/review-criterion-evidence'
import { COMMENT_ON_REVIEW } from '../shared/review-comments'

const [see, assign, talk, approve, agents, settings] = LINK_ACTIONS
const groups: ReadonlyArray<readonly [LinkAction, string]> = [
  [assign, `tasks.create tasks.createOnce tasks.update tasks.remove tasks.start tasks.stop ${STOP_EXACT_BUILD} ${EXACT_BUILD_STOP_RECEIPT} tasks.resolve tasks.moveWaitingBuild
    coordination.done coordination.act router.handover plans.draft plans.update plans.discard`],
  [talk, `tasks.note ${EXACT_TASK_NOTE} chats.send chats.stop chats.clear projects.chat.send projects.chat.stop projects.chat.clear
    projects.sparky.send projects.sparky.stop projects.sparky.clear home.send nodes.send nodes.cancel`],
  [approve, `tasks.reviewAgain ${REVIEW_AGAIN_EXACT} ${REVIEW_AGAIN_RECEIPT} tasks.sendBack ${SEND_BACK_REVIEW} ${SEND_BACK_REVIEW_ANCHOR} ${REVIEW_SEND_BACK_RECEIPT} projects.setMergeAfterApproval projects.setMerger`],
  [agents, 'bots.create bots.update bots.remove bots.copy bots.checkAccess'],
  [settings, `tasks.writeFile tasks.finishEditing chats.setAccess chats.pickFolder chats.setFolderPath chats.clearFolder
    desks.create desks.pickFolder desks.look orgs.create orgs.rename reports.setDailyHour notices.setPrefs notices.test
    runtimes.act projects.create projects.adopt projects.update projects.remove projects.pickFolder projects.setFolderPath projects.folderPreview projects.folderStart projects.folderJob projects.folderCancel projects.folderDecide
    projects.clearFolder projects.git.branch projects.git.commit projects.git.push projects.git.pull
    projects.git.openPullRequest projects.setAccess projects.setAllowed projects.closeCycle projects.closeCurrentCycle
    projects.setRebalanceWaiting projects.setAutoRun projects.setReviewLimit projects.setReviewRoundLimit
    projects.setSelfRepair projects.setLearnAlone projects.changeSetting checks.setSlots profile.update connections.connect
    connections.disconnect knowledge.write knowledge.remove knowledge.open nodes.setBuilderLimit nodes.requestUpdate nodes.requestIdleUpdate brakes.stop brakes.resume`],
]
const byMethod = new Map(groups.flatMap(([action, names]) => names.split(/\s+/).map(name => [name, action] as const)))
const approvalSettings = new Set(['projects.setReview', 'projects.setMergePolicy', 'projects.setMergeAfterApproval', 'projects.setMerger'])
const approvalFields = new Set(['review', 'mergeAfterApproval', 'merger', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes'])
const projectOnly = new Set(`projects.folderReady projects.git.status projects.git.diff projects.git.pullRequest projects.git.branch
  projects.git.commit projects.git.push projects.git.pull projects.git.openPullRequest projects.pickFolder
  projects.setFolderPath projects.clearFolder projects.setAllowed projects.setAccess projects.update
  projects.closeCycle projects.closeCurrentCycle projects.folderReadiness projects.folderPreview projects.folderStart projects.folderJob projects.folderCancel projects.folderDecide reports.digest`.split(/\s+/))
const unscoped = new Set('nodes.self nodes.named runtimes.list bots.creationOptions folders.info'.split(' '))
const syncReads = new Set('oplog.vector oplog.since knowledge.sync.hello knowledge.sync.entries knowledge.sync.read'.split(' '))

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

// RemoteAccess starts before the core services and owns the on-disk grants.
export const linkGrants = new WeakMap<Context, (nodeId: string) => LinkPermission | undefined>()

export const REACH_NEEDS_WINDOW = 'Confirm this change in the PerkOS window on the affected computer.'

export interface LinkReachChange {
  summary: string
  detail?: string
}

export interface SharedReachChange extends LinkReachChange {
  commands?: string[]
}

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

export function taskInPermission(permission: Pick<LinkPermission, 'agents' | 'projects'>, task: Task): boolean {
  return includesId(permission.projects, task.projectId)
    && (task.agentId === undefined || includesId(permission.agents, task.agentId))
}

function localOnly(ctx: Context, id: unknown): boolean {
  return typeof id === 'string' && ctx.get('projects')?.isLocalOnly?.(id) === true
}

function localChat(ctx: Context, chatId: string): boolean {
  const projects = ctx.get('projects')
  if (chatId.startsWith('task-')) return localOnly(ctx, projects?.task(chatId.slice('task-'.length))?.projectId)
  if (chatId.startsWith('sparky-')) return localOnly(ctx, sparkyChatProject(chatId))
  if (!chatId.startsWith('project-')) return false
  return projects?.list().some(({ id }) => localOnly(ctx, id)
    && (chatId === projectChatId(id) || chatId.startsWith(projectChatId(id) + '-'))) === true
}

export function grantedTaskChat(ctx: Context, permission: LinkPermission, chatId: unknown): Task | undefined {
  if (typeof chatId !== 'string' || !chatId.startsWith('task-') || ctx.get('bots')?.get(chatId)) return
  const task = ctx.get('projects')?.task(chatId.slice('task-'.length))
  if (task !== undefined && !localOnly(ctx, task.projectId) && taskInPermission(permission, task)) return task
}

function turnInPermission(ctx: Context, permission: LinkPermission, { botId, chatId }: Pick<LiveTurnView, 'botId' | 'chatId'>): boolean {
  if (!includesId(permission.agents, botId) || chatId === botId || localChat(ctx, chatId)) return false
  const projects = ctx.get('projects')
  if (chatId.startsWith('task-')) return grantedTaskChat(ctx, permission, chatId) !== undefined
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
  return permission.agents === 'all' && permission.projects === 'all' && LINK_ACTIONS.every(action => permission.may.includes(action))
    && permissionEnd(permission) === undefined
}

/** Raw log changes can change assignments, approvals and settings in one batch. */
export function allowsOplogPush(ctx: Context, permission: LinkPermission | undefined, scope: unknown): boolean {
  return permission !== undefined && fullShare(permission)
    && !localOnly(ctx, typeof scope === 'string' ? scopeProject(scope) : undefined)
}

export function guestGrant(ctx: Context, peer: string | undefined): LinkPermission | undefined {
  const permission = peer === undefined ? undefined : linkGrants.get(ctx.root)?.(peer)
  return permission !== undefined && !fullShare(permission) ? permission : undefined
}

export function sharesScope(permission: LinkPermission, scope: unknown): boolean {
  if (!permission.may.includes(see) || permissionEnd(permission) !== undefined || typeof scope !== 'string') return false
  return scope === 'global' ? permission.agents === 'all' && permission.projects === 'all'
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

export function versionForLink(computer: ComputerVersion, includeUpdates: boolean): ComputerVersion {
  const { version, versionCommit, updateRequestsSupported, updatesSupported, keepLatest, latestBuild, updateTarget,
    updatingTo, updateWaitReason, updateError, updateBlocked } = computer
  return { version, versionCommit, updateRequestsSupported,
    ...(includeUpdates ? { updatesSupported, keepLatest, latestBuild, updateTarget, updatingTo, updateWaitReason, updateError, updateBlocked } : {}) }
}

function folderCardInPermission(permission: LinkPermission, message: ChatMessage): boolean {
  const id = message.sparkyFolderJob?.projectId ?? (message.card?.kind === 'proposal' ? message.card.folderProjectId : undefined)
  return id === undefined || permission.may.includes(settings) && includesId(permission.projects, id)
}

export function linkEvent(ctx: Context, permission: LinkPermission, event: CoreEvent): CoreEvent | undefined {
  if (NOT_TO_LINKED_COMPUTERS.has(event.type)) return undefined
  if ('projectId' in event && localOnly(ctx, event.projectId)) return undefined
  if (event.type === 'oplog' && localOnly(ctx, scopeProject(event.scope))) return undefined
  if (event.type === 'knowledge' && localOnly(ctx, scopeProject(event.scopeId))) return undefined
  if (event.type === 'activity' && localOnly(ctx, ctx.get('projects')?.task(event.taskId)?.projectId)) return undefined
  if ('botId' in event && 'chatId' in event && localChat(ctx, event.chatId)) return undefined
  if (event.type === 'projects') event = { ...event, projects: event.projects.filter(project => !localOnly(ctx, project.id)) }
  if (event.type === 'work') event = { ...event, work: event.work.filter(work => !localOnly(ctx, work.projectId)) }
  if (event.type === 'turn/done' && !folderCardInPermission(permission, event.message)) return undefined
  if (fullShare(permission)) return event
  if (event.type === 'computer-name') return event
  const canSee = permission.may.includes(see) && permissionEnd(permission) === undefined
  if (event.type === 'computer') return { ...event, computer: versionForLink(event.computer, canSee) }
  if (!canSee) return undefined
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

export function deskHandoffLinkAllowed(permission: LinkPermission, ended = permissionEnd(permission)): boolean {
  return ended === undefined && permission.may.includes(see) && permission.may.includes(assign) && permission.may.includes(talk)
    && (permission.taskLimit === undefined || permission.completed < permission.taskLimit)
}

/** Authorize the actual call before selecting handlers based on the caller's identity. */
export function linkCall(ctx: Context, permission: LinkPermission, method: string, args: unknown[], ended = permissionEnd(permission)): CallRule {
  if (method === 'lend.grant') return { action: 'issue lending grants', allowed: false }
  if (method === 'nodes.cleanUp') return { action: 'clean up this computer', allowed: false }
  if (method === 'knowledge.privacy') return { action: 'read privacy labels', allowed: false }
  if (method === 'tasks.confirmSplit') return { action: approve, allowed: false }
  const action = PERSON_APPROVALS.has(method) ? approve : byMethod.get(method)
    ?? (VIEW_CALLS.has(method) || unscoped.has(method) || syncReads.has(method) ? see : settings)
  const may = (each: LinkAction) => permission.may.includes(each)
  const allow = (allowed: boolean, filter?: CallRule['filter']): CallRule => ({ action, allowed, filter })
  if (method === LINKED_DESK_HANDOFF_PREFLIGHT || method === LINKED_DESK_HANDOFF_OFFER || method === LINKED_DESK_HANDOFF_RESULT) {
    const [projectId, claim] = args
    const agentId = field(claim, 'agentId')
    const action = method === LINKED_DESK_HANDOFF_RESULT ? 'read this Desk decision'
      : method === LINKED_DESK_HANDOFF_OFFER ? 'send this Desk proposal' : 'verify this Desk recipient'
    return { action, allowed: deskHandoffLinkAllowed(permission, ended)
      && typeof projectId === 'string' && typeof agentId === 'string' && !localOnly(ctx, projectId)
      && includesId(permission.projects, projectId) && includesId(permission.agents, agentId) }
  }
  if (method === 'oplog.apply') return allow(ended === undefined && allowsOplogPush(ctx, permission, args[0]))
  if (ended !== undefined || !may(action)) return allow(false)
  // An exact request or receipt lookup also requires access to the underlying state.
  if ((method === 'tasks.createOnce' || method === STOP_EXACT_BUILD || method === EXACT_BUILD_STOP_RECEIPT || method === REVIEW_AGAIN_EXACT || method === REVIEW_AGAIN_RECEIPT) && !may(see)) return { action: see, allowed: false }
  if (localOnly(ctx, callProject(ctx, method, args))) return allow(false)
  if (method.startsWith('chats.') && typeof args[0] === 'string' && localChat(ctx, args[0])) return allow(false)
  if (method === 'chats.answer') {
    const turn = ctx.get('live')?.list().find(each => each.approvals.some(item => item.id === args[0] && item.state === 'asking'))
    if (fullShare(permission)) return allow(turn === undefined || !localChat(ctx, turn.chatId))
    return allow(turn !== undefined && turn.chatId !== turn.botId && includesId(permission.agents, turn.botId)
      && grantedTaskChat(ctx, permission, turn.chatId) !== undefined)
  }
  if (LINK_LISTS.has(method)) {
    const scope = (result: unknown) => filterLocalResult(ctx, method, result)
    const rule = linkGrantCall(ctx, permission, method, args, allow)
    return rule.allowed ? allow(true, result => scope(rule.filter ? rule.filter(result) : result)) : rule
  }
  return linkGrantCall(ctx, permission, method, args, allow)
}

function linkGrantCall(ctx: Context, permission: LinkPermission, method: string, args: unknown[], allow: (allowed: boolean, filter?: CallRule['filter']) => CallRule): CallRule {
  const [first, second, third] = args
  const allResources = permission.agents === 'all' && permission.projects === 'all'
  const full = fullShare(permission)
  const may = (each: LinkAction) => permission.may.includes(each)
  if (method === 'inbox.proposals') return allow(true, result => (result as InboxProposal[]).flatMap(
    ({ proposalId, chatId, botId, projectId, at }) => {
      const visible = botId !== undefined && (projectId === undefined ? fullShare(permission)
        : includesId(permission.projects, projectId) && includesId(permission.agents, botId) && !localOnly(ctx, projectId))
      return visible ? [{
        proposalId, chatId, botId, at, label: 'Sparky proposal pending',
        ...(projectId === undefined ? {} : { projectId }),
      }] : []
    },
  ))
  if (method === REVIEW_CRITERION_CAPTURE || method === REVIEW_CRITERION_CHECK || method === REVIEW_CRITERION_DIFF) {
    const task = typeof first === 'string' && typeof second === 'string' ? ctx.get('projects')?.task(first, second) : undefined
    return allow(task !== undefined && task.id === first && task.projectId === second && taskInPermission(permission, task))
  }
  if (method === 'nodes.requestUpdate' || method === 'nodes.requestIdleUpdate') return allow(allResources)
  if (method === 'nodes.acceptUpdateRelease') return allow(full && permission.until === undefined && permission.taskLimit === undefined)
  if (method === 'chats.history') return allow(full ? typeof first === 'string' : grantedTaskChat(ctx, permission, first) !== undefined,
    result => (result as ChatMessage[]).filter(message => folderCardInPermission(permission, message)))
  if (full) return allow(true)
  if (method === 'chats.live') {
    return allow(true, result => (result as LiveTurnView[]).filter(turn => turnInPermission(ctx, permission, turn)))
  }
  if (method.startsWith('chats.')) {
    return allow((method === 'chats.send' || method === 'chats.stop' || method === 'chats.clear')
      && grantedTaskChat(ctx, permission, first) !== undefined)
  }
  if (method === 'nodes.self' && !allResources) return allow(true, result => {
    const { id, name } = result as { id: string; name: string }
    return { id, name, ...versionForLink(result as ComputerVersion, true) }
  })
  if (method === 'knowledge.sync.hello') return allow(true, allResources ? undefined : result => ({
    id: field(result, 'id'), links: [], privacyLabels: field(result, 'privacyLabels'),
  }))
  if (method.startsWith('knowledge.sync.') && syncReads.has(method)) return allow(sharesScope(permission, first))
  if (method === 'oplog.since' || method === 'oplog.vector') {
    if (first === 'global' && !allResources) return allow(true, () => method === 'oplog.since' ? [] : {})
    return allow(sharesLog(permission, first))
  }
  if (permission.projects !== 'all' && (method === 'runtimes.list' || method === 'bots.creationOptions' || method === 'folders.info')) {
    return method === 'runtimes.list' ? allow(true, () => []) : allow(false)
  }
  if (unscoped.has(method)) return allow(true)
  if (!(VIEW_CALLS.has(method) || byMethod.has(method) || PERSON_APPROVALS.has(method))) return allow(false)
  if (method === 'tasks.create' || method === 'tasks.createOnce' || method === 'tasks.update') {
    const status = field(method === 'tasks.update' ? second : first, 'status')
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
  if (method === 'tasks.create' || method === 'tasks.createOnce') {
    const assigned = field(first, 'agentId')
    const allowed = includesId(permission.projects, field(first, 'projectId'))
      && (assigned === undefined ? permission.agents === 'all' || field(first, 'ownerNode') === undefined : includesId(permission.agents, assigned))
    return allow(allowed, method === 'tasks.createOnce' ? result => {
      const task = result as Task
      if (!taskInPermission(permission, task)) throw new Error('That task is unavailable on this link.')
      return task
    } : undefined)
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
  if (method === 'bots.checkAccess') {
    return allow(includesId(permission.agents, first)
      && (second == null || (includesId(permission.projects, second) && !localOnly(ctx, second))))
  }
  if (method.startsWith('bots.')) {
    return allow(method === 'bots.create' || method === 'bots.copy' ? permission.agents === 'all' : includesId(permission.agents, first))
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

function callProject(ctx: Context, method: string, [first, second, third]: unknown[]): unknown {
  if (method === REVIEW_CRITERION_CAPTURE || method === REVIEW_CRITERION_CHECK || method === REVIEW_CRITERION_DIFF) return second
  if (method === 'tasks.create' || method === 'tasks.createOnce') return field(first, 'projectId')
  if (method === 'projects.adopt') return field(first, 'id')
  if (method.startsWith('oplog.') || method.startsWith('knowledge.')) return typeof first === 'string' ? scopeProject(first) : undefined
  if (method === 'tasks.update' && localOnly(ctx, third)) return third
  if (method === 'proof.image' && localOnly(ctx, third)) return third
  if (PROJECT_CALLS.has(method)
    || /^(projects|plans|coordination|routines)\./.test(method)) return first
  if ((method.startsWith('tasks.') || TASK_CALLS.has(method) || method === FINISH_REVIEW || method === PR_RETRY) && typeof first === 'string') {
    return ctx.get('projects')?.task(first)?.projectId
  }
  return undefined
}

const PROJECT_CALLS = new Set([TASK_RUN_EVIDENCE, MAIN_TEST_CALL, PR_DIAGNOSIS, 'home.workload', 'reports.digest', 'tasks.list', 'tasks.snapshot', 'tasks.buildWaits', 'tasks.mergeCheckComputer'])

const LINK_LISTS = new Set(['projects.list', 'projects.overview', 'tasks.work', 'chats.live', 'knowledge.scopes', 'home.summary'])

function filterHome(ctx: Context, summary: HomeSummary): HomeSummary {
  const hidden = summary.projects.filter(project => localOnly(ctx, project.projectId))
  if (hidden.length === 0) return summary
  const hiddenIds = new Set(hidden.map(project => project.projectId))
  const hiddenNodes = new Set(hidden.map(project => `project:${project.projectId}`))
  for (const link of summary.graph.links) {
    if ((link.kind === 'on' || link.kind === 'about') && hiddenNodes.has(link.target)) hiddenNodes.add(link.source)
  }
  const projects = summary.projects.filter(project => !hiddenIds.has(project.projectId))
  const tasks = projects.flatMap(project => ctx.get('projects')?.board(project.projectId) ?? [])
  const agents = summary.agents.map(({ botId }) => {
    const owned = tasks.filter(task => task.agentId === botId)
    const current = owned.filter(task => task.status === 'In progress').sort((a, b) => b.updatedAt - a.updatedAt)[0]
    return {
      botId,
      backlog: owned.filter(task => task.status === 'Backlog').length,
      working: owned.filter(task => task.status === 'In progress').length,
      review: owned.filter(task => task.status === 'Review').length,
      done: owned.filter(task => task.status === 'Done').length,
      ...(current === undefined ? {} : { current: current.name }),
    }
  })
  const visiblePauses = summary.pausedReviewers?.length
    ? ctx.projects.pausedReviewers(projects.map(project => project.projectId))
    : summary.pausedReviewers
  return { ...summary, projects, agents,
    ...(visiblePauses === undefined ? {} : {
      pausedReviewers: visiblePauses.filter(({ nodeId, agentId }) =>
        summary.pausedReviewers?.some(pause => pause.nodeId === nodeId && pause.agentId === agentId)),
    }),
    review: summary.review.filter(item => !hiddenIds.has(item.projectId)),
    graph: {
      nodes: summary.graph.nodes.filter(node => !hiddenNodes.has(node.id)),
      links: summary.graph.links.filter(link => !hiddenNodes.has(link.source) && !hiddenNodes.has(link.target)),
    },
  }
}

function filterLocalResult(ctx: Context, method: string, result: unknown): unknown {
  if (method === 'home.summary') return filterHome(ctx, result as HomeSummary)
  if (method === 'projects.list') return (result as Project[]).filter(project => !localOnly(ctx, project.id))
  if (method === 'chats.live') return (result as LiveTurnView[]).filter(turn => !localChat(ctx, turn.chatId))
  if (method === 'knowledge.scopes') return (result as KnowledgeScope[]).filter(scope => !localOnly(ctx, scopeProject(scope.id)))
  return (result as (ProjectOverview | WorkState)[]).filter(item => !localOnly(ctx, item.projectId))
}

const TASK_CALLS = new Set([
  'tasks.remove', 'tasks.start', 'tasks.stop', STOP_EXACT_BUILD, EXACT_BUILD_STOP_RECEIPT, 'tasks.note', EXACT_TASK_NOTE, 'tasks.moveWaitingBuild', 'tasks.resolve',
  'tasks.reviewAgain', REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT, 'tasks.sendBack', SEND_BACK_REVIEW, SEND_BACK_REVIEW_ANCHOR, REVIEW_SEND_BACK_RECEIPT, 'tasks.approve', APPROVE_FOLDER_DELIVERY, LINK_FOLDER_CRITERION_EVIDENCE, LINK_REVIEW_CRITERION_EVIDENCE, COMMENT_ON_REVIEW, 'tasks.mergeDecision', 'tasks.windowMergeDecision',
  'tasks.writeFile', 'tasks.finishEditing', 'tasks.folder', 'tasks.file', FOLDER_DELIVERY_FILE, 'tasks.media', 'tasks.diff', 'tasks.reviewEvidence', REVIEW_CHECKS,
  'proof.image', TASK_RUN_EVIDENCE, 'router.handover', FINISH_LINKED_REPLACEMENT,
])
