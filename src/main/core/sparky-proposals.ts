import { taskScope } from './task-scope'
import type { Context } from '@deepseek-ai/cordis'
import type { Bot, BuildWait, Project, RosterNode, Routine, RoutineDraft, Task, TaskDraft, WorkState } from '../../shared/contract'
import { reviewDeliveryLabel, reviewDeliveryRevision } from '../../shared/review'
import type { Initiator } from '../../shared/initiator'
import { canFinishReplacedReview, copyNames, FINISH_REVIEW, parseHomeProposal, parseProposal, routineSchedule, type ProposalOutcome, type ReplacementReviewDecision, type ProposedAction as SharedAction } from '../../shared/sparky-proposal'
import { REVIEW_LIMIT } from '../../shared/review-limit'
import { DEFAULT_CHECK_MINUTES, DEFAULT_MERGE_MAX_DIFF, DEFAULT_MERGE_MAX_LINES, REVIEW_ROUND_CAP } from '../../shared/review'
import type { SparkyCard } from '../../shared/sparky-status'
import type { SettingAction } from '../../shared/sparky-settings'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { buildCandidates, buildPreference, buildersFor, isLocal, supportsRemoteAccess } from '../../shared/setup'
import { buildAccessNotice } from '../../shared/command-status'
import { buildAgentExclusion, buildAvailability, buildNodeExclusion, canMoveBeforeBuild, isMergingComputer, neverStarted, reportedBuildAccessNotice, type DestinationReason, type RouterStatus } from '../../shared/routing'
import { taskLabel, waitersOf } from '../../shared/tasks'
import { fileWaits, statedWait, statedWaitReason } from '../../shared/file-waits'
import { projectBuilders } from './runtime'
import { PR_RETRY } from './pull-request-retry'
import { builtInThemes } from '../../renderer/public/theme-palette.js'

type Agent = RosterNode['agents'][number] & { busyOn?: ReadonlySet<string>; free?: boolean; buildAccessNotice?: string }
export const STATUS_NOT_RECEIVED = 'status not received yet'
type Assignment = { id: string; name: string; pressure?: boolean; thermalPressure?: true; reason?: DestinationReason | typeof STATUS_NOT_RECEIVED; agents: Agent[]; candidates: Agent[]; agentNames: string[]; canCopy: boolean }

export function mergerBuildBlock(project: Project, nodeId: string, freeElsewhere: boolean): string | undefined {
  if (!isMergingComputer(project, nodeId)) return undefined
  const setting = project.router?.settings?.mergerBuilds ?? 'last'
  if (setting === 'never') return 'mergerBuilds is "never" for the merging computer in Project settings'
  if (setting === 'last' && freeElsewhere) {
    return 'mergerBuilds is "last" in Project settings and another computer has a free fitting builder'
  }
}

export function builderAccessFailures(agents: ReadonlyArray<Pick<Agent, 'name' | 'buildAccessNotice' | 'commandDeniedUntil' | 'accessCheck'>>, projectId?: string): string[] {
  return agents.flatMap(agent => {
    const notice = agent.buildAccessNotice ?? buildAccessNotice(agent, projectId)
    return notice === undefined ? [] : [agent.name + ': ' + notice]
  })
}

export function peerAgents(bots: Bot[] | undefined, peer: RosterNode | undefined, businessOf: (orgId: string) => string | undefined): Agent[] {
  const announced = peer?.agents ?? []
  const byId = new Map(announced.map(agent => [agent.id, agent]))
  const byRuntime = new Map(announced.filter(agent => agent.accessLevels !== undefined).map(agent => [agent.runtime, agent.accessLevels]))
  const businesses = new Map(bots?.flatMap(bot => {
    const business = byId.get(bot.id)?.business
    return bot.orgId === undefined || business === undefined ? [] : [[bot.orgId, business] as const]
  }))
  return bots?.map(({ id, name, role, runtime, orgId, avatar, commandDeniedUntil, accessCheck }) => {
    const agent = byId.get(id)
    return {
      id, name, role, runtime, commandDeniedUntil, accessCheck,
      business: orgId === undefined ? undefined : businessOf(orgId) ?? agent?.business ?? businesses.get(orgId) ?? orgId,
      sparky: avatar === SPARKY_AVATAR,
      accessLevels: (agent?.runtime === undefined || agent.runtime === runtime ? agent?.accessLevels : undefined) ?? byRuntime.get(runtime),
    }
  }) ?? announced
}
type Update = Extract<SharedAction, { kind: 'update' }> & { router?: true }
export type ProposedAction = Exclude<SharedAction, { kind: 'update' }> | Update

function deskTaskActions(json: string, home: boolean) {
  const replacements = new Map<number, ProposedAction>()
  if (json.length > 100_000) return { json, replacements }
  let raw: unknown
  try { raw = JSON.parse(json) } catch { return { json, replacements } }
  if (!Array.isArray(raw) || raw.length > 50) return { json, replacements }
  const actions = raw.map((entry: unknown, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const action = entry as Record<string, unknown>
    const { project, ...homeFields } = action
    const fields = home ? homeFields : action
    const start = { kind: 'start', task: fields.task }
    if (home && fields.kind === 'send-back') {
      replacements.set(index, parseProposal(JSON.stringify([fields]))[0]!)
    } else if (fields.kind === 'update' && fields.router === true) {
      // A release only changes the assignment. Validate its target and reject any accompanying edits.
      const { router: _router, ...target } = fields
      const [action] = parseProposal(JSON.stringify([{ ...target, kind: 'start' }]))
      if (action?.kind !== 'start') throw new Error('Choose a task to release.')
      replacements.set(index, { kind: 'update', task: action.task, router: true })
    } else return entry
    // Keep the original indices and let the shared Home parser check project IDs and delegate links.
    return home ? { ...start, project } : start
  })
  return { json: replacements.size === 0 ? json : JSON.stringify(actions), replacements }
}

function verifyWaitReasons(action: ProposedAction, request: string): ProposedAction {
  if (action.kind !== 'create') return action
  const { waits: proposed, waitReasons, ...create } = action
  const verified = (proposed ?? []).flatMap(ref => {
    const quote = waitReasons?.[ref]
    return typeof quote === 'string' && statedWait(quote, request) ? [[ref, quote] as const] : []
  })
  return verified.length === 0 ? create : { ...create, waits: verified.map(([ref]) => ref), waitReasons: Object.fromEntries(verified) }
}

export function parseDeskActions(json: string, request: string): ProposedAction[] {
  const parsed = deskTaskActions(json, false)
  return parseProposal(parsed.json).map((action, index) => verifyWaitReasons(parsed.replacements.get(index) ?? action, request))
}

export function parseDeskHomeActions(json: string, request: string) {
  const parsed = deskTaskActions(json, true)
  return parseHomeProposal(parsed.json, request).map((entry, index) => {
    const action = parsed.replacements.get(index) ?? entry.action
    return action === undefined ? entry : { projectId: entry.projectId, action: verifyWaitReasons(action, request), delegate: undefined }
  })
}

