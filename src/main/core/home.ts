/**
 * The `home` service: what the Home screen shows. Where to pick up, from any
 * business (the latest chats, the projects with their progress, the work
 * waiting for review), and the local system as a knowledge graph with Sparky
 * at its center: businesses, their agents and projects, the projects' tasks
 * and the work finished on them, the conversations kept, and the models each
 * agent thinks with. Built from local data on request. It also tells Sparky,
 * in its own chat, where every business stands, so Home's conversation can
 * pick up a project or start one.
 */
import { type Context, Service } from '@deepseek-ai/cordis'
import { repositoryComponent } from '../../shared/desks'
import { doneToday } from '../../shared/board-stats'
import { needsYou } from '../../shared/needs-you'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { projectChatId } from '../../shared/chats'
import { handbookFor } from '../../shared/handbook'
import { actionBrief } from '../../shared/sparky-actions'
import { personAndComputer } from '../../shared/sparky-knows'
import type { AgentLoad, Bot, GraphLink, GraphNode, HomeSummary, Project, ProjectHome, ProjectOverview, ProjectProgress, ProjectThread, RecentChat, Task, WorkState } from '../../shared/contract'
import { scopeProject } from './board'
import { git } from './git'
import { READ_CACHE_MS } from '../../shared/read-cache'
import type {} from './coordinator'
import type {} from './nodes'
import type {} from './profile'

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

function workingProjects(work: WorkState[]): string {
  return JSON.stringify(work.filter(run => run.state === 'working').map(run => run.projectId).sort())
}

function projectHome(tasks: readonly Task[], components: ProjectHome['components'], repository: boolean, development: boolean): ProjectHome {
  const flow: ProjectHome['flow'] = development && components.includes('flow')
    ? { Backlog: [], 'In progress': [], Review: [], Done: [] }
    : undefined
  if (flow !== undefined) {
    for (const { id, name, status } of tasks) flow[status].push({ id, name })
  }
  const open = tasks.filter(task => task.status !== 'Done')
  const problems = { failed: 0, sentBack: 0, mergeBlocked: 0 }
  for (const task of open) {
    const latest = task.reviews?.at(-1)
    if (repository && task.mergeRequest?.state === 'blocked') problems.mergeBlocked++
    else if (task.dispatchState === 'failed' || latest?.state === 'failed') problems.failed++
    else if (latest?.state === 'sent back') problems.sentBack++
  }
  const now = Date.now()
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const merged = tasks.filter(task => task.mergeRequest?.state === 'merged' || task.proof?.some(line => line.status === 'passed' && line.label === 'Merged'))
  return {
    components: components.filter(component => (component !== 'flow' || development) && (repository || !repositoryComponent(component))),
    ...(flow === undefined ? {} : { flow }),
    repository,
    problems,
    pullRequests: repository ? new Set(open.map(task => task.pr ?? task.mergeRequest?.pr).filter(Boolean)).size : 0,
    merges: repository ? tasks.filter(task => task.mergeRequest?.state === 'merged').length : 0,
    mergedToday: new Set(merged.flatMap(task => {
      const proof = task.proof?.find(line => line.status === 'passed' && line.label === 'Merged')
      const at = task.mergeRequest?.mergedAt ?? proof?.at ?? task.statusAt ?? task.updatedAt
      return at >= midnight && at <= now ? [task.mergeRequest?.pr || task.pr || task.id] : []
    })).size,
  }
}

export class Home extends Service {
  static readonly inject = ['orgs', 'bots', 'chats', 'projects', 'runtimes']

  private overviewCache: ProjectOverview[] | undefined
  private workingProjects = ''
  private summaryCache: { pending: Promise<HomeSummary>; checkedAt?: number; day: number } | undefined
  private summaryDirty = true

