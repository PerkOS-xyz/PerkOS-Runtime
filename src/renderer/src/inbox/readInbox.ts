import { projectChatId, sparkyChatProject } from '../../../shared/chats'
import type { CoordinationMessage, HomeSummary, InboxProposal, PerkosApi, Project, ProjectPlan, Task } from '../../../shared/contract'
import { compareInboxRows, projectConversationInbox, projectInbox, projectInboxProposal, type InboxRow } from '../../../shared/inbox'
import { needsYou } from '../../../shared/needs-you'
import type { BoardStore } from '../work/activity-store'

export type InboxReadApi = Pick<PerkosApi, 'nodes' | 'projects' | 'tasks' | 'coordination' | 'plans' | 'chats' | 'inbox' | 'onEvent'>

export interface InboxSnapshot {
  rows: InboxRow[]
  unavailableComputers: string[]
  unavailableNodeIds: string[]
  homeReview: HomeSummary['review']
  localId?: string
}

type Source = { id: string; name: string; remote?: boolean; offline?: boolean }
type Replica = {
  source: Source
  project: Project
  tasks?: Task[]
  messages?: CoordinationMessage[]
  plan?: { value: ProjectPlan | undefined }
}

const MAX_CONCURRENT_READS = 6
const READ_TIMEOUT_MS = 16_000

function limitReads(signal?: AbortSignal) {
  const queue: (() => void)[] = []
  let running = 0
  return <T>(read: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const start = () => {
      running++
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      const timer = setTimeout(() => reject(new Error('Inbox read timed out')), READ_TIMEOUT_MS)
      void Promise.resolve().then(read).then(resolve, reject).finally(() => clearTimeout(timer))
    }
    if (running < MAX_CONCURRENT_READS) start()
    else queue.push(start)
  }).finally(() => {
    running--
    while (running < MAX_CONCURRENT_READS && queue.length) queue.shift()!()
  })
}

function reconcile(replicas: Replica[], names: ReadonlyMap<string, string>, now: number): InboxRow[] {
  const preferred = replicas[0]!
  const project = replicas.reduce((latest, replica) =>
    replica.project.updatedAt > latest.updatedAt ? replica.project : latest, preferred.project)
  const tasks = new Map<string, { task: Task; source: Source }>()
  const messages = new Map<string, CoordinationMessage>()
  for (const { source, tasks: board, messages: notes } of replicas) {
    for (const task of board ?? []) {
      if (task.projectId !== project.id) continue
      const previous = tasks.get(task.id)
      const owner = task.ownerNode ?? task.createdOn
      if (previous === undefined || task.updatedAt > previous.task.updatedAt
        || (task.updatedAt === previous.task.updatedAt && source.id === owner && previous.source.id !== owner)) {
        tasks.set(task.id, { task, source })
      }
    }
    for (const message of notes ?? []) {
      const previous = messages.get(message.id)
      // Acknowledging a message keeps its original asking time.
      if (previous === undefined || message.ts > previous.ts
        || (message.ts === previous.ts && message.ok === true)) messages.set(message.id, message)
    }
  }
  // plans.get returns undefined for settled plans. Prefer a successful local
  // read (or the first available peer) so an empty response can clear a draft.
  let planSource = replicas.find(replica => replica.plan !== undefined)
  if (planSource?.plan?.value !== undefined) {
    for (const replica of replicas) {
      if ((replica.plan?.value?.createdAt ?? -Infinity) > (planSource.plan?.value?.createdAt ?? -Infinity)) planSource = replica
    }
  }
  return projectInbox({
    project, sourceNode: preferred.source.id, tasks: [...tasks.values()].map(({ task }) => task),
    messages: [...messages.values()], plan: planSource?.plan?.value,
  }, now).map(row => {
    if (row.kind === 'task') {
      const source = tasks.get(row.task.id)!.source
      const sourceNode = row.task.ownerNode ?? row.task.createdOn ?? source.id
      return { ...row, sourceNode, sourceName: row.sourceName ?? names.get(sourceNode) }
    }
    if (row.kind === 'plan' && planSource !== undefined) return { ...row, sourceNode: planSource.source.id }
    return row
  })
}

