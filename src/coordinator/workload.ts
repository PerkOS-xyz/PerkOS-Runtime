import { builderIdleLine, builderIdleNotice, builderIdleText, explainBuilderIdle, freeBuilderSlots, hasReadyBuild, type BuilderIdleProject } from '../shared/builder-idle'
import type { Bot, BuilderStatus, CoordinationMessage, NodeLoad, NodeView, Task, TaskStatus, WorkState } from '../shared/contract'
import type { RouterStatus } from '../shared/routing'
import type { Coordinator } from './client'

type Computer = Pick<NodeView, 'id' | 'name' | 'state' | 'lastSeenAt' | 'problem' | 'version'>
type Agent = Pick<Bot, 'id' | 'name' | 'runtime'> & { model?: string }

const columns = ['Backlog', 'In progress', 'Review', 'Done'] as const satisfies readonly TaskStatus[]
const counts = (): Record<TaskStatus, number> => ({ Backlog: 0, 'In progress': 0, Review: 0, Done: 0 })

function rounded(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10) / 10
}

function pieChart(title: string, slices: { label: string; value: number }[]) {
  const total = slices.reduce((sum, { value }) => sum + value, 0)
  return {
    title, kind: 'pie' as const,
    slices: slices.map(slice => ({
      ...slice, percent: total === 0 ? 0 : Math.round(100 * slice.value / total),
    })),
  }
}

function errorText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).slice(0, 300)
}

async function readComputer(client: Pick<Coordinator, 'call'>, computer: Computer, local: boolean, withActivity: boolean) {
  const errors: Record<string, string> = {}
  const read = async <T>(method: string, args: unknown[] = []): Promise<T | undefined> => {
    try {
      return await (local ? client.call<T>(method, args) : client.call<T>('nodes.call', [computer.id, method, args]))
    } catch (error) {
      errors[method] = errorText(error)
    }
  }

  const [load, slots, routing, bots, work] = computer.state === 'offline'
    ? [undefined, undefined, undefined, withActivity ? await read<Agent[]>('bots.list') : undefined, undefined] as const
    : await Promise.all([
        // The sampler includes the latest sample even when the history is empty.
        read<NodeLoad>('nodes.load', [Date.now()]),
        read<BuilderStatus>('nodes.builderStatus'),
        read<RouterStatus>('router.status'),
        withActivity ? read<Agent[]>('bots.list') : undefined,
        withActivity ? read<WorkState[]>('tasks.work') : undefined,
      ])
  const online = (!withActivity && local) || load != null || slots != null || routing != null || work != null
  const lastSeenAt = online && (withActivity || local) ? Date.now() : computer.lastSeenAt ?? (online ? Date.now() : null)
  const latest = load?.latest
  const cores = latest?.cores ?? slots?.cores
  const loadPerCore = latest && cores ? latest.loadAverage.map(value => rounded(100 * value / cores)) : null
  const builderHold = slots == null ? routing?.hold : slots.hold

  return {
    id: computer.id,
    name: computer.name,
    online,
    lastSeenAt,
    ...(!online && { reason: computer.problem ?? errors['nodes.load'] ?? 'This computer is offline.' }),
    ...(online && Object.keys(errors).length > 0 && { errors }),
    version: computer.version ?? null,
    cores: cores ?? null,
    loadAverage: latest?.loadAverage.map(rounded) ?? null,
    loadPerCorePercent: loadPerCore,
    cpuBusyPercent: rounded(latest?.cpuBusy ?? routing?.load?.cpuBusy),
    memoryFreePercent: rounded(latest?.memoryFreePercent),
    swapUsedPercent: rounded(latest?.swapUsedPercent),
    builderSlots: {
      used: slots?.running ?? routing?.working ?? null,
      allowed: slots?.limit ?? routing?.limit ?? null,
      setting: slots?.setting ?? routing?.builderSetting ?? latest?.limits?.builderSetting ?? null,
    },
    ...(builderHold === undefined ? {} : { builderHold }),
    agents: bots ?? routing?.builders ?? [],
    work,
    buildQueue: slots?.queued ?? routing?.queued,
    buildsPaused: builderHold !== undefined || routing?.stopped === true || routing?.updating === true,
  }
}

type OpenTask = Pick<Task, 'id' | 'name' | 'code' | 'status'>

