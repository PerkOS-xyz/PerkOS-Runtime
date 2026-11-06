/**
 * The `home` service: what the Home screen shows. Where to pick up, from any
 * business (the latest chats, the projects with their progress, the work
 * waiting for review), and the local system as a knowledge graph with Sparky
 * at its center: businesses, their agents and projects, the projects' tasks,
 * and the models each agent thinks with. Built from local data on request.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import { SPARKY_AVATAR } from '../../shared/avatars'
import type { AgentLoad, GraphLink, GraphNode, HomeSummary, ProjectProgress, RecentChat } from '../../shared/contract'

declare module '@deepseek-ai/cordis' {
  interface Context {
    home: Home
  }
}

/** How many items each "pick up" list shows. */
const RECENT = 6
/** The most tasks the graph draws per project, so a big board does not drown the picture. */
const TASKS_PER_PROJECT = 8

const shorten = (text: string, length = 120): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`
}

export class Home extends Service {
  static readonly inject = ['orgs', 'bots', 'chats', 'projects', 'runtimes']

  constructor(ctx: Context) {
    super(ctx, 'home')
  }

  /** @returns where to pick up, and the system graph. */
  async summary(): Promise<HomeSummary> {
    const bots = this.ctx.bots.list()
    const projects = this.ctx.projects.list()
    const statuses = await this.ctx.runtimes.statuses()

    const chats: RecentChat[] = bots.flatMap(bot => {
      const last = this.ctx.chats.history(bot.id).at(-1)
      return last === undefined ? [] : [{ botId: bot.id, ...(bot.orgId === undefined ? {} : { orgId: bot.orgId }), at: last.at, snippet: shorten(last.content), fromAgent: last.role === 'assistant' }]
    }).sort((a, b) => b.at - a.at).slice(0, RECENT)

    const boards = new Map(projects.map(project => [project.id, this.ctx.projects.board(project.id)]))
    const progress: ProjectProgress[] = projects.map(project => {
      const tasks = boards.get(project.id) ?? []
      return {
        projectId: project.id,
        orgId: project.orgId,
        name: project.name,
        total: tasks.length,
        done: tasks.filter(task => task.status === 'Done').length,
        review: tasks.filter(task => task.status === 'Review').length,
        working: tasks.filter(task => task.status === 'In progress').length,
        agentIds: [...new Set(tasks.flatMap(task => (task.agentId === undefined ? [] : [task.agentId])))],
        at: Math.max(project.updatedAt, ...tasks.map(task => task.updatedAt)),
      }
    }).sort((a, b) => b.at - a.at)

    const everyTask = [...boards.values()].flat()
    const agents: AgentLoad[] = bots.map(bot => {
      const own = everyTask.filter(task => task.agentId === bot.id)
      const current = own.filter(task => task.status === 'In progress').sort((a, b) => b.updatedAt - a.updatedAt)[0]
      return {
        botId: bot.id,
        backlog: own.filter(task => task.status === 'Backlog').length,
        working: own.filter(task => task.status === 'In progress').length,
        review: own.filter(task => task.status === 'Review').length,
        done: own.filter(task => task.status === 'Done').length,
        ...(current === undefined ? {} : { current: current.name }),
      }
    })

    const review = projects.flatMap(project => (boards.get(project.id) ?? [])
      .filter(task => task.status === 'Review' && task.result !== undefined)
      .map(task => ({ taskId: task.id, projectId: project.id, orgId: project.orgId, name: task.name, ...(task.agentId === undefined ? {} : { agentId: task.agentId }), at: task.updatedAt })))
      .sort((a, b) => b.at - a.at).slice(0, RECENT)

    // The graph: Sparky in the middle coordinating every business; each business with its agents and projects.
    const nodes: GraphNode[] = []
    const links: GraphLink[] = []
    const sparky = bots.find(bot => bot.avatar === SPARKY_AVATAR)
    nodes.push({ id: 'sparky', type: 'sparky', label: sparky?.name ?? 'Sparky' })
    for (const org of this.ctx.orgs.list()) {
      nodes.push({ id: `org:${org.id}`, type: 'business', label: org.name, orgId: org.id })
      links.push({ source: 'sparky', target: `org:${org.id}`, kind: 'coordinates' })
    }
    const usedModels = new Set<string>()
    for (const bot of bots) {
      const runtime = statuses.find(status => status.id === bot.runtime)
      if (bot !== sparky) {
        nodes.push({ id: `agent:${bot.id}`, type: 'agent', label: bot.name, ...(bot.orgId === undefined ? {} : { orgId: bot.orgId }), ...(runtime === undefined ? {} : { state: runtime.state }) })
        if (bot.orgId !== undefined) links.push({ source: `agent:${bot.id}`, target: `org:${bot.orgId}`, kind: 'works for' })
      }
      usedModels.add(bot.runtime)
      links.push({ source: bot === sparky ? 'sparky' : `agent:${bot.id}`, target: `model:${bot.runtime}`, kind: 'thinks with' })
    }
    for (const id of usedModels) {
      const runtime = statuses.find(status => status.id === id)
      nodes.push({ id: `model:${id}`, type: 'model', label: runtime?.label ?? id, state: runtime?.state ?? 'unavailable' })
    }
    for (const project of projects) {
      nodes.push({ id: `project:${project.id}`, type: 'project', label: project.name, orgId: project.orgId })
      links.push({ source: `project:${project.id}`, target: `org:${project.orgId}`, kind: 'belongs to' })
      for (const task of (boards.get(project.id) ?? []).slice(-TASKS_PER_PROJECT)) {
        nodes.push({ id: `task:${task.id}`, type: 'task', label: task.name, orgId: project.orgId, state: task.status })
        links.push({ source: `task:${task.id}`, target: `project:${project.id}`, kind: 'on' })
        if (task.agentId !== undefined) {
          const agent = task.agentId === sparky?.id ? 'sparky' : `agent:${task.agentId}`
          if (nodes.some(node => node.id === agent)) links.push({ source: `task:${task.id}`, target: agent, kind: 'assigned to' })
        }
      }
    }
    return { chats, projects: progress, agents, review, graph: { nodes, links } }
  }
}