type Patch = Partial<Omit<TaskDraft, 'projectId' | 'status' | 'healthCause'>>
export type SettingCall =
  | ['projects.setReview', string, NonNullable<Project['review']>]
  | ['projects.setReviewLimit' | 'projects.setReviewRoundLimit', string, number]
  | ['projects.setAutoRun' | 'projects.setSelfRepair' | 'projects.setRebalanceWaiting' | 'projects.setLearnAlone' | 'projects.setMergeAfterApproval', string, boolean]
  | ['projects.setRouter', string, true | null | { moves: boolean }]
  | ['projects.update', string, Partial<Pick<Project, 'excludedBuildAgents' | 'excludedReviewAgents'>>]
  | ['projects.setMerger', string, Project['merger']]
  | ['projects.setMergePolicy', string, string[], number, number?, number?]

type WindowCall =
  | [typeof PR_RETRY, string, string, string]
  | [typeof FINISH_REVIEW, string, string | ReplacementReviewDecision]
  | ['tasks.create', TaskDraft]
  | ['routines.save', string, RoutineDraft | { id: string; enabled: boolean }]
  | ['routines.remove', string, string]
  | ['tasks.update', string, Patch, string]
  | ['tasks.start' | 'tasks.stop' | 'tasks.reviewAgain', string]
  | ['tasks.note', string, string]
  | ['tasks.sendBack', string, string, string?]
  | ['projects.closeCycle', string, string]
  | ['projects.update', string, { goal: string } | { theme: Project['theme'] | null }]
  | SettingCall
  | ['bots.copy', string, string[]]
  | ['nodes.call', string, 'bots.copy', [string, string[]]]

type ProposalRow = Extract<SparkyCard, { kind: 'proposal' }>['rows'][number]
export type CheckedAction = ProposalRow & { call: WindowCall; taskId?: string; group?: string; before?: unknown; creates?: string; assignmentReason?: string; teamNode?: string }

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export const agentKey = (nodeId: string, agentId: string): string => JSON.stringify([nodeId, agentId])

export function assignmentWork(ctx: Context, remote: ReadonlyMap<string, readonly WorkState[]> = new Map(),
  readBoard: (id: string) => readonly Task[] = id => ctx.projects.board(id)): Map<string, Map<string, string>> {
  const localId = ctx.nodes.self().id
  const occupied = new Map<string, Map<string, string>>()
  const markBusy = (nodeId: string, agentId: string | undefined, taskId: string, label: string) => {
    if (agentId === undefined) return
    const key = agentKey(nodeId, agentId)
    const tasks = occupied.get(key) ?? new Map<string, string>()
    tasks.set(taskId, label)
    occupied.set(key, tasks)
  }
  for (const [id, runs] of [...remote, [localId, ctx.get('work')?.states() ?? []] as const]) {
    for (const run of runs) markBusy(id, run.agentId, run.taskId, run.taskLabel ?? run.taskId)
  }
  for (const current of ctx.projects.list()) {
    for (const task of readBoard(current.id)) {
      if (task.status === 'Done') continue
      if (task.status === 'In progress' || task.dispatchState === 'queued' || task.dispatchState === 'working') {
        markBusy(task.ownerNode ?? localId, task.agentId, task.id, task.code ?? task.id)
      }
      const review = task.reviews?.find(record => record.id === task.reviewAttempt)
      if (review?.state === 'queued' || review?.state === 'reviewing') markBusy(review.nodeId, review.agentId, task.id, task.code ?? task.id)
    }
  }
  return occupied
}

export function assignments(ctx: Context, project: Project, remote?: ReadonlyMap<string, readonly WorkState[]>,
  live?: ReadonlyMap<string, { routing?: RouterStatus | undefined }>,
  readBoard: (id: string) => readonly Task[] = id => ctx.projects.board(id)): Assignment[] {
  const nodes = ctx.nodes
  const roster = ctx.get('roster')?.list() ?? []
  const orgs = new Map(ctx.orgs.list().map(org => [org.id, org.name]))
  const business = orgs.get(project.orgId)
  const occupied = assignmentWork(ctx, remote, readBoard)
  const localBots = ctx.bots.list()
  const self = nodes.self()
  const statuses = Object.fromEntries([...(live ?? [])].flatMap(([id, peer]) =>
    peer.routing === undefined ? [] : [[id, peer.routing]]))
  const local = live === undefined ? undefined : ctx.get('router')?.status()
  if (local !== undefined) statuses[self.id] = local
  const input = { project, settings: project.router?.settings, statuses, now: Date.now(), board: live === undefined ? [] : readBoard(project.id), promised: {} }
  const availability = local === undefined ? undefined : buildAvailability(self.id, input)
  const computers: Assignment[] = [
    {
      ...self,
      pressure: ctx.get('nodeLoad')?.pressure === true,
      agents: localBots.filter(bot => bot.orgId === undefined || bot.orgId === project.orgId),
      agentNames: localBots.map(bot => bot.name), canCopy: true,
      reason: availability?.reason,
      candidates: availability === undefined ? projectBuilders(ctx, project).candidates
        : availability.builders?.map(bot => ({ ...bot, role: bot.role ?? '' })) ?? [],
    },
    ...nodes.list().map<Assignment>(node => {
      const peer = roster.find(entry => entry.nodeId === node.id)
      const allAgents = peerAgents(nodes.knownBots(node.id), peer, id => orgs.get(id))
      const routing = Object.hasOwn(statuses, node.id) ? statuses[node.id] : undefined
      if (node.state !== 'online' || routing !== undefined) {
        const { builders, reason } = node.state === 'online'
          ? buildAvailability(node.id, input)
          : { builders: undefined, reason: 'not answering' as const }
        // The peer reports its own project membership, access, and current work.
        const byId = new Map(allAgents.map(agent => [agent.id, agent]))
        for (const builder of routing?.builders ?? []) {
          const agent = byId.get(builder.id)
          byId.set(builder.id, { ...agent, ...builder, role: builder.role ?? agent?.role ?? '',
            buildAccessNotice: reportedBuildAccessNotice(routing, project.id, builder) })
        }
        const agents = [...byId.values()]
        return {
          ...node, agents, agentNames: agents.map(agent => agent.name),
          canCopy: node.state === 'online', ...(reason === undefined ? {} : { reason }),
          candidates: builders?.map(builder => byId.get(builder.id)!) ?? [],
        }
      }
      const agents = allAgents
        .filter(agent => agent.business === undefined || agent.business === business || agent.business === project.orgId)
      const { candidates } = buildersFor(agents.map(agent => ({
        ...agent, avatar: agent.sparky === true ? SPARKY_AVATAR : undefined,
      })), project.orgId)
      return {
        ...node, agents, agentNames: allAgents.map(bot => bot.name), canCopy: node.state === 'online',
        ...(live === undefined ? {} : { reason: STATUS_NOT_RECEIVED }),
        candidates: node.state === 'online' && !node.thermalPressure && !node.updateDraining && !node.updatingTo
          ? buildCandidates(candidates, node.pressure).filter(agent =>
            buildAccessNotice(agent, project.id) === undefined && supportsRemoteAccess(project, peer, agent.runtime, agent.accessLevels)) : [],
      }
    }),
  ]
  return computers.map(node => {
    const exclusion = buildNodeExclusion(project, node.id)
    if (exclusion !== undefined) return { ...node, reason: exclusion, candidates: [] }
    if (Object.hasOwn(statuses, node.id)) return node
    return {
      ...node,
      candidates: node.candidates.filter(bot => buildAgentExclusion(project, node.id, bot.id) === undefined).map(bot => {
        const tasks = occupied.get(agentKey(node.id, bot.id))
        return tasks === undefined ? bot : { ...bot, busyOn: new Set(tasks.keys()) }
      }),
    }
  })
}