function taskCounts(tasks: readonly Task[], computers: readonly Computer[], self: string, now: number, openTasks?: Map<string, OpenTask[]>) {
  const midnight = new Date(now).setHours(0, 0, 0, 0)
  const group = (computerId: string, name: string) => ({
    computerId, name, byColumn: counts(), doneToday: 0,
    agents: new Map<string | null, { agentId: string | null; name: string | null; byColumn: ReturnType<typeof counts> }>(),
  })
  const totals = new Map<string, ReturnType<typeof group>>(
    computers.map(computer => [computer.id, group(computer.id, computer.name)]),
  )
  for (const task of tasks) {
    const computerId = task.ownerNode ?? task.createdOn ?? self
    const computer = totals.get(computerId) ?? group(computerId, task.ownerName ?? computerId)
    totals.set(computerId, computer)
    computer.byColumn[task.status]++
    if (openTasks && task.status !== 'Done') {
      const items = openTasks.get(computerId) ?? []
      items.push({ id: task.id, name: task.name, code: task.code, status: task.status })
      openTasks.set(computerId, items)
    }
    const at = task.statusAt ?? task.mergeRequest?.mergedAt ?? task.updatedAt
    if (task.status === 'Done' && at >= midnight && at <= now) computer.doneToday++
    const agentId = task.agentId ?? null
    const agent = computer.agents.get(agentId) ?? { agentId, name: task.agentName ?? agentId, byColumn: counts() }
    agent.byColumn[task.status]++
    computer.agents.set(agentId, agent)
  }
  return [...totals.values()].map(({ agents, ...computer }) => ({ ...computer, agents: [...agents.values()] }))
}

export async function readComputers(client: Pick<Coordinator, 'call'>, withActivity: boolean) {
  const [self, linked] = await Promise.all([
    client.call<Pick<Computer, 'id' | 'name' | 'version'>>('nodes.self'),
    client.call<Computer[]>('nodes.list'),
  ])
  const nodes: Computer[] = [{ ...self, state: 'online' }, ...linked.filter(node => node.id !== self.id)]
  return { nodes, readings: await Promise.all(nodes.map(node => readComputer(client, node, node.id === self.id, withActivity))) }
}