  constructor(ctx: Context) {
    super(ctx, 'home')
    const invalidateBoards = (): void => {
      this.overviewCache = undefined
      this.summaryDirty = true
    }
    ctx.on('oplog/changed', scope => { if (scopeProject(scope) !== undefined) invalidateBoards() })
    ctx.on('projects/changed', invalidateBoards)
    ctx.on('bots/changed', invalidateBoards)
    ctx.on('chats/changed', invalidateBoards)
    ctx.on('work/changed', work => {
      this.summaryDirty = true
      if (this.workingProjects !== workingProjects(work)) this.overviewCache = undefined
    })
    ctx.on('orgs/changed', () => { this.summaryDirty = true })
    ctx.on('runtimes/changed', () => { this.summaryDirty = true })
    ctx.on('turn/event', event => {
      this.summaryDirty = true
      if (event.type === 'turn/start' || event.type === 'turn/done' || event.type === 'turn/error' || event.type === 'turn/approval') {
        this.overviewCache = undefined
      }
    })
    // What Sparky knows about the app itself, so that he answers questions about it from what this version does.
    // It goes first: where it is the whole handbook it never changes, and a model server keeps what it already read.
    ctx.effect(() => ctx.chats.brief((bot, asked, runs) => (bot.avatar === SPARKY_AVATAR ? this.aboutTheApp(bot, asked, runs) : '')))
    ctx.effect(() => ctx.chats.brief((bot, _asked, runs) => (bot.avatar === SPARKY_AVATAR ? this.sparkyBrief(runs) : '')))
  }

  /**
   * What Sparky is given about the app for one question: the whole handbook where what answers has room for it,
   * else its first block and the sections the question touches. A question that only makes sense after an
   * earlier one brings that one's sections.
   * @param sparky - Sparky, whose own chat it is.
   * @param asked - what the person just wrote.
   * @param runs - the runtime that answers this turn: the built-in model gives way to Ollama when it is not ready.
   */
  aboutTheApp(sparky: Bot, asked: string, runs: string = sparky.runtime): string {
    const said = this.ctx.chats.history(sparky.id).filter(message => message.role === 'user').map(message => message.content.trim())
    // The chat already holds the message being answered: what came before it is what the talk was about.
    if (said.at(-1) === asked.trim()) said.pop()
    return handbookFor(runs, asked, said.reverse().slice(0, 3), { platform: process.platform, arch: process.arch })
  }

  /**
   * What Sparky knows in its own chat: who he talks to and what this computer has,
   * every business, its agents and projects with their progress, and the work
   * waiting for the person.
   * @param runs - the runtime that answers this turn.
   * @returns instructions added to Sparky's own.
   */
  sparkyBrief(runs?: string): string {
    const bots = this.ctx.bots.list()
    const active = this.ctx.orgs.active()
    const team = (orgId: string): Bot[] => bots.filter(bot => bot.orgId === orgId)
    const review: string[] = []
    const businesses = this.ctx.orgs.list().map(org => {
      const projects = this.ctx.projects.list().filter(project => project.orgId === org.id)
      const lines = projects.map(project => {
        const tasks = this.ctx.projects.board(project.id)
        const done = tasks.filter(task => task.status === 'Done').length
        const working = tasks.filter(task => task.status === 'In progress').length
        for (const task of tasks.filter(item => item.status === 'Review')) review.push(`- ${task.name} (${project.name}, ${bots.find(bot => bot.id === task.agentId)?.name ?? 'nobody'})`)
        return `  - ${project.name}: ${tasks.length === 0 ? 'no tasks yet' : `${done} of ${tasks.length} done${working > 0 ? `, ${working} in progress` : ''}`}${project.goal === '' ? '' : `. Goal: ${shorten(project.goal, 160)}`}`
      })
      const agents = team(org.id).map(bot => `${bot.name} (${bot.role || 'generalist'})`)
      return [
        `- ${org.name}${org.id === active ? ' (open now)' : ''}. Agents: ${agents.length === 0 ? 'none yet' : agents.join(', ')}.`,
        projects.length === 0 ? '  No projects yet.' : `  Projects:\n${lines.join('\n')}`,
      ].join('\n')
    })
    // Who he talks to and where: it changes rarely, so it goes before what changes with every task.
    const about = personAndComputer(this.ctx.get('profile')?.get().name ?? '', this.ctx.runtimes.known(), runs)
    return [
      ...(about === '' ? [] : [about]),
      'You are on Home, where the person starts the day. You coordinate every business they run on this computer:',
      businesses.join('\n'),
      // Home counts the projects of linked computers when it picks its buttons, and he does not see them here.
      ...((this.ctx.get('nodes')?.list().length ?? 0) === 0 ? [] : ['Other computers are linked to this one. Their projects are not in the list above, and Home counts them: when one of them has a project, Home shows its usual buttons.']),
      review.length === 0 ? 'Nothing is waiting for the person\'s review.' : `Waiting for the person's review:\n${review.join('\n')}`,
      'Help them pick up a project (where it stands and what is next), start a new one (help them name it and set a goal), or just answer their questions. Answer briefly in plain text, without Markdown. When several Desks fit, explain briefly what each one would do and ask which outcome should come first. For other topics, end with a relevant question they can answer with yes or no. Ask in their language, and put any ACTION line after the question.',
      // What Sparky may propose: the person presses the button, and a new project still goes through its desk's questions.
      actionBrief(this.ctx.get('desks')?.list() ?? []),
    ].join('\n\n')
  }

