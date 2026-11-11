/**
 * The `coordinator` service: who leads a project, and what happens to a task
 * that keeps failing.
 *
 * The lead is the computer whose Sparky plans the project; it holds the turn
 * for a day and renews it each time it plans or decides. Planning asked on
 * another computer goes to the lead when that computer can reach it; when it
 * cannot (the lead is offline, or not linked to it), it takes the turn.
 *
 * A computer whose task failed twice in a row escalates it to the lead, or to
 * the person when nobody leads. The lead's Sparky either gives the task to
 * another agent, on any computer, or asks the person one question. Each
 * message is an entity `coordination` in the project's scope, so every
 * computer on the project and the person see the same ones.
 */
import { randomUUID } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { CoordinationAction, CoordinationMessage, Project, ProjectLead, RosterNode, Task } from '../../shared/contract'
import { projectScope, scopeProject } from './board'
import { field } from './json'
import { describeComputers, type TeamComputer } from './plan'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './orgs'
import type {} from './projects'
import type {} from './roster'
import type {} from './work'
import type {} from './repair'

declare module '@deepseek-ai/cordis' {
  interface Context {
    coordinator: Coordinator
  }
  interface Events {
    /** Who leads a project, or its messages, changed. */
    'coordination/changed'(projectId: string, lead: ProjectLead | undefined, messages: CoordinationMessage[]): void
  }
}