/** Read the non-board sources and keep their projection live against the window's boards. */
export async function readInbox(api: InboxReadApi, boards: BoardStore, signal?: AbortSignal): Promise<() => InboxSnapshot> {
  const limit = limitReads(signal)
  const failures = new Map<string, Source>()
  const safely = async <T>(source: Source, read: () => Promise<T>): Promise<{ value: T } | undefined> => {
    try { return { value: await limit(read) } }
    catch {
      failures.set(source.id || source.name, source)
      return undefined
    }
  }
  const [self, peers] = await Promise.all([
    safely({ id: '', name: 'This computer' }, () => api.nodes.self()),
    safely({ id: '', name: 'Linked computers' }, () => api.nodes.list()),
  ])
  const sources: Source[] = [
    ...(self ? [self.value] : []),
    ...(peers?.value ?? []).filter(node => node.id !== self?.value.id).map(node => ({
      id: node.id, name: node.name, remote: true, offline: node.state !== 'online' || node.permissionEnded !== undefined,
    })).sort((a, b) => a.id.localeCompare(b.id)),
  ]
  const bySource = await Promise.all(sources.map(async source => {
    if (source.offline) {
      failures.set(source.id, source)
      return undefined
    }
    const read = <T>(method: string, args: unknown[], local: () => Promise<T>) =>
      safely(source, () => source.remote ? api.nodes.call<T>(source.id, method, args) : local())
    const projects = read('projects.list', [], () => api.projects.list())
    const turns = read('chats.live', [], () => api.chats.live())
    const proposals = read('inbox.proposals', [], () => api.inbox.proposals())
    const replicas = await Promise.all(((await projects)?.value ?? []).map(async project => {
      const args = [project.id]
      const [, coordination, plan] = await Promise.all([
        // Silent: projection marks a computer unavailable while its board is missing.
        limit(() => boards.ensure(project.id, source.remote ? source.id : undefined)).catch(() => undefined),
        read('coordination.get', args, () => api.coordination.get(project.id)),
        read('plans.get', args, () => api.plans.get(project.id)),
      ])
      return { source, project, messages: coordination?.value.messages, plan }
    }))
    return { source, replicas, turns: (await turns)?.value ?? [], proposals: (await proposals)?.value ?? [] }
  }))
  signal?.throwIfAborted()
  return () => {
    const now = Date.now()
    const unavailable = new Map(failures)
    const projects = new Map<string, Replica[]>()
    const rows = new Map<string, InboxRow>()
    const homeReview: HomeSummary['review'] = []
    const add = (row: InboxRow) => rows.set(row.id, row)
    for (const result of bySource) {
      if (!result) continue
      const { source, replicas, turns, proposals } = result
      const projectsHere = new Map(replicas.map(replica => [replica.project.id, replica.project]))
      for (const data of replicas) {
        const tasks = boards.get(data.project.id, source.remote ? source.id : undefined)?.tasks
        if (tasks === undefined) unavailable.set(source.id, source)
        const replica: Replica = { ...data, tasks }
        const group = projects.get(replica.project.id) ?? []
        group.push(replica)
        projects.set(replica.project.id, group)
        if (!source.remote) {
          const { project, tasks = [], messages } = replica
          const byId = new Map(tasks.map(task => [task.id, task]))
          for (const item of needsYou(project, tasks, messages, { publicReasons: true, includeLargeBlockers: true })) {
            const agentId = item.taskId === undefined ? undefined : byId.get(item.taskId)?.agentId
            homeReview.push({ ...item, orgId: project.orgId, ...(agentId === undefined ? {} : { agentId }) })
          }
        }
      }
      const origin = { sourceNode: source.id, sourceName: source.name }
      const conversations = turns.map(turn => {
        const projectId = sparkyChatProject(turn.chatId)
        const project = projectId !== undefined ? projectsHere.get(projectId) : replicas.find(({ project }) =>
          turn.chatId === projectChatId(project.id) || turn.chatId === projectChatId(project.id, turn.botId))?.project
        return { ...origin, chatId: turn.chatId, turn, project }
      })
      projectConversationInbox(conversations).forEach(add)
      for (const summary of proposals) {
        const project = summary.projectId === undefined ? undefined : projectsHere.get(summary.projectId)
        const visible: InboxProposal = source.remote ? { ...summary, card: undefined } : summary
        add(projectInboxProposal(visible, { ...origin, project }))
      }
    }
    const names = new Map(sources.map(source => [source.id, source.name]))
    for (const replicas of projects.values()) reconcile(replicas, names, now).forEach(add)
    const missing = [...unavailable.values()]
    return {
      rows: [...rows.values()].sort(compareInboxRows),
      homeReview: homeReview.sort((a, b) => a.since - b.since),
      unavailableComputers: [...new Set(missing.map(source => source.name))].sort(),
      unavailableNodeIds: missing.map(source => source.id).filter(Boolean).sort(),
      localId: self?.value.id,
    }
  }
}
