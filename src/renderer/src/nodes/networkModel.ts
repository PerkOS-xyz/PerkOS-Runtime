import { defaultAvatar, SPARKY_AVATAR } from '../../../shared/avatars'
import type { AgentLoad, Bot, CheckSlots, NodeView, Project, RuntimeStatus } from '../../../shared/contract'
import { agentModel } from '../../../shared/model'
import { agentActivity, type AgentActivity } from '../agents/agentActivity'
import { nodeLine, type NodeTeam } from './nodeLine'

export type DeviceKind = 'linux' | 'desktop' | 'small-desktop' | 'laptop'
export type RoleKind = 'coordinator' | 'reviewer' | 'builder'
export type AgentState = 'offline' | 'working' | 'review' | 'free'

/** This computer, as the map needs it. */
export interface NetworkLocal {
  id: string
  name: string
  bots: Bot[]
  runtimes: RuntimeStatus[]
  fingerprint?: string | undefined
  activity?: AgentActivity | undefined
  version?: string | undefined
  versionCommit?: string | undefined
}

export interface NetworkFacts {
  chip?: string
  memoryGb?: number
  cores?: number
  checkSlots?: number
  version?: string
  versionCommit?: string
}

export interface NetworkAgent {
  bot: Bot
  role: RoleKind
  runtime: string
  model: string
  doing: string
  load: AgentLoad | undefined
  busy: boolean
  /** Absent until its computer's first activity arrives. */
  state?: AgentState
}

export interface NetworkComputer {
  id: string
  name: string
  here: boolean
  online: boolean
  fingerprint?: string
  /** The linked computer as listed; absent for this computer. */
  node?: NodeView
  /** Its problem or update, in nodeLine()'s words, when it has one. */
  notice?: string
  device: DeviceKind
  facts: NetworkFacts
  agents: NetworkAgent[]
}

export interface NetworkModel {
  computers: NetworkComputer[]
  /** The computer that merges; this computer when no project names one. */
  mergerId: string
  /** A project names the merger, so the map marks it. */
  mergerNamed: boolean
}

export function deviceKind(name: string, system: string | undefined): DeviceKind {
  if (system === 'Linux') return 'linux'
  if (/studio/i.test(name)) return 'desktop'
  if (/mini/i.test(name)) return 'small-desktop'
  return 'laptop'
}

export function roleKind(bot: Bot): RoleKind {
  if ((bot.avatar ?? defaultAvatar(bot.role, bot.name)) === SPARKY_AVATAR) return 'coordinator'
  return bot.role.trim().toLowerCase() === 'reviewer' ? 'reviewer' : 'builder'
}

function agentsOf(bots: Bot[], runtimes: RuntimeStatus[], activity: AgentActivity | undefined, node: NodeView | undefined): NetworkAgent[] {
  return bots.map(bot => {
    const runtime = runtimes.find(item => item.id === bot.runtime)
    const { busy, doing: previousDoing, load } = agentActivity(bot.id, activity, runtime, node)
    const work = activity?.work.filter(item => item.agentId === bot.id) ?? []
    const run = work.find(item => item.state === 'working')
    const legacyReview = run?.activity?.startsWith('Reviewing ') ? run.activity.slice('Reviewing '.length) : undefined
    const reviewing = run?.phase === 'review' || legacyReview !== undefined
    const state: AgentState | undefined = node?.state === 'offline' ? 'offline'
      : node !== undefined && activity === undefined ? undefined
      : reviewing ? 'review'
      : run !== undefined ? 'working'
      : 'free'
    const task = run?.taskLabel ?? (reviewing ? legacyReview : load?.current) ?? 'a task'
    const queued = work.filter(item => item.state === 'queued').length
    const action = reviewing ? `Reviewing ${task}` : run?.phase === 'checks' ? `Checks for ${task}` : run !== undefined ? `Working on ${task}` : 'Free'
    const doing = state === undefined || state === 'offline' ? previousDoing : queued > 0 ? `${action} · +${queued} queued` : action
    return { bot, role: roleKind(bot), runtime: runtime?.label ?? bot.runtime, model: agentModel(bot), busy, doing, load, ...(state === undefined ? {} : { state }) }
  })
}

function factsOf(runtimes: RuntimeStatus[], slots: CheckSlots | undefined, version: { version?: string | undefined; versionCommit?: string | undefined }): NetworkFacts {
  const computer = runtimes.find(item => item.builtin !== undefined)?.builtin?.computer
  const facts: NetworkFacts = {}
  if (computer?.chip) facts.chip = computer.chip
  if (computer !== undefined && computer.memoryGb > 0) facts.memoryGb = computer.memoryGb
  if (slots !== undefined) {
    facts.cores = slots.cores
    facts.checkSlots = slots.slots
  }
  if (version.version) facts.version = version.version
  if (version.versionCommit) facts.versionCommit = version.versionCommit
  return facts
}

/**
 * Every computer on the map with its agents and what each does now, and which one merges.
 * This computer comes first, then the linked ones as listed.
 */
export function networkModel({ local, nodes, teams, activity, projects, slots }: {
  local: NetworkLocal
  nodes: NodeView[]
  teams: Record<string, NodeTeam>
  activity: Record<string, AgentActivity> | undefined
  projects: Project[]
  slots: Record<string, CheckSlots>
}): NetworkModel {
  const system = (runtimes: RuntimeStatus[]): string | undefined => runtimes.find(item => item.builtin !== undefined)?.builtin?.computer.system
  const here: NetworkComputer = {
    id: local.id,
    name: local.name,
    here: true,
    online: true,
    ...(local.fingerprint === undefined ? {} : { fingerprint: local.fingerprint }),
    device: deviceKind(local.name, system(local.runtimes)),
    facts: factsOf(local.runtimes, slots[local.id], local),
    agents: agentsOf(local.bots, local.runtimes, local.activity, undefined),
  }
  const linked = nodes.map((node): NetworkComputer => {
    const team = teams[node.id]
    const runtimes = team?.runtimes ?? []
    const notice = node.problem !== undefined || node.updatingTo || node.updateError ? nodeLine(node) : undefined
    return {
      id: node.id,
      name: node.name,
      here: false,
      online: node.state === 'online',
      node,
      ...(node.fingerprint === undefined ? {} : { fingerprint: node.fingerprint }),
      ...(notice === undefined ? {} : { notice }),
      device: deviceKind(node.name, system(runtimes)),
      facts: factsOf(runtimes, slots[node.id], node),
      agents: agentsOf(team?.bots ?? [], runtimes, activity?.[node.id], node),
    }
  })
  const computers = [here, ...linked]
  const counts = new Map<string, number>()
  for (const project of projects) {
    const id = project.merger?.nodeId
    if (id !== undefined && computers.some(item => item.id === id)) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const most = Math.max(0, ...counts.values())
  if (most === 0) return { computers, mergerId: here.id, mergerNamed: false }
  const tied = computers.filter(item => counts.get(item.id) === most)
  const merger = tied.find(item => item.here) ?? tied[0]!
  return { computers, mergerId: merger.id, mergerNamed: true }
}

export function countsText(counts: ReturnType<typeof stateCounts>): string {
  return `${counts.working} working · ${counts.review} reviewing · ${counts.free} free`
}

/** How many agents are in each state. */
export function stateCounts(agents: NetworkAgent[]): Record<'working' | 'review' | 'free', number> {
  return {
    working: agents.filter(agent => agent.state === 'working').length,
    review: agents.filter(agent => agent.state === 'review').length,
    free: agents.filter(agent => agent.state === 'free').length,
  }
}