  /**
   * Every project at a glance, for a list of projects across computers: its
   * conversations with what happens in each now, how many agents work on it,
   * and how much waits for the person (approvals asked, work in Review).
   * @returns the projects, the ones with something happening first.
   */
  projects(): ProjectOverview[] {
    if (this.overviewCache !== undefined) return this.overviewCache
    const bots = this.ctx.bots.list()
    const live = this.ctx.get('live')?.list() ?? []
    const work = this.ctx.get('work')?.states() ?? []
    this.workingProjects = workingProjects(work)
    const overviews = this.ctx.projects.list().map(project => {
      const prefix = projectChatId(project.id)
      const threads: ProjectThread[] = []
      for (const chatId of this.ctx.chats.ids(prefix)) {
        if (chatId !== prefix && !chatId.startsWith(`${prefix}-`)) continue
        const member = chatId === prefix ? undefined : bots.find(bot => projectChatId(project.id, bot.id) === chatId)
        if (chatId !== prefix && member === undefined) continue
        const turn = live.find(item => item.chatId === chatId)
        const last = this.ctx.chats.history(chatId).at(-1)?.at
        if (last === undefined && turn === undefined) continue
        const state = turn === undefined ? undefined : turn.approvals.some(approval => approval.state === 'asking') ? 'waiting' as const : 'working' as const
        threads.push({ chatId, ...(member === undefined ? {} : { botId: member.id }), title: member?.name ?? 'Project chat', at: last ?? Date.now(), ...(state === undefined ? {} : { state }) })
      }
      const rank = (thread: ProjectThread): number => (thread.state === 'waiting' ? 2 : thread.state === 'working' ? 1 : 0)
      threads.sort((a, b) => rank(b) - rank(a) || b.at - a.at)
      const tasks = this.ctx.projects.board(project.id)
      const working = threads.filter(thread => thread.state === 'working').length + work.filter(run => run.projectId === project.id && run.state === 'working').length
      const items = this.waiting(project, tasks)
      const waitingThreads = threads.filter(thread => thread.state === 'waiting')
      const waiting = items.length + waitingThreads.length
      const waitingSince = waiting === 0 ? undefined : Math.min(items[0]?.since ?? Infinity, ...waitingThreads.map(thread => thread.at))
      const updatedAt = Math.max(project.updatedAt, ...threads.map(thread => thread.at), ...tasks.map(task => task.updatedAt))
      return { projectId: project.id, orgId: project.orgId, name: project.name, ...(project.repository === undefined ? {} : { folderProvisioning: true as const }), ...(project.folder === undefined ? {} : { folder: project.folder }), working, waiting, ...(waitingSince === undefined ? {} : { waitingSince }), threads, updatedAt }
    })
    return this.overviewCache = overviews.sort((a, b) => Number(b.waiting > 0) - Number(a.waiting > 0) || Number(b.working > 0) - Number(a.working > 0) || b.updatedAt - a.updatedAt)
  }

