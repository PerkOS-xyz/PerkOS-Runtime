/**
 * The `roster` service: every computer announces, in the shared global log,
 * its agents (with the business each works for) and how many tasks they are
 * on, so the leader can plan work across computers it may not be linked to.
 */
import { readAgentAccess } from '../../shared/agent-access'
import { randomUUID } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { localRuntimeAccess } from './runtime'
import type { ComputerVersion, RosterNode } from '../../shared/contract'
import type {} from './bots'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './orgs'
import type {} from './work'
import type { LinkShare } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'roster/reviewCapability'(): void
  }

  interface Context {
    roster: Roster
  }
}

const NODE = 'node'
const COMPUTER = 'computer'
type Announcement = Pick<ComputerVersion, 'version' | 'versionCommit' | 'largeReviewDiffs'> & { session: string; revision: number }

function readNode(nodeId: string, fields: Record<string, unknown>): RosterNode | undefined {
  if (typeof fields['name'] !== 'string') return undefined
  const agents = Array.isArray(fields['agents']) ? fields['agents'].flatMap((item): RosterNode['agents'] => {
    if (typeof item !== 'object' || item === null) return []
    const raw = item as Record<string, unknown>
    if (typeof raw['id'] !== 'string' || typeof raw['name'] !== 'string') return []
    const levels = raw['accessLevels']
    const access = Array.isArray(levels) && levels.every(level => level === 'ask' || level === 'full') ? { accessLevels: levels } : {}
    const accessCheck = readAgentAccess(raw.accessCheck)
    return [{ ...access, ...(accessCheck && { accessCheck }), id: raw['id'], name: raw['name'], ...(typeof raw['runtime'] === 'string' ? { runtime: raw['runtime'] } : {}), role: typeof raw['role'] === 'string' ? raw['role'] : '', ...(typeof raw['business'] === 'string' ? { business: raw['business'] } : {}), ...(typeof raw['contextWindow'] === 'number' && Number.isFinite(raw['contextWindow']) && raw['contextWindow'] > 0 ? { contextWindow: raw['contextWindow'] } : {}), ...(raw['sparky'] === true ? { sparky: true } : {}), ...(typeof raw.commandDeniedUntil === 'object' && raw.commandDeniedUntil !== null ? { commandDeniedUntil: Object.fromEntries(Object.entries(raw.commandDeniedUntil).filter(([, until]) => typeof until === 'number' && Number.isFinite(until))) } : {}) }]
  }) : []
  const reachable = Array.isArray(fields['reachable']) ? fields['reachable'].filter((id): id is string => typeof id === 'string') : []
  const fullAccessProjects = Array.isArray(fields['fullAccessProjects'])
    ? fields['fullAccessProjects'].filter((id): id is string => typeof id === 'string')
    : undefined
  const computer = fields[COMPUTER] as Announcement | undefined
  const version = typeof computer?.version === 'string' ? computer.version : undefined
  return { nodeId, ...(version === undefined ? {} : { version }), name: fields['name'], agents, reachable, fullAccessProjects, updateDraining: fields['updateDraining'] === true,
    ...(fields['diskHeld'] === true ? { diskHeld: true } : {}), busy: typeof fields['busy'] === 'number' ? fields['busy'] : 0 }
}

export class Roster extends Service {
  static readonly inject = ['oplog', 'nodes', 'bots', 'orgs', 'work', 'chats', 'projects']
  private lastPublished = ''
  private lastComputer = ''
  private disposed = false
  private readonly session = randomUUID()
  private revision = 0
  private readonly computers = new Map<string, Announcement>()

  constructor(ctx: Context) {
    super(ctx, 'roster')
    ctx.effect(() => () => { this.disposed = true })
    ctx.on('runtimes/changed', () => this.announce())
    ctx.on('bots/changed', () => this.announce())
    ctx.on('orgs/changed', () => this.announce())
    ctx.on('projects/changed', () => this.announce())
    ctx.on('nodes/changed', () => this.announce())
    ctx.on('nodes/event', (_nodeId, event) => { if (event.type === 'activity/link') this.announce() })
    ctx.on('nodes/version', () => this.publishComputer())
    ctx.on('oplog/changed', (scope, touched) => {
      if (scope !== 'global') return
      if (touched === undefined) {
        this.computers.clear()
        return
      }
      const self = this.ctx.nodes.self().id
      let reply = false
      let changed = false
      for (const { entity, entityId, field, node } of touched) {
        if (entity !== NODE || field !== COMPUTER || entityId === self || node !== entityId) continue
        const value = this.ctx.oplog.authored(scope, NODE, entityId, entityId)[COMPUTER] as Announcement | undefined
        const previous = this.computers.get(entityId)
        changed ||= (previous?.largeReviewDiffs === true) !== (typeof value?.session === 'string' && value.largeReviewDiffs === true)
        if (typeof value?.session !== 'string') {
          this.computers.delete(entityId)
          continue
        }
        reply ||= previous?.session !== value.session
        this.computers.set(entityId, value)
      }
      // A newly started peer may already have our last announcement on disk. Send it a fresh one.
      if (reply) this.publishComputer(true)
      if (changed) this.ctx.emit('roster/reviewCapability')
    })
    // Only a run starting or ending changes the load; streamed text does not.
    ctx.on('work/changed', () => this.announce())
    this.announce()
    this.publishComputer()
  }