function numberedCopies(source: string, count: number, existing: readonly string[]): string[] {
  const numbered = /^(.*) (\d{1,58})$/.exec(source)
  const prefix = numbered?.[1] ?? source
  let number = BigInt(numbered?.[2] ?? '1')
  const used = new Set(existing.map(name => name.toLowerCase()))
  const names: string[] = []
  while (names.length < count) {
    const suffix = ' ' + ++number
    const name = (prefix.slice(0, 60 - suffix.length).trimEnd() + suffix).trim()
    if (!used.has(name.toLowerCase())) names.push(name)
  }
  return names
}

function freeFor(agent: Agent, taskId?: string): boolean {
  return agent.busyOn === undefined || (taskId !== undefined && agent.busyOn.size === 1 && agent.busyOn.has(taskId))
}

function fixedCreation(
  computers: readonly Assignment[], agent: string | undefined, computer: string | undefined,
  request: string, singleCreate: boolean,
): Pick<TaskDraft, 'ownerNode' | 'agentId' | 'pin'> | undefined {
  if (request === '') return undefined
  const suggested = computers.filter(node => computer === undefined ? node.agents.some(bot => bot.id === agent) : node.id === computer)
  const candidates = singleCreate ? computers : suggested
  if (candidates.length === 0) return undefined
  const clauses = request.split(/[.!?;](?=\s|$)|\n/).filter(clause => !/\b(?:don['’]t|do not|never|avoid|instead of)\b/i.test(clause))
  // Match a full name before a shorter one that it starts with, such as Codex 2 and Codex.
  const names = new Set(candidates.flatMap(node => [node, ...node.agents]).flatMap(({ name, id }) => [name, id].filter(Boolean)))
  const targets = [...names].sort((a, b) => b.length - a.length).map(name => name.replace(/[.*+?^()|[\]\\{}$]/g, '\\$&')).join('|')
  const target = new RegExp("\\b(?:to|on|with|for|use|by|named|let|have|give|ask)\\s+(?:(?:agent|computer)\\s+)?[“\"'‘`]*("
    + targets + ')(?![\\p{L}\\p{N}_-])', 'giu')
  const named = new Set(clauses.flatMap(clause => Array.from(clause.matchAll(target), match => match[1]!.toLowerCase())))
  const namesTarget = ({ name, id }: { name: string; id: string }) => named.has(name.toLowerCase()) || named.has(id.toLowerCase())
  const namedComputers = candidates.filter(namesTarget)
  const namedAgents = (namedComputers.length > 0 ? namedComputers : candidates).flatMap(node =>
    node.agents.filter(bot => (singleCreate || bot.id === agent) && namesTarget(bot))
      .map(bot => ({ ownerNode: node.id, agentId: bot.id })))
  if (namedAgents.length === 1) return { ...namedAgents[0]!, pin: true }
  if (namedComputers.length === 1) return { ownerNode: namedComputers[0]!.id, pin: true }
  const keep = singleCreate && suggested.length === 1 && clauses.some(clause =>
    /\b(?:keep|leave|pin|fix) (?:it|this task|the task) (?:right )?(?:there|where it is|on (?:that|the same) (?:computer|agent))\b/i.test(clause))
  if (!keep) return undefined
  const node = suggested[0]!
  const bot = node.agents.find(each => each.id === agent)
  return { ownerNode: node.id, ...(bot === undefined ? {} : { agentId: bot.id }), pin: true }
}

export function buildWaits(ctx: Context, project: Project, readBoard: (id: string) => readonly Task[] = id => ctx.projects.board(id)): Record<string, BuildWait> {
  if (ctx.get('nodeLoad')?.pressure !== true && !ctx.nodes.list().some(node => node.pressure)) return {}
  const tasks = readBoard(project.id)
  const computers = assignments(ctx, project, undefined, undefined, id => id === project.id ? tasks : readBoard(id))
  const pressured = new Map(computers.filter(node => node.pressure).map(node => [node.id, node]))
  const free = buildCandidates(computers.flatMap(node => node.pressure || isMergingComputer(project, node.id) ? []
    : node.candidates.filter(agent => freeFor(agent)).map(agent => ({
      ...agent, ownerNode: node.id, ownerName: node.name, agentId: agent.id, agentName: agent.name,
    }))))
  return Object.fromEntries(tasks.flatMap(task => {
    const ownerNode = task.ownerNode
    const computer = ownerNode === undefined ? undefined : pressured.get(ownerNode)
    if (ownerNode === undefined || computer === undefined || !(task.status === 'Backlog' || task.dispatchState === 'queued')
      || task.dispatchState === 'working') return []
    const waiting = task.status === 'In progress' && task.dispatchState === 'queued'
    const unstarted = task.status === 'Backlog' && task.dispatchState === undefined && neverStarted(task)
    const target = (waiting || unstarted) && task.pr === undefined && !task.reviews?.length && !ctx.get('brakes')?.stopped ? free[0] : undefined
    const move = target === undefined ? undefined : {
      ownerNode: target.ownerNode, ownerName: target.ownerName, agentId: target.agentId, agentName: target.agentName,
    }
    return [[task.id, { ownerNode, notice: `${computer.name} has no build slots available because it is ${pressureReason(computer)}.`, move }]]
  }))
}

const pressureReason = (computer: Assignment): string => computer.thermalPressure ? 'too hot' : 'short of memory'

const switchLabel = (value: boolean): string => value ? 'On' : 'Off'
const reviewLabel = (value: Project['review']): string => value === 'reviewer' ? 'Reviewer agent' : 'Person'
const routerLabel = (router: Project['router']): string => router === undefined ? 'Nobody' : router.name + ' (task moves ' + switchLabel(router.moves === true).toLowerCase() + ')'
const mergerLabel = (merger: Project['merger']): string => merger?.name ?? 'You, on GitHub'
const numberLabel = (value: number, unit: string): string => value.toLocaleString('en-US') + unit

export function checkSetting(project: Project, computers: readonly Assignment[], action: SettingAction): CheckedAction & { call: SettingCall } {
  const { id } = project
  const { field, value } = action
  const queueLimit = (limit: number) => limit === 0 ? '0 (no limit)' : String(limit)
  const row = (label: string, current: string, proposed: string, call: SettingCall, before?: unknown): CheckedAction & { call: SettingCall } =>
    ({ label: 'Change ' + label, details: ['Current: ' + current, 'Proposed: ' + proposed], setting: true, call, before })
  switch (field) {
    case 'theme':
      throw new Error('Propose project theme changes in Sparky chat for confirmation.')
    case 'review':
      return row('who reviews', reviewLabel(project.review), reviewLabel(value), ['projects.setReview', id, value])
    case 'reviewLimit':
      return row('the Review queue limit', queueLimit(project.reviewLimit ?? REVIEW_LIMIT), queueLimit(value), ['projects.setReviewLimit', id, value])
    case 'reviewRoundLimit':
      return row('the review round limit', String(project.reviewRoundLimit ?? REVIEW_ROUND_CAP), String(value), ['projects.setReviewRoundLimit', id, value])
    case 'router': {
      const current = project.router
      const local = computers[0]
      if (value === 'here' && local === undefined) throw new Error('This computer is unavailable.')
      const next = value === 'nobody' ? undefined : {
        nodeId: local!.id, name: local!.name, moves: current?.nodeId === local!.id && current.moves === true,
        ...(current?.settings === undefined ? {} : { settings: current.settings }),
      }
      if (next === undefined) delete project.router
      else project.router = next
      return row('who routes', routerLabel(current), routerLabel(next), ['projects.setRouter', id, value === 'here' ? true : null], current)
    }
    case 'routerMoves': {
      const current = project.router
      if (current === undefined) throw new Error('Choose a routing computer first.')
      project.router = { ...current, moves: value }
      return row('whether the router moves tasks', routerLabel(current), routerLabel(project.router), ['projects.setRouter', id, { moves: value }], current)
    }
    case 'excludedBuildAgents':
    case 'excludedReviewAgents': {
      const current = project[field] ?? []
      const label = (ids: string[]) => ids.join(', ') || 'None'
      return row(field === 'excludedBuildAgents' ? 'which agents are kept out of builds' : 'which agents are kept out of reviews', label(current), label(value), ['projects.update', id, { [field]: value }])
    }
    case 'merger': {
      let next: Project['merger']
      if (value !== null) {
        const node = computers.find(each => each.id === value.nodeId)
        const agent = node?.agents.find(each => each.id === value.agentId)
        if (node === undefined || agent === undefined) throw new Error('Choose an available merging agent on a known computer.')
        next = { nodeId: node.id, agentId: agent.id, name: agent.name + ' on ' + node.name.split(' · ')[0] }
      }
      return row('who merges', mergerLabel(project.merger), mergerLabel(next), ['projects.setMerger', id, next], project.merger)
    }
    case 'mergeMaxLines':
    case 'mergeMaxDiff':
    case 'checkMinutes': {
      const paths = project.mergeSensitivePaths ?? []
      const lines = project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES
      if (field === 'mergeMaxLines') {
        project.mergeMaxLines = value
        return row('maximum changed lines', numberLabel(lines, ' lines'), numberLabel(value, ' lines'), ['projects.setMergePolicy', id, paths, value])
      }
      if (field === 'mergeMaxDiff') {
        return row('maximum diff size', numberLabel(project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF, ' characters'), numberLabel(value, ' characters'), ['projects.setMergePolicy', id, paths, lines, value])
      }
      return row('the time limit for one check', numberLabel(project.checkMinutes ?? DEFAULT_CHECK_MINUTES, ' minutes'), numberLabel(value, ' minutes'), ['projects.setMergePolicy', id, paths, lines, undefined, value])
    }
    case 'mergeAfterApproval': {
      const label = (on: boolean) => on ? 'Merge on its own' : 'Ask me to merge'
      return row('what happens after approval', label(project.mergeAfterApproval === true), label(value), ['projects.setMergeAfterApproval', id, value])
    }
    case 'autoRun':
      return row('auto run', switchLabel(project.autoRun === true), switchLabel(value), ['projects.setAutoRun', id, value])
    case 'selfRepair':
      return row('self-repair', switchLabel(project.selfRepair !== false), switchLabel(value), ['projects.setSelfRepair', id, value])
    case 'learnAlone':
      return row('automatic rule acceptance', switchLabel(project.learnAlone !== false), switchLabel(value), ['projects.setLearnAlone', id, value])
    case 'rebalanceWaiting':
      return row('moving waiting tasks', switchLabel(project.rebalanceWaiting !== false), switchLabel(value), ['projects.setRebalanceWaiting', id, value])
  }
}

export function currentOpenCycle(project: Project) {
  return project.cycles?.find(cycle => cycle.id === project.currentCycleId && cycle.closedAt === undefined)
}

export function checkCycleClose(project: Project, number: unknown): CheckedAction & { call: ['projects.closeCycle', string, string] } {
  const cycle = currentOpenCycle(project)
  if (cycle === undefined || cycle.number !== number) throw new Error('Choose the current open cycle to close.')
  return { label: 'Close Cycle ' + cycle.number, details: ['Starts Cycle ' + (cycle.number + 1) + ' and carries unfinished tasks forward.'], call: ['projects.closeCycle', project.id, cycle.id] }
}

type Board = Pick<Task, 'id' | 'name' | 'code' | 'status' | 'parents' | 'agentId' | 'ownerNode' | 'dispatchState' | 'attempt' | 'files'>[]

// A later explicit update can close a cycle through a wait we add now.
function futureWaiters(board: Board, actions: readonly ProposedAction[], taskId: string): Set<string> {
  const graph = board.map(task => ({ id: task.id, code: task.code, parents: task.parents }))
  const resolve = (ref: string) => graph.find(task => task.id === ref || task.code?.toUpperCase() === ref.toUpperCase())
  const waiters = waitersOf(graph, taskId)
  for (const action of actions) {
    if (action.kind === 'create' && action.key !== undefined) {
      const parents = action.waits?.filter(ref => Object.hasOwn(action.waitReasons ?? {}, ref)).map(ref => resolve(ref)?.id ?? ref)
      graph.push({ id: '@' + action.key, code: undefined, parents })
    } else if (action.kind === 'update' && action.waits !== undefined) {
      const task = resolve(action.task)
      if (task === undefined) continue
      if (task.id === taskId) break
      task.parents = action.waits.map(ref => resolve(ref)?.id ?? ref)
    } else continue
    for (const id of waitersOf(graph, taskId)) waiters.add(id)
  }
  return waiters
}

/** Resolve only project-owned tasks and known assignments. Parent changes are projected in batch order. */
export function checkActions(
  project: Project, tasks: readonly Task[], computers: readonly Assignment[], actions: readonly ProposedAction[],
  created: ReadonlyMap<string, string> = new Map(), home = false, shown?: readonly CheckedAction[],
  routines: readonly Routine[] = [], request = '',
): CheckedAction[] {
  project = { ...project }
  const settings = new Set<SettingAction['field']>()
  const reservedNames = new Map(computers.map(node => [node.id, [...node.agentNames]]))
  // Recheck the live board in the same reference space used for the preview.
  const aliases = new Map([...created].map(([ref, id]) => [id, ref]))
  const board: Board = tasks.map(task => {
    const ref = aliases.get(task.id)
    return { ...task, ...(ref === undefined ? {} : { id: ref, code: undefined }), parents: task.parents?.map(id => aliases.get(id) ?? id) }
  })
  const get = (ref: string) => {
    const task = board.find(each => each.id === ref || each.code?.toUpperCase() === ref.toUpperCase())
    if (task === undefined) throw new Error('Task ' + ref + ' is not in this project.')
    return task
  }
  const expand = taskScope(project.folder)
  const freeElsewhere = (taskId?: string) => computers.some(node =>
    !isMergingComputer(project, node.id) && node.candidates.some(bot => freeFor(bot, taskId)))
  const unseen = computers.filter(node => node.reason === 'old status'
    || (node.reason === STATUS_NOT_RECEIVED && node.candidates.length === 0))
  const cannotSee = (names: string[]) => 'I cannot see yet which builders are free on ' + names.join(' and ')
    + '. Ask me again when its status arrives, or pick an agent.'
  let closed = false
  const singleCreate = actions.filter(action => action.kind === 'create').length === 1
  return actions.map((action, index) => {
    try {
      const task = 'task' in action ? get(action.task) : undefined
      const label = task === undefined ? '' : taskLabel(task)
      switch (action.kind) {
        case 'routine': {
          const { kind: _kind, ...draft } = action
          const computer = computers.find(each => each.id === draft.ownerNode)
          if (computer === undefined) throw new Error('Choose a known computer for the routine.')
          const agent = computer.agents.find(each => each.id === draft.agentId)
          if (agent === undefined) throw new Error('The routine agent is unavailable on ' + computer.name + '.')
          return {
            label: `Create routine ${draft.name}, ${routineSchedule(draft.every)}, for ${agent.name}`,
            details: ['Computer: ' + computer.name, draft.prompt, ...(draft.acceptance ? [draft.acceptance] : []),
              ...(draft.files ?? []).map(path => 'Deliver ' + path)],
            call: ['routines.save', project.id, { ...draft, enabled: true }],
          }
        }
        case 'routine-set':
        case 'routine-remove': {
          const routine = routines.find(each => each.id === action.routine && each.projectId === project.id)
          if (routine === undefined) throw new Error('That routine is not in this project.')
          if (action.kind === 'routine-remove') {
            return { label: 'Remove routine ' + routine.name, details: [], call: ['routines.remove', project.id, routine.id] }
          }
          return {
            label: (action.enabled ? 'Resume routine ' : 'Pause routine ') + routine.name, details: [],
            call: ['routines.save', project.id, { id: routine.id, enabled: action.enabled }],
          }
        }
        case 'copy-agent': {
          const node = computers.find(each => each.id === action.computer)
          if (node?.canCopy !== true) throw new Error('Choose this computer or an online linked computer.')
          const source = node.agents.find(bot => bot.id === action.source)
          if (source === undefined) throw new Error('The source agent is unavailable on ' + node.name + '.')
          const existing = reservedNames.get(node.id)!
          const names = copyNames(typeof action.copies === 'number' ? numberedCopies(source.name, action.copies, existing) : action.copies, existing)
          existing.push(...names)
          return {
            label: 'Copy ' + source.name + ' on ' + node.name,
            details: ['New agents: ' + names.join(', '), ...(action.addToTeam ? ['Add the copies to the project team.'] : [])],
            call: node === computers[0] ? ['bots.copy', source.id, names] : ['nodes.call', node.id, 'bots.copy', [source.id, names]],
            ...(action.addToTeam ? { teamNode: node.id } : {}),
          }
        }
        case 'create':
        case 'update': {
          if (action.kind === 'update' && action.router === true) {
            const original = tasks.find(each => each.id === task!.id)
            if (project.router?.moves !== true) throw new Error('Task routing is off for this project.')
            if (original === undefined || original.status !== 'Backlog' || original.dispatchState !== undefined || !neverStarted(original)) {
              throw new Error(label + ' must be waiting in Backlog before its first build.')
            }
            Object.assign(task!, { agentId: undefined, ownerNode: computers[0]?.id })
            return {
              label: 'Let the routing computer place ' + (task!.code ?? label), details: [], taskId: task!.id,
              call: ['tasks.update', task!.id, { agentId: '', pin: false }, project.id],
            }
          }
          const { name, prompt, acceptance, priority, agent, computer, waits } = action
          const approved = shown?.[index]?.call
          const confirmedCreate = action.kind === 'create' && approved?.[0] === 'tasks.create' ? approved[1] : undefined
          const files = action.kind === 'create'
            ? confirmedCreate?.files ?? (action.files === undefined ? undefined : expand(action.files))
            : action.files
          const patch: Patch = {}
          const details: string[] = []
          for (const [key, title, value] of [
            ['name', 'Name', name], ['prompt', 'What to do', prompt],
            ['acceptance', 'Done when', acceptance], ['priority', 'Priority', priority],
          ] as const) {
            if (value === undefined) continue
            Object.assign(patch, { [key]: value })
            if (key !== 'name' || action.kind !== 'create') details.push(title + ': ' + (value || 'Clear'))
          }
          if (action.kind === 'update' && waits !== undefined) {
            const parents = waits.map(get)
            const waiters = task === undefined ? new Set<string>() : waitersOf(board, task.id)
            if (parents.some(parent => parent.id === task?.id || waiters.has(parent.id))) throw new Error('Those waits would create a cycle.')
            patch.parents = [...new Set(parents.map(parent => parent.id))]
            details.push('Waits: ' + (parents.map(taskLabel).join(', ') || 'None'))
          }
          if (confirmedCreate !== undefined) {
            if (confirmedCreate.parents !== undefined) patch.parents = confirmedCreate.parents.map(ref => get(ref).id)
            if (confirmedCreate.waitNote !== undefined) patch.waitNote = confirmedCreate.waitNote
          }
          if (files !== undefined) patch.files = files
          let group: string | undefined
          let assignmentReason: string | undefined
          let moveLabel: string | undefined
          const freeOnOtherComputer = freeElsewhere(task?.id)
          const fixed = confirmedCreate?.pin === true ? confirmedCreate
            : action.kind === 'create' && confirmedCreate === undefined ? fixedCreation(computers, agent, computer, request, singleCreate)
            : undefined
          if (fixed !== undefined) {
            const node = computers.find(each => each.id === fixed.ownerNode)
            if (node === undefined) throw new Error('The fixed computer is no longer linked.')
            const bot = node.agents.find(each => each.id === fixed.agentId)
            if (fixed.agentId !== undefined && bot === undefined) throw new Error('The fixed agent is no longer available on ' + node.name + '.')
            const accessFailures = bot === undefined ? [] : builderAccessFailures([bot], project.id)
            if (accessFailures.length > 0) throw new Error(accessFailures.join(' '))
            patch.ownerNode = node.id
            if (bot !== undefined) patch.agentId = bot.id
            patch.pin = true
            group = 'on ' + node.name
            details.push('Fixed assignment: ' + (bot === undefined ? node.name : bot.name + ' on ' + node.name))
            const blocked = mergerBuildBlock(project, node.id, freeOnOtherComputer) ?? node.reason
            if (blocked !== undefined) assignmentReason = node.name + ': ' + blocked + '. The task will wait there.'
          } else if (confirmedCreate !== undefined) {
            const { ownerNode, agentId } = confirmedCreate
            const node = computers.find(each => each.id === ownerNode)
            const builder = node?.candidates.find(each => each.id === agentId)
            if (node !== undefined && mergerBuildBlock(project, node.id, freeOnOtherComputer) === undefined
              && builder !== undefined && freeFor(builder)) {
              patch.ownerNode = node.id
              patch.agentId = builder.id
            }
          } else if (agent !== undefined || computer !== undefined) {
            const choices = computers.filter(each => computer !== undefined
              ? each.id === computer
              : agent !== undefined && each.agents.some(bot => bot.id === agent))
            const chosen = choices[0]
            if (choices.length !== 1 || chosen === undefined) throw new Error('Choose one known computer for the assignment.')
            const bot = agent === undefined ? undefined : chosen.agents.find(each => each.id === agent)
            if (agent !== undefined && bot === undefined && chosen.reason !== STATUS_NOT_RECEIVED) {
              throw new Error('That agent is unavailable on the chosen computer.')
            }
            const mergerBlock = mergerBuildBlock(project, chosen.id, freeOnOtherComputer)
            const eligible = chosen.candidates.find(each => each.id === bot?.id)
            const available = (node: Assignment) => mergerBuildBlock(project, node.id, freeOnOtherComputer) === undefined
              ? node.candidates.filter(each => freeFor(each, task?.id)) : []
            const here = available(chosen)
            const ranked = buildCandidates([chosen, ...computers.filter(node => node !== chosen)].flatMap(node =>
              available(node).map(candidate => ({ ...candidate, node }))))
            const first = ranked[0]
            const replacement = first === undefined ? undefined : ranked.find(each => each.node === chosen
              && each.id === bot?.id && buildPreference(each) === buildPreference(first)) ?? first
            const destination = replacement?.node
            const router = action.kind === 'create' && project.router?.moves === true ? project.router : undefined
            if (replacement !== undefined && destination !== undefined) {
              if (task !== undefined && destination.id !== (task.ownerNode ?? computers[0]?.id)) {
                const original = tasks.find(each => each.id === (created.get(task.id) ?? task.id))
                if (original === undefined ? task.status !== 'Backlog' : !canMoveBeforeBuild(original)) {
                  throw new Error(label + ' has already started and cannot be moved to another computer.')
                }
                moveLabel = 'Move ' + label + ' to ' + replacement.name + ' on ' + destination.name
              }
              patch.ownerNode = destination.id
              patch.agentId = replacement.id
              group = 'on ' + destination.name
              details.push('Assignment: ' + replacement.name + ' on ' + destination.name)
            } else if (router !== undefined) {
              group = 'with the router'
              details.push('Assignment: router (' + router.name + ')')
            }
            const exclusion = buildNodeExclusion(project, chosen.id) ?? buildAgentExclusion(project, chosen.id, bot?.id)
            const blocked = bot !== undefined && eligible === undefined ? builderAccessFailures([bot], project.id).join(' ')
              : bot === undefined && here.length === 0 ? builderAccessFailures(chosen.agents, project.id).join(' ') : ''
            const reason = exclusion !== undefined ? chosen.name + ': ' + exclusion
              : mergerBlock !== undefined ? chosen.name + ': ' + mergerBlock
              : chosen.thermalPressure ? `${chosen.name} is ${pressureReason(chosen)}`
              : blocked !== '' ? blocked.replace(/\.$/, '')
              : chosen.reason === 'old status' ? 'I cannot see yet which builders are free on ' + chosen.name
              : chosen.reason === STATUS_NOT_RECEIVED ? (here.length === 0 || (agent !== undefined && eligible === undefined)
                ? chosen.name + ': ' + STATUS_NOT_RECEIVED : undefined)
              : chosen.reason !== undefined ? chosen.name + ': ' + chosen.reason
              : bot === undefined ? (here.length === 0 ? 'No free fitting builder is available on ' + chosen.name : undefined)
              : chosen.pressure && bot.runtime !== undefined && isLocal(bot.runtime) ? `${chosen.name} is ${pressureReason(chosen)}`
              : bot.free === false ? bot.name + ' is busy with another task'
              : eligible === undefined ? bot.name + ' cannot build this task at the project’s access level'
              : !freeFor(eligible, task?.id) ? bot.name + ' is busy with another task'
              : replacement?.id !== bot.id ? 'A builder is preferred for this task' : undefined
            if (reason !== undefined) {
              const choice = replacement?.name ?? (router === undefined ? undefined : 'the router')
              assignmentReason = choice === undefined && chosen.reason === 'old status'
                ? cannotSee([chosen.name])
                : reason + (choice === undefined ? '.' : ', so Sparky chose ' + choice + '.')
            }
          } else if (action.kind === 'create') {
            if (!home && action.router === true && project.router?.moves !== true) throw new Error('Task routing is off for this project.')
            if (project.router?.moves === true) {
              group = 'with the router'
              details.push('Assignment: router (' + project.router.name + ')')
            }
            const missing = unseen.filter(node => node.reason === STATUS_NOT_RECEIVED)
            const merger = computers.find(node => isMergingComputer(project, node.id))
            const block = merger === undefined || freeOnOtherComputer ? undefined : mergerBuildBlock(project, merger.id, false)
            assignmentReason = merger !== undefined && block !== undefined ? merger.name + ': ' + block + '.'
              : missing.length > 0 ? missing.map(node => node.name + ': ' + STATUS_NOT_RECEIVED + '.').join(' ')
              : unseen.length === 0 ? undefined : cannotSee(unseen.map(node => node.name))
          }
          if (action.kind === 'create' && project.router?.moves !== true && patch.ownerNode === undefined
            && (home || (assignmentReason !== undefined && (agent !== undefined || computer !== undefined || unseen.length > 0)))) {
            assignmentReason = [assignmentReason, 'This task will be created unassigned.'].filter(Boolean).join(' ')
          }
          if (assignmentReason !== undefined) details.push(assignmentReason)
          const explanation = assignmentReason === undefined ? {} : { assignmentReason }
          if (action.kind === 'create') {
            const creates = action.key !== undefined ? '@' + action.key : shown?.[index]?.creates
              ?? (files?.length || waits?.length ? '@file-waits:' + index : undefined)
            if (creates !== undefined) {
              if (board.some(each => each.id === creates)) throw new Error('Duplicate task key ' + action.key + '.')
              if (shown === undefined) {
                const reasons = new Map<string, string>()
                for (const ref of waits ?? []) {
                  if (!Object.hasOwn(action.waitReasons ?? {}, ref)) continue
                  const parent = get(ref)
                  reasons.set(parent.id, statedWaitReason(action.waitReasons![ref]!))
                }
                if (reasons.size > 0) patch.parents = [...reasons.keys()]
                const matches = fileWaits(files ?? [], board.filter(each => each.status !== 'Done'))
                const waiters = matches.length === 0 ? undefined
                  : futureWaiters([...board, { id: creates, name: action.name, status: 'Backlog', parents: patch.parents }],
                    actions.slice(index + 1), creates)
                for (const { id, file } of matches) {
                  if (!reasons.has(id) && waiters?.has(id)) continue
                  if (!reasons.has(id) && reasons.size >= 50) break
                  reasons.set(id, 'both change `' + file + '`.')
                }
                if (reasons.size > 0) {
                  patch.parents = [...reasons.keys()]
                  const lines = [...reasons].map(([id, why]) => {
                    const parent = get(id)
                    return 'Waits for ' + (parent.code ?? parent.name) + ': ' + why
                  })
                  patch.waitNote = lines.join('\n')
                  details.push(...lines)
                }
              }
            }
            const assigned = patch.ownerNode !== undefined
            const draft = { ...patch, ...(assigned ? { pin: patch.pin === true } : {}), name: action.name, projectId: project.id }
            if (creates !== undefined) {
              board.push({ ...draft, id: creates, status: 'Backlog' })
            }
            return {
              label: ['Create ' + action.name, ...(files ?? []).map(file => '`' + file + '`')].join(' '),
              details, ...explanation, ...(group === undefined ? {} : { group }),
              call: ['tasks.create', draft], ...(creates === undefined ? {} : { creates }),
            }
          }
          if (files !== undefined) details.push('Files: ' + (files.map(file => '`' + file + '`').join(', ') || 'Clear'))
          Object.assign(task!, patch)
          return { label: moveLabel ?? 'Change ' + label, details, ...explanation, taskId: task!.id, call: ['tasks.update', task!.id, patch, project.id] }
        }
        case 'close-cycle': {
          if (closed) throw new Error('Choose the current open cycle to close.')
          closed = true
          return checkCycleClose(project, action.cycle)
        }
        case 'setting':
          if (settings.has(action.field)) throw new Error('Propose only one change per setting.')
          settings.add(action.field)
          if (action.field === 'theme') {
            const current = project.theme ?? null
            const proposed = action.value
            const label = (theme: typeof proposed) => typeof theme === 'string' ? builtInThemes[theme]!.label : theme?.name ?? 'No project theme'
            return {
              label: 'Change the project theme',
              details: ['Current: ' + label(current), 'Proposed: ' + label(proposed)],
              setting: true,
              call: ['projects.update', project.id, { theme: proposed }],
              theme: { current, proposed },
            }
          }
          return checkSetting(project, computers, action)
        case 'goal':
          return { label: 'Change the project goal', details: [action.goal || 'Clear the goal'], call: ['projects.update', project.id, { goal: action.goal }] }
        case 'drop-wait': {
          const parent = get(action.parent)
          if (!task!.parents?.includes(parent.id)) throw new Error(label + ' does not wait for ' + taskLabel(parent) + '.')
          const parents = task!.parents.filter(id => id !== parent.id)
          task!.parents = parents
          return { label: 'Drop the wait for ' + taskLabel(parent) + ' from ' + label, details: [], taskId: task!.id, call: ['tasks.update', task!.id, { parents }, project.id] }
        }
        case 'start': {
          if (task!.status === 'Done' || task!.dispatchState === 'awaiting_merge') throw new Error(label + ' has already finished its work.')
          const exclusion = buildAgentExclusion(project, task!.ownerNode ?? computers[0]?.id, task!.agentId)
          if (exclusion !== undefined) throw new Error(label + ' · ' + exclusion + '. Open the task card to start it with its current assignee.')
          const pressured = computers.find(node => node.id === task!.ownerNode && node.pressure)
          if (pressured) throw new Error(`${label} is on a computer that is ${pressureReason(pressured)}.`)
          if (!task!.agentId && !task!.ownerNode) throw new Error('Choose a computer or agent for ' + label + ' first.')
          if (home) {
            const node = task!.ownerNode === undefined ? computers[0] : computers.find(each => each.id === task!.ownerNode)
            const agent = node?.candidates.find(each => each.id === task!.agentId)
            const block = node === undefined ? undefined : mergerBuildBlock(project, node.id, freeElsewhere(task!.id))
            if (node !== undefined && block !== undefined) throw new Error(node.name + ': ' + block + '.')
            if (node === undefined || agent === undefined || !freeFor(agent, task!.id)) {
              throw new Error('Assign a free fitting builder to ' + label + ' before starting it.')
            }
          }
          if (task!.parents?.some(id => board.some(parent => parent.id === id && parent.status !== 'Done'))) throw new Error(label + ' still waits for another task.')
          return { label: 'Start ' + label, details: [], taskId: task!.id, call: ['tasks.start', task!.id] }
        }
        case 'stop':
          return { label: 'Stop ' + label, details: [], taskId: task!.id, call: ['tasks.stop', task!.id] }
        case 'review-again':
          if (task!.status !== 'Review') throw new Error(label + ' is not in Review.')
          return { label: 'Review ' + label + ' again', details: [], taskId: task!.id, call: ['tasks.reviewAgain', task!.id] }
        case 'done': {
          if (!canFinishReplacedReview(task!, action.replacementPr)) throw new Error(label + ' must be in Review or held after a build attempt with a replacement pull request.')
          const decision = action.replacementPr === undefined ? action.reason : { reason: action.reason, replacementPr: action.replacementPr }
          const details = action.replacementPr === undefined ? [action.reason] : [action.reason, 'Replacement pull request ' + action.replacementPr]
          return { label: 'Move ' + label + ' from ' + task!.status + ' to Done', details, taskId: task!.id, call: [FINISH_REVIEW, task!.id, decision] }
        }
        case 'note':
          return { label: 'Send a note to ' + label, details: [action.note], taskId: task!.id, call: ['tasks.note', task!.id, action.note] }
        case 'send-back': {
          if (task!.status !== 'Review' && (task!.status === 'Done' || task!.dispatchState !== 'failed')) {
            throw new Error(label + ' is not in Review or stopped after a build failure.')
          }
          const details = [action.note]
          const call: Extract<WindowCall, ['tasks.sendBack', ...unknown[]]> = ['tasks.sendBack', task!.id, action.note]
          if (task!.status === 'Review') {
            const current = tasks.find(each => each.id === (created.get(task!.id) ?? task!.id))
            if (current === undefined) throw new Error(label + ' no longer has a review delivery.')
            const delivery = reviewDeliveryLabel(current)
            if (delivery !== undefined) details.push(delivery + (current.ownerName ? ' on ' + current.ownerName : ''))
            call.push(reviewDeliveryRevision(current))
          }
          return { label: 'Send back ' + label, details, taskId: task!.id, call }
        }
      }
    } catch (error) {
      throw new Error('Action ' + (index + 1) + ': ' + errorText(error))
    }
  })
}

export function proposalRows(actions: readonly CheckedAction[]): ProposalRow[] {
  const rows: ProposalRow[] = []
  for (let index = 0; index < actions.length;) {
    const first = actions[index]!
    let end = index + 1
    if (first.call[0] === 'tasks.create') {
      while (actions[end]?.call[0] === 'tasks.create' && actions[end]?.group === first.group) end++
    }
    const batch = actions.slice(index, end)
    rows.push(batch.length === 1 ? {
      label: first.label, details: first.details,
      ...(first.setting ? { setting: true } : {}),
      ...(first.theme === undefined ? {} : { theme: first.theme }),
    } : {
      label: 'Create ' + batch.length + ' tasks' + (first.group === undefined ? '' : ' ' + first.group),
      details: batch.map(each => [each.label, ...each.details].join('\n')),
    })
    index = end
  }
  return rows
}

function resolveCall(call: WindowCall, created: ReadonlyMap<string, string>): WindowCall {
  const id = (ref: string): string => {
    if (!ref.startsWith('@')) return ref
    const result = created.get(ref)
    if (result === undefined) throw new Error('Task ' + ref + ' was not created.')
    return result
  }
  const parents = <T extends Patch>(patch: T): T => patch.parents === undefined
    ? patch
    : { ...patch, parents: patch.parents.map(id) }
  switch (call[0]) {
    case 'tasks.create': return [call[0], parents(call[1])]
    case 'tasks.update': return [call[0], id(call[1]), parents(call[2]), call[3]]
    case 'tasks.start':
    case 'tasks.stop':
    case 'tasks.reviewAgain': return [call[0], id(call[1])]
    case 'tasks.note': return [call[0], id(call[1]), call[2]]
    case 'tasks.sendBack': return call[3] === undefined ? [call[0], id(call[1]), call[2]] : [call[0], id(call[1]), call[2], call[3]]
    default: return call
  }
}

export type ProposalVia = 'button' | 'voice' | 'words' | 'automatic'

export function journalProposalAction(
  ctx: Context, projectId: string, proposalId: string, action: CheckedAction, outcome: string,
  by: Initiator, via: ProposalVia, taskId?: string,
): void {
  ctx.get('log')?.write(outcome === 'failed' ? 'warn' : 'info', 'sparky.action', {
    by, projectId, taskId, data: { proposalId, action: action.call[0] === 'nodes.call' ? action.call[2] : action.call[0], label: action.label, outcome, via },
  })
}

export async function runProposal(
  ctx: Context, projectFor: (index: number) => string, proposalId: string, by: Initiator, via: ProposalVia,
  actions: readonly CheckedAction[], preflight: () => void, check: (index: number, created: ReadonlyMap<string, string>) => WindowCall,
  invoke: (...call: WindowCall) => unknown,
): Promise<{ content: string; outcomes: ProposalOutcome[] }> {
  const results: string[] = []
  const outcomes: ProposalOutcome[] = []
  const projects = new Map<string, { created: Map<string, string>; failedTasks: Set<string> }>()
  let preflightFailed = false
  try {
    preflight()
  } catch (error) {
    preflightFailed = true
    results.push('The proposal could not run. ' + errorText(error).replace(/\s+/g, ' '))
  }
  for (const [index, action] of actions.entries()) {
    const projectId = projectFor(index)
    const state = projects.get(projectId) ?? { created: new Map<string, string>(), failedTasks: new Set<string>() }
    projects.set(projectId, state)
    const { created, failedTasks } = state
    const taskRef = action.taskId ?? action.creates
    const skipTask = taskRef !== undefined && failedTasks.has(taskRef)
    let taskId = action.taskId?.startsWith('@') === true ? created.get(action.taskId) : action.taskId
    let outcome: ProposalOutcome = 'skipped'
    if (!preflightFailed && !skipTask) {
      try {
        let call = check(index, created)
        if (call[0] === 'routines.save' && !('name' in call[2])) {
          const [, id, change] = call
          const routine = ctx.projects.routines(id).find(each => each.id === change.id)
          if (routine === undefined) throw new Error('That routine no longer exists in this project.')
          call = ['routines.save', id, { ...routine, enabled: change.enabled }]
        }
        const result = await invoke(...resolveCall(call, created))
        if (action.teamNode !== undefined) {
          const nodeId = action.teamNode
          ctx.projects.addTeamAgents(projectId, (result as Bot[]).map(bot => ({
            seat: bot.id, agentId: bot.id, agentName: bot.name, role: bot.role, nodeId,
          })))
        }
        let placement = ''
        if (call[0] === 'tasks.create' && action.call[0] === 'tasks.create') {
          const task = result as Task | undefined
          taskId = task?.id
          if (taskId === undefined) throw new Error('The window did not return the created task.')
          if (action.creates !== undefined) created.set(action.creates, taskId)
          if (action.call[1].agentId !== undefined && call[1].agentId === undefined) {
            placement = ' The confirmed assignment is no longer available. Created unassigned'
              + (task?.placement === undefined ? '.' : ' and left for the router to place.')
          }
        }
        results.push(call[0] === PR_RETRY ? 'The pull request is open. You can review it on GitHub.' : 'Done: ' + action.label + '.' + placement)
        outcome = 'done'
      } catch (error) {
        results.push('Could not ' + action.label.charAt(0).toLowerCase() + action.label.slice(1) + ': ' + errorText(error))
        outcome = 'failed'
        if (taskRef !== undefined) failedTasks.add(taskRef)
      }
    } else if (skipTask) {
      results.push('Skipped: ' + action.label + '. An earlier action on the same task failed.')
    }
    outcomes.push(outcome)
    journalProposalAction(ctx, projectId, proposalId, action, outcome, by, via, taskId)
  }
  return { content: results.join('\n'), outcomes: preflightFailed ? outcomes.map(() => 'failed') : outcomes }
}
