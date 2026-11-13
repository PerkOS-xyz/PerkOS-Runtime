/**
 * The `nodes` service: this computer as one node of the person's PerkOS
 * network, and the other computers linked from it. Each computer runs its
 * own agents with its own subscriptions and folders; a linked computer's
 * agents are used from here over the link, and their work keeps running
 * there when this computer drops off (a trip, a bad network).
 *
 * What is written here for a linked computer waits in a durable queue
 * (`<dataDir>/nodes/<id>/outbox.json`) and goes once, in order, as soon as
 * that computer can take it: every message carries an id the other computer
 * keeps, so one sent again after a dropped link is not answered twice. What
 * was last read from a linked computer is saved (`cache.json`), so its
 * agents and chats still show while it is unreachable.
 */
import { runUpdateCommand, type AutoUpdate } from './auto-update'
import { randomBytes, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { ComputerVersion, Bot, ChatMessage, CoreEvent, NodeView, ProjectOverview, QueuedMessage, RuntimeStatus } from '../../shared/contract'
import type { NotPeer } from './account'
import { computerName } from './computer'
import { signedBy } from './node-key'
import { NodeLink, type LinkOptions } from './node-link'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    nodes: Nodes
  }
  interface Events {
    /** A computer was linked or unlinked, came online or dropped, or its queue changed. */
    'nodes/version'(computer: ComputerVersion): void
    'nodes/changed'(nodes: NodeView[]): void
    /** An event from a linked computer. */
    'nodes/event'(nodeId: string, event: CoreEvent): void
    /** A linked computer came back after more happened than it keeps. */
    'nodes/reset'(nodeId: string): void
  }
}

export interface NodesConfig {
  dataDir: string
  /** Reconnect pauses, for tests. */
  link?: LinkOptions
}

/** The port PerkOS Runtime serves other devices on. */
const DEFAULT_PORT = 3170
/** The most messages of one chat kept to show while its computer is unreachable. */
const CACHED_MESSAGES = 200
/** How soon a message waits again for an agent that was still answering, when no event says it finished. */
const BUSY_RETRY_MS = 15_000
/** How long after an answer ends there the next waiting message goes. */
const AFTER_TURN_MS = 250
/** Events that belong to the other computer's own window, never forwarded from it. */
const NOT_FORWARDED = new Set(['nodes', 'node/event', 'node/reset', 'remote'])

interface Linked {
  computer?: ComputerVersion
  id: string
  name: string
  url: string
  linkedAt: number
  lastSeenAt?: number
}

interface Cache {
  projects: ProjectOverview[]
  bots: Bot[]
  runtimes: RuntimeStatus[]
  histories: Record<string, ChatMessage[]>
  folders: Record<string, string | null>
}

/**
 * @param address - what the person typed: a name or address, with or without `http://` and a port.
 * @returns the computer's base address, such as `http://zknexuss-mac-studio:3170`.
 */