  private publishComputer(reply = false): void {
    const { id, version, versionCommit, largeReviewDiffs } = this.ctx.nodes.self()
    const published = JSON.stringify([version, versionCommit, largeReviewDiffs])
    if (!reply && published === this.lastComputer) return
    const computer: Announcement = { version, versionCommit, largeReviewDiffs, session: this.session, revision: ++this.revision }
    this.ctx.oplog.write('global', NODE, id, { [COMPUTER]: computer })
    this.lastComputer = published
  }

  /** Only announcements received while this service is running can authorize a relayed large diff. */
  supportsLargeReviewDiffs(nodeId: string): boolean {
    return !this.ctx.nodes.rosterShares?.().has(nodeId) && this.computers.get(nodeId)?.largeReviewDiffs === true && this.reviewReachable().has(nodeId)
  }

  /** Write this computer's agents and load; a value that did not change is not written again. */
  async announce(): Promise<void> {
    if (this.disposed) return
    const self = this.ctx.nodes.self()
    const orgs = new Map(this.ctx.orgs.list().map(org => [org.id, org.name]))
    const bots = this.ctx.bots.list()
    const publish = (agents: RosterNode['agents']): void => {
      const fullAccessProjects = this.ctx.projects.list().filter(project => project.access === 'full').map(project => project.id).sort()
      const fields = { name: self.name, agents, fullAccessProjects, reachable: [...this.ctx.nodes.reachable()].sort(), busy: this.ctx.work.states().length,
        updateDraining: this.ctx.nodes.self().updateDraining === true, diskHeld: this.ctx.work.diskHold !== undefined }
      const serialized = JSON.stringify(fields)
      if (serialized === this.lastPublished) return
      this.ctx.oplog.write('global', NODE, self.id, fields)
      this.lastPublished = serialized
    }
    const cached = new Map(this.list().find(node => node.nodeId === self.id)?.agents.map(agent => [agent.id, agent.contextWindow]))
    const agent = (bot: typeof bots[number], contextWindow: number | undefined): RosterNode['agents'][number] => ({
      id: bot.id,
      name: bot.name,
      role: bot.role,
      runtime: bot.runtime,
      accessLevels: localRuntimeAccess(this.ctx, bot.runtime),
      business: bot.orgId === undefined ? undefined : orgs.get(bot.orgId),
      contextWindow,
      ...(bot.avatar === SPARKY_AVATAR ? { sparky: true } : {}),
      ...(bot.accessCheck === undefined ? {} : { accessCheck: bot.accessCheck }),
      ...(bot.commandDeniedUntil === undefined ? {} : { commandDeniedUntil: bot.commandDeniedUntil }),
    })
    publish(bots.map(bot => agent(bot, cached.get(bot.id))))
    const agents = await Promise.all(bots.map(async bot => {
      // Silent: a reviewer whose model cannot be read is listed without its context window; picking it for work says the error.
      const picked = bot.role.trim().toLowerCase() === 'reviewer' ? await this.ctx.chats.pick(bot).catch(() => undefined) : undefined
      const contextWindow = picked && !('error' in picked) ? picked.runtime.contextWindow?.(picked.model) ?? (await picked.runtime.route?.(picked.model).catch(() => undefined))?.contextWindow : undefined
      return agent(bot, contextWindow)
    }))
    if (this.disposed || JSON.stringify(bots) !== JSON.stringify(this.ctx.bots.list())) return
    publish(agents)
  }

  /** Review records and verdicts relay through the existing shared project log. */
  reviewReachable(): Set<string> {
    const reachable = this.ctx.nodes.reachable()
    const roster = new Map(this.list().map(node => [node.nodeId, node]))
    // Iterating the set also visits additions; cycles terminate after each id once.
    for (const id of reachable) {
      for (const neighbor of roster.get(id)?.reachable ?? []) reachable.add(neighbor)
    }
    reachable.delete(this.ctx.nodes.self().id)
    return reachable
  }

  forLink(agents: LinkShare['agents'], projects: LinkShare['projects']): RosterNode {
    const { id, name, version } = this.ctx.nodes.self()
    const fields = this.ctx.oplog.authored('global', NODE, id, id)
    const ids = agents === 'all' ? undefined : new Set(agents)
    const roster = readNode(id, { name, agents: fields.agents })
    const visible = roster?.agents.filter(agent => ids === undefined || ids.has(agent.id)).map(agent => {
      if (projects === 'all' || agent.commandDeniedUntil === undefined) return agent
      const commandDeniedUntil = Object.fromEntries(Object.entries(agent.commandDeniedUntil).filter(([id]) => projects.includes(id)))
      return { ...agent, commandDeniedUntil }
    }) ?? []
    return { nodeId: id, name, version, busy: 0, agents: visible, ...(this.ctx.work.diskHold === undefined ? {} : { diskHeld: true }) }
  }

  /** @returns every computer as it last announced itself, this one first. */
  list(): RosterNode[] {
    const self = this.ctx.nodes.self().id
    const shares = this.ctx.nodes.rosterShares?.() ?? new Map<string, RosterNode>()
    return [...shares.values(), ...this.ctx.oplog.list('global', NODE)
      .filter(each => !shares.has(each.id))
      .flatMap(each => {
        const node = readNode(each.id, each.fields)
        return node === undefined ? [] : [node]
      })]
      .sort((a, b) => (a.nodeId === self ? -1 : b.nodeId === self ? 1 : a.name.localeCompare(b.name)))
  }
}