  private waiting(project: Project, tasks: readonly Task[]) {
    return needsYou(project, tasks, this.ctx.get('coordinator')?.messages(project.id), { owner: this.ctx.get('nodes')?.self().id, includeLargeBlockers: true })
  }

  /** @returns where to pick up, and the system graph. */
  summary(): Promise<HomeSummary> {
    const cached = this.summaryCache
    const now = Date.now()
    const day = new Date(now).setHours(0, 0, 0, 0)
    if (cached !== undefined) {
      if (cached.checkedAt === undefined || now - cached.checkedAt < READ_CACHE_MS) return cached.pending
      if (!this.summaryDirty && cached.day === day) return cached.pending
    }
    this.summaryDirty = false
    const pending = Promise.resolve().then(() => this.readSummary())
    const entry: NonNullable<typeof this.summaryCache> = { pending, day }
    this.summaryCache = entry
    void pending.then(() => { entry.checkedAt = Date.now() }, () => { this.summaryCache = undefined })
    return entry.pending
  }

  private async readSummary(): Promise<HomeSummary> {
    const bots = this.ctx.bots.list()
    const projects = this.ctx.projects.list()
    const statuses = this.ctx.runtimes.known()

    const chats: RecentChat[] = bots.flatMap(bot => {
      const last = this.ctx.chats.history(bot.id).at(-1)
      return last === undefined ? [] : [{ botId: bot.id, ...(bot.orgId === undefined ? {} : { orgId: bot.orgId }), at: last.at, snippet: shorten(last.content), fromAgent: last.role === 'assistant' }]
    }).sort((a, b) => b.at - a.at).slice(0, RECENT)

    const agentsById = new Map(bots.map(bot => [bot.id, bot.name]))
    const localNode = this.ctx.get('nodes')?.self().id
    const boards = new Map(projects.map(project => [project.id, this.ctx.projects.board(project.id)]))
    const folders = [...new Set(projects.flatMap(project => project.folder === undefined ? [] : [project.folder]))]
    const repositories = new Set((await Promise.all(folders.map(async folder => {
      // Silent: a folder that Git cannot inspect provides no repository data for Home's cards.
      const inside = await git(folder, ['rev-parse', '--is-inside-work-tree']).catch(() => undefined)
      return inside?.code === 0 && inside.stdout.trim() === 'true' ? folder : undefined
    }))).filter(folder => folder !== undefined))
    const desks = this.ctx.get('desks')
    const runningTasks = new Set(this.ctx.get('work')?.states().map(run => run.taskId))
    const progress: ProjectProgress[] = projects.map(project => {
      const tasks = boards.get(project.id) ?? []
      const building = tasks.filter(task => runningTasks.has(task.id) || task.dispatchState === 'working' || task.dispatchState === 'queued').map(task => {
        const ownerNode = task.ownerNode ?? task.createdOn ?? localNode
        const agentName = task.agentName ?? agentsById.get(task.agentId ?? '')
        return {
          id: task.id, name: task.name,
          ...(task.code === undefined ? {} : { code: task.code }),
          ...(ownerNode === undefined ? {} : { ownerNode }),
          ...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
          ...(agentName === undefined ? {} : { agentName }),
        }
      })
      const repository = project.folder !== undefined && repositories.has(project.folder)
      const components = (project.desk?.descriptor ?? desks?.forProject(project.desk))?.home ?? []
      return {
        projectId: project.id,
        orgId: project.orgId,
        name: project.name,
        total: tasks.length,
        done: tasks.filter(task => task.status === 'Done').length,
        doneToday: doneToday(tasks),
        review: tasks.filter(task => task.status === 'Review').length,
        working: building.length,
        building,
        home: projectHome(tasks, components, repository, project.desk?.id === 'development'),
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

    const review = projects.flatMap(project => {
      const tasks = boards.get(project.id) ?? []
      const byId = new Map(tasks.map(task => [task.id, task]))
      const repository = project.folder !== undefined && repositories.has(project.folder)
      return needsYou(project, tasks, this.ctx.get('coordinator')?.messages(project.id), { publicReasons: true, includePullRequests: repository, includeLargeBlockers: true }).map(item => {
        const agentId = item.taskId === undefined ? undefined : byId.get(item.taskId)?.agentId
        const safeItem = repository ? item : {
          ...item,
          action: 'open' as const,
          reason: item.action === 'open-pull-request' || /merge|pull request/i.test(item.reason) ? 'Needs a decision' : item.reason,
        }
        return { ...safeItem, orgId: project.orgId, ...(agentId === undefined ? {} : { agentId }) }
      })
    }).sort((a, b) => a.since - b.since)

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
        // Work the team finished and the system keeps: in Review or Done, with a result.
        const learned = task.result !== undefined && (task.status === 'Review' || task.status === 'Done')
        nodes.push({ id: `task:${task.id}`, type: 'task', label: task.name, orgId: project.orgId, state: task.status, ...(learned ? { learned, detail: shorten(task.result ?? '', 140) } : {}) })
        links.push({ source: `task:${task.id}`, target: `project:${project.id}`, kind: 'on' })
        if (task.agentId !== undefined) {
          const agent = task.agentId === sparky?.id ? 'sparky' : `agent:${task.agentId}`
          if (nodes.some(node => node.id === agent)) links.push({ source: `task:${task.id}`, target: agent, kind: 'assigned to' })
        }
      }
    }

    // The conversations the system keeps: each agent's own chat, each project's chat, and each agent's chat inside a project.
    const agentNode = (botId: string): string | undefined => (botId === sparky?.id ? 'sparky' : nodes.some(node => node.id === `agent:${botId}`) ? `agent:${botId}` : undefined)
    for (const chatId of this.ctx.chats.ids('')) {
      const messages = this.ctx.chats.history(chatId)
      if (messages.length === 0) continue
      const detail = `${messages.length} ${messages.length === 1 ? 'message' : 'messages'} · ${shorten(messages.at(-1)?.content ?? '', 90)}`
      const bot = bots.find(item => item.id === chatId)
      if (bot !== undefined) {
        const target = agentNode(bot.id)
        if (target === undefined) continue
        nodes.push({ id: `chat:${chatId}`, type: 'chat', label: `Chat with ${bot.name}`, ...(bot.orgId === undefined ? {} : { orgId: bot.orgId }), detail })
        links.push({ source: `chat:${chatId}`, target, kind: 'talked with' })
        continue
      }
      const project = projects.find(item => chatId === projectChatId(item.id) || chatId.startsWith(`${projectChatId(item.id)}-`))
      if (project === undefined) continue
      const member = chatId === projectChatId(project.id) ? undefined : bots.find(item => projectChatId(project.id, item.id) === chatId)
      nodes.push({ id: `chat:${chatId}`, type: 'chat', label: member === undefined ? `${project.name} chat` : `${member.name} on ${project.name}`, orgId: project.orgId, detail })
      links.push({ source: `chat:${chatId}`, target: `project:${project.id}`, kind: 'about' })
      const target = member === undefined ? undefined : agentNode(member.id)
      if (target !== undefined) links.push({ source: `chat:${chatId}`, target, kind: 'talked with' })
    }
    const coordinator = this.ctx.get('coordinator')
    const rulesToReview = projects.flatMap(project =>
      (coordinator?.rulesToReview(project.id) ?? []).map(rule => ({ ...rule, projectId: project.id })))
    return { chats, projects: progress, agents, review, rulesToReview, pausedReviewers: this.ctx.projects.pausedReviewers(), graph: { nodes, links } }
  }
}