export function nodeAddress(address: string): string {
  const typed = address.trim()
  if (typed === '') throw new Error('Write the other computer\'s address or name.')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`)
  } catch {
    throw new Error('That address does not look right. Write it as it shows on the other computer, such as http://100.64.0.2:3170.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The address starts with http:// or https://.')
  if (url.port === '' && url.protocol === 'http:') url.port = String(DEFAULT_PORT)
  return url.origin
}

/** Words for an error from a call. */
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** What a computer answers when it lets this one in. */
interface Admitted { token?: unknown; node?: { id?: unknown; name?: unknown }; error?: unknown }

/** Why the other computer's account statement was not taken, said to the person at this one. */
const NOT_LINKED: Record<NotPeer, string> = {
  'signed-out': 'This computer is no longer signed in to PerkOS. Sign in again, or link with a code.',
  'not-a-statement': 'That computer did not show a PerkOS account this one can check. Link it with a code.',
  'another-account': 'That computer is signed in to another PerkOS account. Link it with a code.',
  'taken-out': 'That computer was taken out of your PerkOS account. Sign in on it again, or link it with a code.',
}

export class Nodes extends Service {
  static readonly inject = ['secrets']

  private readonly incomingOnline = new Set<string>()

  /** Online linked computers in either direction. Incoming links share the same log. */
  reachable(): Set<string> {
    return new Set([...this.incomingOnline, ...this.list().filter(node => node.state === 'online').map(node => node.id)])
  }

  updater?: AutoUpdate
  version: ComputerVersion = {}

  publishVersion(): void {
    this.ctx.emit('nodes/changed', this.list())
    this.ctx.emit('nodes/version', this.version)
  }

  async checkUpdateFor(folder: string): Promise<void> {
    if (!this.updater || this.ctx.get('brakes')?.stopped === true) return
    try {
      const origin = await runUpdateCommand(folder, 'git', ['remote', 'get-url', 'origin'])
      if (origin === this.updateOrigin) await this.updater.check(true, true)
    } catch { /* The project may have been removed. */ }
  }
  updateOrigin = ''

  keepLatest(enabled: boolean): void {
    if (!this.updater) throw new Error('Updates require a source checkout.')
    writeJson(join(this.config.dataDir, 'auto-update.json'), { enabled })
    this.version.keepLatest = enabled
    this.publishVersion()
  }

  private readonly file: string
  private readonly dir: string
  private readonly identity: { id: string; name: string }
  private readonly links = new Map<string, NodeLink>()
  private readonly mergedUpdates = new Set<string>()
  private readonly problems = new Map<string, string>()
  private readonly flushing = new Set<string>()
  private readonly again = new Set<string>()
  private readonly busyRetry = new Map<string, NodeJS.Timeout>()

  constructor(ctx: Context, private readonly config: NodesConfig) {
    super(ctx, 'nodes')
    ctx.on('nodes/event', (nodeId, event) => {
      if (event.type !== 'activity/link') return
      this.ctx.get('log')?.write('info', event.online ? 'node.online' : 'node.offline', { data: { peerNodeId: nodeId } })
      if (event.online) this.incomingOnline.add(nodeId)
      else this.incomingOnline.delete(nodeId)
    })
    ctx.on('work/activity', (taskId, text, ageMs) => {
      for (const link of this.links.values()) link.activity({ type: 'activity', taskId, ...(text === undefined ? {} : { text }), ageMs })
    })
    this.file = join(config.dataDir, 'nodes.json')
    this.dir = join(config.dataDir, 'nodes')
    const nodeFile = join(config.dataDir, 'node.json')
    const stored = readJson(nodeFile, {}) as Record<string, unknown>
    const id = typeof stored['id'] === 'string' ? stored['id'] : randomUUID()
    if (stored['id'] !== id) writeJson(nodeFile, { id })
    this.identity = { id, name: computerName() }
    ctx.effect(() => {
      void this.connectAll()
      return () => {
        for (const link of this.links.values()) link.stop()
        this.links.clear()
        for (const timer of this.busyRetry.values()) clearTimeout(timer)
        this.busyRetry.clear()
      }
    })
  }

  /** @returns this computer, as linked computers know it. */
  self(): { id: string; name: string } & ComputerVersion {
    return { ...this.identity, ...this.version }
  }

  private linked(): Linked[] {
    const value = readJson(this.file, [])
    return Array.isArray(value) ? value.filter((each): each is Linked => typeof each === 'object' && each !== null && typeof (each as Linked).id === 'string' && typeof (each as Linked).url === 'string') : []
  }

  private find(nodeId: string): Linked {
    const node = this.linked().find(each => each.id === nodeId)
    if (node === undefined) throw new Error('That computer is not linked to this one.')
    return node
  }

  private save(nodes: Linked[]): void {
    writeJson(this.file, nodes)
  }

  private folder(nodeId: string): string {
    if (!/^[\w-]+$/.test(nodeId)) throw new Error('Invalid computer id.')
    return join(this.dir, nodeId)
  }

  private outbox(nodeId: string): QueuedMessage[] {
    const value = readJson(join(this.folder(nodeId), 'outbox.json'), [])
    return Array.isArray(value) ? value as QueuedMessage[] : []
  }

  private writeOutbox(nodeId: string, items: QueuedMessage[]): void {
    writeJson(join(this.folder(nodeId), 'outbox.json'), items)
    this.changed()
  }

  private cache(nodeId: string): Cache {
    const value = readJson(join(this.folder(nodeId), 'cache.json'), {}) as Partial<Cache>
    return { projects: value.projects ?? [], bots: value.bots ?? [], runtimes: value.runtimes ?? [], histories: value.histories ?? {}, folders: value.folders ?? {} }
  }

  private remember(nodeId: string, change: (cache: Cache) => void): void {
    const cache = this.cache(nodeId)
    change(cache)
    writeJson(join(this.folder(nodeId), 'cache.json'), cache)
  }

  /** @returns every linked computer, with its state and its queue. */
  list(): NodeView[] {
    return this.linked().map(node => {
      const problem = this.problems.get(node.id)
      return {
        ...node.computer,
        id: node.id,
        name: node.name,
        url: node.url,
        state: this.links.get(node.id)?.open === true ? 'online' : 'offline',
        linkedAt: node.linkedAt,
        ...(node.lastSeenAt === undefined ? {} : { lastSeenAt: node.lastSeenAt }),
        ...(problem === undefined ? {} : { problem }),
        queued: this.outbox(node.id),
      }
    })
  }

  private changed(): void {
    this.ctx.emit('nodes/changed', this.list())
  }

  /**
   * Link another computer: with the one-time code it shows in Settings, under Devices, or with no code when both
   * computers are signed in to the same PerkOS account.
   * @param address - its address or name.
   * @param code - the six digits it shows. Empty to link by the account.
   * @returns the linked computer.
   */
  async link(address: string, code: string): Promise<NodeView> {
    const url = nodeAddress(address)
    if (code.trim() === '') return this.adopt(url, await this.byAccount(url))
    const response = await this.ask(url, '/pair', { code: code.trim(), name: this.identity.name, node: { id: this.identity.id } })
    const body = await response.json().catch(() => ({})) as Admitted
    if (!response.ok || typeof body.token !== 'string') throw new Error(typeof body.error === 'string' ? body.error : 'That computer did not accept the code.')
    return this.adopt(url, body)
  }

  /** Ask the other computer one thing while linking. */
  private async ask(url: string, path: string, body: unknown): Promise<Response> {
    try {
      return await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    } catch {
      throw new Error(`Could not reach ${url}. Check that PerkOS Runtime is open there with Devices turned on, and that both computers are on the same network or Tailscale.`)
    }
  }

  /**
   * Get let in by a computer of the same PerkOS account, with no code. Each computer shows the sign-in service's
   * statement that it belongs to the account and signs a number the other just made up, so each knows the other
   * holds the key its statement names (see `linkByAccount` in remote.ts for the other side).
   * @param url - the other computer.
   * @returns what a code would have brought: this computer's token there, and which node that is.
   */
  private async byAccount(url: string): Promise<Admitted> {
    const account = this.ctx.get('account')
    if (account === undefined || account.get() === undefined) throw new Error('Type the code that computer shows. To link without a code, sign in to PerkOS on both computers first.')
    const own = await account.linking()
    // Signed in, with nothing to show for it: no key of its own, or a statement that ran out and no connection to renew it.
    if (own === undefined) throw new Error('This computer could not show its PerkOS account right now. Check the connection, or type the code that computer shows.')
    const nonce = randomBytes(32).toString('base64url')
    const first = await this.ask(url, '/pair/account', { certificate: own.certificate, jwk: own.key.jwk, nonce })
    const shown = await first.json().catch(() => ({})) as { challenge?: unknown; certificate?: unknown; jwk?: unknown; nonce?: unknown; proof?: unknown; error?: unknown }
    if (!first.ok) {
      // A computer that does not know this way of linking answers as for any unknown page.
      if (first.status === 404 || first.status === 405) throw new Error('That computer runs an older PerkOS Runtime. Update it, or type the code it shows.')
      throw new Error(typeof shown.error === 'string' ? shown.error : 'That computer could not link without a code. Type the code it shows.')
    }
    const peer = await account.peer(shown.certificate, shown.jwk)
    if ('refused' in peer) throw new Error(NOT_LINKED[peer.refused])
    // Its signature over this computer's number: it holds the key its statement names, and it meant this computer.
    const said = signedBy(shown.proof, peer.jwk, 'link+jwt')
    if (typeof shown.challenge !== 'string' || typeof shown.nonce !== 'string' || said === undefined || said['use'] !== 'perkos-link' || said['nonce'] !== nonce || said['from'] !== peer.deviceId || said['to'] !== own.deviceId) {
      throw new Error('That computer could not prove it holds its key. Nothing was linked.')
    }
    const second = await this.ask(url, '/pair/account/finish', {
      challenge: shown.challenge,
      proof: own.key.sign('link+jwt', { use: 'perkos-link', nonce: shown.nonce, from: own.deviceId, to: peer.deviceId, iat: Math.floor(Date.now() / 1000) }),
    })
    const admitted = await second.json().catch(() => ({})) as Admitted
    if (!second.ok || typeof admitted.token !== 'string') throw new Error(typeof admitted.error === 'string' ? admitted.error : 'That computer did not finish the link. Try again.')
    return admitted
  }

  /** Keep the link the other computer granted: its token in the keychain, the computer in the list, and connect. */
  private async adopt(url: string, body: Admitted): Promise<NodeView> {
    if (typeof body.token !== 'string') throw new Error('That computer did not finish the link. Try again.')
    const id = body.node?.id
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new Error('That computer runs an older PerkOS Runtime. Update it, then link again.')
    if (id === this.identity.id) throw new Error('That is this computer.')
    const name = typeof body.node?.name === 'string' && body.node.name.trim() !== '' ? body.node.name.trim().slice(0, 60) : 'A computer'
    await this.ctx.secrets.set(`node/${id}`, body.token)
    const others = this.linked().filter(each => each.id !== id)
    const before = this.linked().find(each => each.id === id)
    this.save([...others, { id, name, url, linkedAt: before?.linkedAt ?? Date.now(), ...(before?.lastSeenAt === undefined ? {} : { lastSeenAt: before.lastSeenAt }) }])
    this.problems.delete(id)
    this.links.get(id)?.stop()
    this.links.delete(id)
    this.connect(id, url, body.token)
    this.changed()
    return this.list().find(each => each.id === id) as NodeView
  }

  /**
   * Unlink a computer: close the link, forget its token, its queue and what was saved from it.
   * @param nodeId - the computer.
   */
  unlink(nodeId: string): void {
    this.find(nodeId)
    this.links.get(nodeId)?.stop()
    this.links.delete(nodeId)
    this.problems.delete(nodeId)
    this.ctx.secrets.delete(`node/${nodeId}`)
    this.save(this.linked().filter(each => each.id !== nodeId))
    rmSync(this.folder(nodeId), { recursive: true, force: true })
    this.changed()
  }

  /**
   * Call a linked computer's API. While it is unreachable, reads answer from
   * what was saved: its agents, models, chats and folders.
   * @param nodeId - the computer.
   * @param method - the call, such as `chats.history`.
   * @param args - its arguments.
   * @returns what it returned.
   */
  async call(nodeId: string, method: string, args: unknown[]): Promise<unknown> {
    const node = this.find(nodeId)
    // No chains: a linked computer's own links and devices stay its own.
    if (method.startsWith('nodes.') || method.startsWith('remote.')) throw new Error('That cannot be done through another computer.')
    const link = this.links.get(nodeId)
    if (link === undefined || !link.open) return this.saved(node, method, args)
    const result = await link.call(method, args)
    if (method === 'bots.list' && Array.isArray(result)) this.remember(nodeId, cache => { cache.bots = result as Bot[] })
    if (method === 'runtimes.list' && Array.isArray(result)) this.remember(nodeId, cache => { cache.runtimes = result as RuntimeStatus[] })
    // Without what is happening now: a computer that is away has nothing running that this one can see.
    if (method === 'projects.overview' && Array.isArray(result)) this.remember(nodeId, cache => { cache.projects = (result as ProjectOverview[]).map(project => ({ ...project, working: 0, threads: project.threads.map(({ state: _state, ...thread }) => thread) })) })
    if (method === 'chats.history' && typeof args[0] === 'string' && Array.isArray(result)) {
      const chatId = args[0]
      this.remember(nodeId, cache => { cache.histories[chatId] = (result as ChatMessage[]).slice(-CACHED_MESSAGES) })
    }
    if (method === 'chats.folder' && typeof args[0] === 'string') {
      const chatId = args[0]
      this.remember(nodeId, cache => { cache.folders[chatId] = typeof result === 'string' ? result : null })
    }
    return result
  }

  private saved(node: Linked, method: string, args: unknown[]): unknown {
    const cache = this.cache(node.id)
    const chatId = typeof args[0] === 'string' ? args[0] : ''
    switch (method) {
      case 'bots.list':
        return cache.bots
      case 'runtimes.list':
        return cache.runtimes
      case 'projects.overview':
        return cache.projects
      case 'chats.history':
        return cache.histories[chatId] ?? []
      case 'chats.folder':
        return cache.folders[chatId] ?? undefined
      case 'chats.live':
        return []
      default:
        throw new Error(`${node.name} is not reachable right now. It reconnects by itself; messages you write wait here and go when it is back.`)
    }
  }

  /**
   * Write to an agent on a linked computer. The message waits here and goes once,
   * as soon as that computer is reachable and the agent is free.
   * @param nodeId - the computer.
   * @param botId - the agent there.
   * @param text - the message.
   * @returns the message as it waits.
   */
  send(nodeId: string, botId: string, text: string): QueuedMessage {
    this.find(nodeId)
    const content = text.trim()
    if (content === '') throw new Error('Write a message first.')
    const item: QueuedMessage = { id: randomUUID(), botId, text: content, at: Date.now(), state: 'waiting' }
    this.writeOutbox(nodeId, [...this.outbox(nodeId), item])
    void this.flush(nodeId)
    return item
  }

  /**
   * Drop a message that has not gone yet, or one the computer refused.
   * @param nodeId - the computer.
   * @param messageId - the message.
   */
  cancel(nodeId: string, messageId: string): void {
    this.find(nodeId)
    this.writeOutbox(nodeId, this.outbox(nodeId).filter(item => item.id !== messageId))
  }

  /** Send what waits for a computer, oldest first; one message per agent at a time, as each answer ends. */
  private async flush(nodeId: string): Promise<void> {
    if (this.flushing.has(nodeId)) {
      this.again.add(nodeId)
      return
    }
    this.flushing.add(nodeId)
    try {
      const busy = new Set<string>()
      for (const item of this.outbox(nodeId)) {
        const link = this.links.get(nodeId)
        if (link === undefined || !link.open) return
        if (item.state !== 'waiting' || busy.has(item.botId)) continue
        try {
          await link.call('chats.send', [item.botId, item.text, item.id])
          this.writeOutbox(nodeId, this.outbox(nodeId).filter(each => each.id !== item.id))
        } catch (error) {
          const reason = reasonOf(error)
          // The link dropped on the way: the message waits for it, and the other computer keeps it once.
          if (!link.open) return
          if (/still answering/i.test(reason)) {
            busy.add(item.botId)
            this.retryLater(nodeId)
          } else if (/took too long/i.test(reason)) {
            this.retryLater(nodeId)
            return
          } else {
            this.writeOutbox(nodeId, this.outbox(nodeId).map(each => (each.id === item.id ? { ...each, state: 'failed', error: reason } : each)))
          }
        }
      }
    } finally {
      this.flushing.delete(nodeId)
      if (this.again.delete(nodeId)) void this.flush(nodeId)
    }
  }

  private retryLater(nodeId: string): void {
    if (this.busyRetry.has(nodeId)) return
    const timer = setTimeout(() => {
      this.busyRetry.delete(nodeId)
      void this.flush(nodeId)
    }, BUSY_RETRY_MS)
    timer.unref()
    this.busyRetry.set(nodeId, timer)
  }

  private async connectAll(): Promise<void> {
    for (const node of this.linked()) {
      const token = await this.ctx.secrets.get(`node/${node.id}`)
      if (token === undefined) {
        this.problems.set(node.id, `The key for ${node.name} could not be read on this computer. Link it again with a new code.`)
        continue
      }
      this.connect(node.id, node.url, token)
    }
    this.changed()
  }

  private connect(nodeId: string, url: string, token: string): void {
    const link = new NodeLink(url, token, {
      state: open => {
        this.save(this.linked().map(each => (each.id === nodeId ? { ...each, lastSeenAt: Date.now() } : each)))
        this.ctx.emit('nodes/event', nodeId, { type: 'activity/link', online: open })
        if (open) {
          for (const run of this.ctx.get('work')?.states() ?? []) {
            if (run.activityAt !== undefined) link.activity({ type: 'activity', taskId: run.taskId, text: run.activity, ageMs: Date.now() - run.activityAt })
          }
          this.problems.delete(nodeId)
          void this.refresh(nodeId)
          void this.flush(nodeId)
        }
        this.changed()
      },
      event: event => this.receive(nodeId, event),
      reset: () => this.ctx.emit('nodes/reset', nodeId),
      unpaired: () => {
        this.links.delete(nodeId)
        const name = this.linked().find(each => each.id === nodeId)?.name ?? 'That computer'
        this.problems.set(nodeId, `${name} no longer knows this computer. Link it again with a new code.`)
        this.changed()
      },
    }, this.config.link)
    this.links.set(nodeId, link)
    link.start()
  }

  /** Save what a computer that just came back has now, for when it drops again. */
  private async refresh(nodeId: string): Promise<void> {
    const link = this.links.get(nodeId)
    if (link === undefined) return
    try {
      const computer = await link.call<ComputerVersion>('nodes.self')
      this.save(this.linked().map(node => node.id === nodeId ? { ...node, computer } : node))
      this.changed()
      const [bots, runtimes] = await Promise.all([link.call<Bot[]>('bots.list'), link.call<RuntimeStatus[]>('runtimes.list')])
      this.remember(nodeId, cache => {
        cache.bots = bots
        cache.runtimes = runtimes
      })
    } catch {
      // It dropped again; the next connection saves it.
    }
  }

  receiveActivity(nodeId: string, value: unknown): void {
    if (value === null || typeof value !== 'object') return
    const e = value as Record<string, unknown>
    if (e['type'] !== 'activity' || typeof e['taskId'] !== 'string' || typeof e['ageMs'] !== 'number' || !Number.isFinite(e['ageMs'])) return
    if (e['text'] !== undefined && typeof e['text'] !== 'string') return
    this.ctx.emit('nodes/event', nodeId, { type: 'activity', taskId: e['taskId'], at: Date.now() - Math.max(0, e['ageMs']), ...(typeof e['text'] === 'string' ? { text: e['text'].slice(0, 120) } : {}) })
  }

  private receive(nodeId: string, event: CoreEvent): void {
    if (event.type === 'activity') { this.receiveActivity(nodeId, event); return }
    if (NOT_FORWARDED.has(event.type)) return
    if (event.type === 'computer') {
      this.save(this.linked().map(node => node.id === nodeId ? { ...node, computer: event.computer } : node))
      this.changed()
    }
    if (event.type === 'tasks') {
      const merged = event.tasks.filter(task => task.status === 'Done' && task.proof?.some(proof => proof.label === 'Merged') && !this.mergedUpdates.has(task.id))
      for (const task of merged) this.mergedUpdates.add(task.id)
      const folder = this.ctx.get('projects')?.project(event.projectId)?.folder
      if (merged.length > 0 && folder) void this.checkUpdateFor(folder)
    }
    if (event.type === 'bots') this.remember(nodeId, cache => { cache.bots = event.bots })
    if (event.type === 'runtimes') this.remember(nodeId, cache => { cache.runtimes = event.runtimes })
    if (event.type === 'turn/done') {
      this.remember(nodeId, cache => {
        const known = cache.histories[event.chatId]
        if (known !== undefined) cache.histories[event.chatId] = [...known, event.message].slice(-CACHED_MESSAGES)
      })
    }
    this.ctx.emit('nodes/event', nodeId, event)
    // An agent there finished an answer: a message waiting for it can go now, once that turn has wound down there.
    if (event.type === 'turn/done' || event.type === 'turn/error') {
      if (this.outbox(nodeId).some(item => item.state === 'waiting')) setTimeout(() => void this.flush(nodeId), AFTER_TURN_MS).unref()
    }
  }

  /**
   * @param nodeId - a linked computer.
   * @param botId - one of its agents.
   * @returns the computer's name and the agent's, as last read, for a notice.
   */
  names(nodeId: string, botId: string): { node: string; agent: string } {
    const node = this.linked().find(each => each.id === nodeId)?.name ?? 'Another computer'
    let agent = 'An agent'
    try {
      agent = this.cache(nodeId).bots.find(bot => bot.id === botId)?.name ?? agent
    } catch {
      // An id that is not a folder name: the generic name stands.
    }
    return { node, agent }
  }

  /** Try every link again now, such as after the computer wakes from sleep. */
  wake(): void {
    for (const link of this.links.values()) link.wake()
  }
}