export async function workload(client: Pick<Coordinator, "call">, project?: string, includeOpenTasks = false) {
  const readBoard = (id: string) => client.call<Task[]>('tasks.list', [id])
  const allProjects = project === undefined ? client.call<BuilderIdleProject[]>('projects.list') : undefined
  const projectIds = allProjects !== undefined
    ? allProjects.then(projects => projects.map(p => p.id))
    : Promise.resolve([project!])
  const [ids, { nodes, readings }] = await Promise.all([projectIds, readComputers(client, true)])
  const liveProjects = new Set(readings.flatMap(({ work }) =>
    (work ?? []).filter(run => run.state === 'working').map(run => run.projectId)))
  for (const id of ids) liveProjects.delete(id)
  const extraIds = [...liveProjects]
  const [boards, activityBoards] = await Promise.all([
    Promise.all(ids.map(readBoard)),
    Promise.allSettled(extraIds.map(readBoard)),
  ])
  const tasks = boards.flat()
  const capacity = readings.map(({ id, online, builderSlots, buildQueue, buildsPaused, work }) => ({
    id, online: online && !buildsPaused, ...builderSlots,
    queued: work?.some(run => run.state === 'queued' && run.phase === undefined) ? 1 : buildQueue,
  }))
  const activeIds = new Set(readings.flatMap(({ work }) =>
    (work ?? []).filter(run => run.state === 'working').map(run => run.taskId)))
  let idleNotice: string | undefined
  let idled: ReturnType<typeof explainBuilderIdle>
  if (capacity.some(computer => freeBuilderSlots(computer) > 0)) {
    // Silent: project metadata is optional for workload counts, but needed to explain waits.
    const projects = await (allProjects ?? client.call<BuilderIdleProject[]>('projects.list').catch(() => undefined))
    if (projects !== undefined) {
      const metadata = new Map(projects.map(each => [each.id, each]))
      if (project !== undefined && !metadata.has(project)) metadata.set(project, { id: project, name: project })
      const inputs = await Promise.all(ids.map(async (id, index) => ({
        project: metadata.get(id)!,
        tasks: boards[index]!,
        activeIds,
        // Silent: an unavailable conversation leaves the task states available.
        messages: await client.call<{ messages: CoordinationMessage[] }>('coordination.get', [id]).then(result => result?.messages ?? [], () => []),
      })))
      if (!inputs.some(hasReadyBuild)) {
        const otherBoards = await Promise.allSettled(projects.filter(each => !ids.includes(each.id)).map(async each => ({
          project: each,
          tasks: await readBoard(each.id),
          activeIds,
        })))
        if (otherBoards.every(board => board.status === 'fulfilled')) {
          idled = explainBuilderIdle([...inputs, ...otherBoards.map(board => board.value)], capacity, nodes[0]!.id, project)
          if (idled !== undefined && includeOpenTasks) {
            idleNotice = builderIdleNotice(idled, inputs.map(input => input.project), nodes)
          }
        }
      }
    }
  }
  const free = new Map(idled?.free.map(computer => [computer.id, freeBuilderSlots(computer)]))
  const activityTasks = [...tasks, ...activityBoards.flatMap(board => board.status === 'fulfilled' ? board.value : [])]
  const activityBoardErrors = activityBoards.flatMap((board, i) => board.status === 'rejected'
    ? [{ project: extraIds[i], reason: errorText(board.reason) }] : [])
  const cards = new Map<string, Task>()
  for (const task of activityTasks) {
    cards.set(task.id, task)
    // Review runs use the review round's ID in tasks.work.
    for (const review of task.reviews ?? []) cards.set(review.id, task)
  }
  const computers = readings.map(({ agents, work, buildQueue, buildsPaused, ...computer }) => {
    const active = new Map(work?.filter(run => run.state === 'working').map(run => [run.agentId, run]))
    const available = free.get(computer.id)
    return {
      ...computer,
      ...(available === undefined ? {} : { idleReason: idled?.blocker === undefined ? builderIdleLine(available) : idled.idleReason }),
      agents: agents.map(({ id, name, runtime, model }: Agent) => {
        const run = active.get(id)
        const task = run && cards.get(run.taskId)
        return {
          id, name, runtime, model: model === undefined ? null : model || 'default',
          activity: run === undefined ? (work === undefined ? null : 'idle')
            : run.phase === 'review' ? 'reviewing' : run.phase === 'checks' ? 'checking' : 'building',
          task: run === undefined ? null : { code: task?.code ?? null, name: task?.name ?? run.taskLabel ?? null, column: task?.status ?? null },
        }
      }),
    }
  })

  const openTasksByComputer = includeOpenTasks ? new Map<string, OpenTask[]>() : undefined
  const totals = taskCounts(tasks, nodes, nodes[0]!.id, Date.now(), openTasksByComputer)
  const openTasks = totals.map(({ name, byColumn }) => ({
    label: name,
    value: byColumn.Backlog + byColumn['In progress'] + byColumn.Review,
  }))
  const activities = computers.flatMap(computer => computer.agents.map(agent => agent.activity))
  const agentStatus = [
    { label: 'Busy', value: activities.filter(activity => activity !== null && activity !== 'idle').length },
    { label: 'Idle', value: activities.filter(activity => activity === 'idle').length },
  ]
  const labels = computers.map(computer => computer.name)
  const charts = [
    {
      title: 'Load per core by computer (%)', kind: 'bar', labels,
      series: ['1 minute', '5 minutes', '15 minutes'].map((label, i) => ({
        label, values: computers.map(computer => computer.loadPerCorePercent?.[i] ?? null),
      })),
    },
    {
      title: 'CPU busy by computer (%)', kind: 'bar', labels,
      series: [{ label: 'CPU busy', values: computers.map(computer => computer.cpuBusyPercent) }],
    },
    {
      title: 'Tasks by column per computer', kind: 'stacked bar',
      labels: totals.map(computer => computer.name),
      series: columns.map(label => ({ label, values: totals.map(computer => computer.byColumn[label]) })),
    },
    {
      title: 'Agents and their current tasks', kind: 'table', labels: ['Computer', 'Agent', 'Activity', 'Task code', 'Task name', 'Column'],
      series: computers.flatMap(computer => computer.agents.map(agent => ({
        label: agent.name,
        values: [computer.name, agent.name, agent.activity, agent.task?.code ?? null, agent.task?.name ?? null, agent.task?.column ?? null],
      }))),
    },
    pieChart('Open tasks by computer', openTasks),
    pieChart('Agent status across computers', agentStatus),
  ] as const
  const openTaskGroups = openTasksByComputer && totals.map(({ computerId, name }) => ({
    computerId, name, tasks: openTasksByComputer.get(computerId) ?? [],
  }))
  return {
    project: project ?? null, computers, tasks: totals, charts,
    ...(idled === undefined ? {} : { idleReason: idled.idleReason, waitingGroups: idled.waitingGroups, idleSummary: builderIdleText(idled) }),
    ...(idleNotice === undefined ? {} : { idleNotice }),
    ...(openTaskGroups && { openTaskGroups }),
    ...(activityBoardErrors.length > 0 && { activityBoardErrors }),
  }
}