const LEAD = 'lead'
const MESSAGE = 'coordination'
/** How long the lead holds the turn after it last planned or decided. */
export const LEAD_MS = 24 * 60 * 60_000
/** The most messages a project keeps showing; older settled ones are left in the log. */
const SHOWN = 50

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
const short = (name: string): string => (/[’']s\s+(.+)$/.exec(name)?.[1] ?? name).trim()

function readMessage(id: string, fields: Record<string, unknown>): CoordinationMessage | undefined {
  const kind = fields['kind']
  const to = fields['to']
  if ((kind !== 'escalation' && kind !== 'question') || (to !== 'lead' && to !== 'person') || typeof fields['text'] !== 'string') return undefined
  return {
    id,
    kind,
    from: typeof fields['from'] === 'string' ? fields['from'] : '',
    fromName: typeof fields['fromName'] === 'string' ? fields['fromName'] : 'A computer',
    to,
    ...(typeof fields['taskId'] === 'string' ? { taskId: fields['taskId'] } : {}),
    text: fields['text'],
    ...(fields['ok'] === true ? { ok: true } : {}),
    ...(typeof fields['answer'] === 'string' ? { answer: fields['answer'] } : {}),
    ...(readAction(fields['action']) === undefined ? {} : { action: readAction(fields['action']) }),
    ts: typeof fields['ts'] === 'number' ? fields['ts'] : 0,
  }
}

function readAction(value: unknown): CoordinationAction | undefined {
  const kind = field(value, 'kind')
  const label = field(value, 'label')
  if (typeof label !== 'string') return undefined
  if (kind === 'review-again') return { kind, label }
  const parentId = field(value, 'parentId')
  if (kind === 'drop-wait' && typeof parentId === 'string') return { kind, label, parentId }
  return undefined
}

/** What the lead's Sparky decided about a failing task. */
export type Decision = { action: 'reassign'; agent: string; computer: string; note: string } | { action: 'ask'; question: string }

/**
 * Read Sparky's decision: the first JSON object in the reply.
 * @param reply - what Sparky answered.
 * @returns the decision, or undefined when it cannot be read.
 */
export function readDecision(reply: string): Decision | undefined {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  let parsed: unknown
  try {
    parsed = start < 0 || end <= start ? undefined : JSON.parse(reply.slice(start, end + 1))
  } catch {
    return undefined
  }
  const text = (key: string): string => (typeof field(parsed, key) === 'string' ? (field(parsed, key) as string).trim() : '')
  if (field(parsed, 'action') === 'reassign' && text('agent') !== '') return { action: 'reassign', agent: text('agent').slice(0, 120), computer: text('computer').slice(0, 200), note: text('note').slice(0, 400) }
  if (field(parsed, 'action') === 'ask' && text('question') !== '') return { action: 'ask', question: text('question').slice(0, 1000) }
  return undefined
}

export class Coordinator extends Service {
  static readonly inject = ['projects', 'oplog', 'nodes', 'work', 'roster', 'orgs']

  private deciding: Promise<void> | undefined
  private again = false

  constructor(ctx: Context) {
    super(ctx, 'coordinator')
    ctx.on('oplog/changed', scope => {
      const projectId = scopeProject(scope)
      if (projectId === undefined || this.ctx.projects.project(projectId) === undefined) return
      ctx.emit('coordination/changed', projectId, this.lead(projectId), this.messages(projectId))
      void this.decide().catch(() => undefined)
    })
    ctx.on('tasks/changed', (projectId, tasks) => this.escalate(projectId, tasks))
  }

  /** @returns who leads the project now, or undefined when nobody does. */
  lead(projectId: string): ProjectLead | undefined {
    const fields = this.ctx.oplog.get(projectScope(projectId), LEAD, projectId)
    const holder = fields?.['holder']
    const until = fields?.['until']
    if (typeof holder !== 'string' || typeof until !== 'number' || until <= Date.now()) return undefined
    return { holder, holderName: typeof fields?.['holderName'] === 'string' ? fields['holderName'] : 'A computer', until }
  }

  /** Lead the project from here, for a day from now. */
  take(projectId: string): ProjectLead {
    const self = this.ctx.nodes.self()
    this.ctx.oplog.write(projectScope(projectId), LEAD, projectId, { holder: self.id, holderName: self.name, until: Date.now() + LEAD_MS })
    return this.lead(projectId) as ProjectLead
  }

  /**
   * Where planning the project happens: here, or on the lead when this
   * computer can reach it. A request that came from another computer is
   * planned here, so it never goes around.
   * @returns the lead's computer to ask, or undefined to plan here.
   */
  route(projectId: string, forwarded = false): string | undefined {
    const lead = this.lead(projectId)
    const self = this.ctx.nodes.self().id
    if (forwarded || lead === undefined || lead.holder === self) return undefined
    return this.ctx.nodes.list().some(node => node.id === lead.holder && node.state === 'online') ? lead.holder : undefined
  }

  /**
   * The computers and their agents that may take the project's tasks: the
   * project's business and those who work for every business, without the
   * coordinators.
   */
  team(project: Project): { roster: RosterNode[]; computers: TeamComputer[] } {
    const business = this.ctx.orgs.list().find(org => org.id === project.orgId)?.name ?? 'the business'
    const self = this.ctx.nodes.self().id
    const online = new Set([self, ...this.ctx.nodes.list().filter(node => node.state === 'online').map(node => node.id)])
    const roster = this.ctx.roster.list().map(node => ({ ...node, agents: node.agents.filter(agent => agent.sparky !== true && (agent.business === undefined || same(agent.business, business))) }))
    return { roster, computers: roster.map(node => ({ name: node.name, online: online.has(node.nodeId), busy: node.busy, agents: node.agents })) }
  }

  /** @returns the project's messages, the newest first. */
  messages(projectId: string): CoordinationMessage[] {
    return this.ctx.oplog.list(projectScope(projectId), MESSAGE)
      .flatMap(each => {
        const message = readMessage(each.id, each.fields)
        return message === undefined ? [] : [message]
      })
      .sort((a, b) => b.ts - a.ts)
      .slice(0, SHOWN)
  }

  private send(projectId: string, message: Omit<CoordinationMessage, 'id' | 'from' | 'fromName' | 'ts'> & { attempts?: number }): string {
    const self = this.ctx.nodes.self()
    const id = randomUUID()
    this.ctx.oplog.write(projectScope(projectId), MESSAGE, id, { ...message, from: self.id, fromName: self.name, ts: Date.now() })
    return id
  }

  /**
   * Ask the person one question about a task, with an optional button that
   * Sparky carries out when they press it.
   * @returns the message id.
   */
  ask(task: Task, text: string, action?: CoordinationAction): string {
    return this.send(task.projectId, { kind: 'question', to: 'person', taskId: task.id, text, ...(action === undefined ? {} : { action }) })
  }

  /**
   * The person pressed a message's button: do what it says, then settle it.
   * @param projectId - the project.
   * @param messageId - the message.
   */
  act(projectId: string, messageId: string): void {
    const message = this.messages(projectId).find(each => each.id === messageId)
    if (message === undefined) throw new Error('That message is gone.')
    if (message.ok === true) return
    const task = message.taskId === undefined ? undefined : this.ctx.projects.task(message.taskId)
    if (message.action === undefined || task === undefined) throw new Error('There is nothing for Sparky to do here.')
    const scope = projectScope(projectId)
    if (message.action.kind === 'drop-wait') {
      const parentId = message.action.parentId
      this.ctx.projects.updateTask(task.id, { parents: (task.parents ?? []).filter(each => each !== parentId) })
      const parent = this.ctx.projects.task(parentId)
      this.ctx.oplog.write(scope, MESSAGE, messageId, { ok: true, answer: `${task.name} no longer waits for ${parent?.name ?? 'the stuck task'}.` })
      return
    }
    // Only the owner computer reviews its task; another one carries the request to it.
    const started = this.ctx.get('repair')?.reviewAgain(task) === true
    this.ctx.oplog.write(scope, MESSAGE, messageId, { ok: true, answer: `Sparky is reviewing ${task.name} again.`, ...(started ? {} : { carry: true }) })
  }

  reviewEscalation(task: Task, note: string): void {
    this.send(task.projectId, { kind: 'question', to: 'person', taskId: task.id, text: `${task.name} stopped after 3 reviewer rounds: ${note}` })
  }

  /**
   * The person dealt with a message for them.
   * @param projectId - the project.
   * @param messageId - the message.
   */
  done(projectId: string, messageId: string): void {
    if (this.ctx.oplog.get(projectScope(projectId), MESSAGE, messageId) === undefined) throw new Error('That message is gone.')
    this.ctx.oplog.write(projectScope(projectId), MESSAGE, messageId, { ok: true })
  }

  /** A task this computer does that failed twice, and was not escalated for those failures yet, goes to the lead. */
  private escalate(projectId: string, tasks: readonly Task[]): void {
    const self = this.ctx.nodes.self().id
    const failed = tasks.filter(task => task.ownerNode === self && task.dispatchState === 'failed')
    if (failed.length === 0) return
    const scope = projectScope(projectId)
    const sent = this.ctx.oplog.list(scope, MESSAGE).filter(each => each.fields['kind'] === 'escalation')
    for (const task of failed) {
      if (sent.some(each => each.fields['taskId'] === task.id && each.fields['attempts'] === (task.failures ?? 0))) continue
      const lead = this.lead(projectId)
      this.send(projectId, {
        kind: 'escalation',
        to: lead === undefined ? 'person' : 'lead',
        taskId: task.id,
        attempts: task.failures ?? 0,
        text: `${task.name} stopped after failing${task.agentName === undefined ? '' : ` with ${task.agentName}`}: ${task.error ?? 'no reason given'}`,
      })
    }
  }

  /** On the lead: decide every open escalation, one at a time. */
  async decide(): Promise<void> {
    if (this.deciding !== undefined) {
      this.again = true
      return this.deciding
    }
    this.deciding = this.decideAll().finally(() => {
      this.deciding = undefined
      if (this.again) {
        this.again = false
        void this.decide().catch(() => undefined)
      }
    })
    return this.deciding
  }

  private async decideAll(): Promise<void> {
    const self = this.ctx.nodes.self().id
    for (const project of this.ctx.projects.list()) {
      if (this.lead(project.id)?.holder !== self) continue
      for (const message of this.messages(project.id)) {
        if (message.kind !== 'escalation' || message.to !== 'lead' || message.ok === true || message.taskId === undefined) continue
        const task = this.ctx.projects.task(message.taskId)
        if (task === undefined) {
          this.ctx.oplog.write(projectScope(project.id), MESSAGE, message.id, { ok: true, answer: 'The task was deleted.' })
          continue
        }
        await this.handle(project, task, message)
      }
    }
  }

  /** Ask the lead's Sparky about one failing task, and do what it decided. */
  private async handle(project: Project, task: Task, message: CoordinationMessage): Promise<void> {
    const { roster, computers } = this.team(project)
    const prompt = [
      `You are Sparky, the coordinator of the project "${project.name}". A task stopped after failing twice.`,
      `Task: ${task.name}`,
      task.prompt === '' ? '' : `What to do: ${task.prompt}`,
      task.acceptance === undefined ? '' : `Done when: ${task.acceptance}`,
      `It ran on ${short(task.ownerName ?? 'a computer')}${task.agentName === undefined ? '' : ` with ${task.agentName}`}. Last error: ${task.error ?? 'none given'}`,
      describeComputers(computers),
      'Decide one thing. Give the task to another agent who can do it, on an online computer that is not too busy; or, when only the person can unblock it (a key, an account, a decision), ask them one short question.',
      'Reply with JSON only, in one of these forms:',
      '{"action":"reassign","agent":"agent name","computer":"computer name","note":"one sentence for the person"}',
      '{"action":"ask","question":"one short question for the person"}',
    ].filter(line => line !== '').join('\n\n')
    const reply = await this.ctx.work.consult(prompt, AbortSignal.timeout(120_000)).catch(() => '')
    const decision = readDecision(reply)
    const scope = projectScope(project.id)
    this.take(project.id)
    if (decision?.action === 'reassign') {
      const computer = roster.find(node => decision.computer !== '' && (same(node.name, decision.computer) || same(short(node.name), decision.computer)))
      const found = (computer === undefined ? roster : [computer]).flatMap(node => node.agents.filter(agent => same(agent.name, decision.agent)).map(agent => ({ node, agent })))
        .find(each => !(each.node.nodeId === task.ownerNode && each.agent.id === task.agentId))
      if (found !== undefined) {
        this.ctx.projects.reassign(task.id, { ownerNode: found.node.nodeId, ownerName: found.node.name, agentId: found.agent.id, agentName: found.agent.name })
        const answer = `Sparky gave ${task.name} to ${found.agent.name} on ${short(found.node.name)}${decision.note === '' ? '.' : `: ${decision.note}`}`
        this.ctx.oplog.write(scope, MESSAGE, message.id, { ok: true, answer })
        return
      }
    }
    const question = decision?.action === 'ask' ? decision.question : `${task.name} keeps failing (${task.error ?? 'no reason given'}). What should change?`
    this.send(project.id, { kind: 'question', to: 'person', taskId: task.id, text: question })
    this.ctx.oplog.write(scope, MESSAGE, message.id, { ok: true, answer: 'Sparky asked you about it.' })
  }

  /**
   * Tell the person about something that is not one task's, such as the
   * health of a computer, as one question in the project.
   * @returns the message id.
   */
  notify(projectId: string, text: string): string {
    return this.send(projectId, { kind: 'question', to: 'person', text })
  }
}
