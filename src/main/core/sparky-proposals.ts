import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task, TaskDraft } from '../../shared/contract'
import type { Initiator } from '../../shared/initiator'
import type { ProposedAction } from '../../shared/sparky-proposal'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { buildersFor, supportsRemoteAccess } from '../../shared/setup'
import { isMergingComputer } from '../../shared/routing'
import { taskLabel, waitersOf } from '../../shared/tasks'
import { projectBuilders } from './runtime'

type Agent = { id: string; name: string; busyOn?: ReadonlySet<string> }
type Assignment = { id: string; name: string; agents: Agent[]; candidates: Agent[] }
type Patch = Partial<Omit<TaskDraft, 'projectId' | 'status' | 'healthCause' | 'pin'>>
type WindowCall =
  | ['tasks.create', TaskDraft]
  | ['tasks.update', string, Patch, string]
  | ['tasks.start' | 'tasks.stop' | 'tasks.reviewAgain', string]
  | ['tasks.note' | 'tasks.sendBack', string, string]
  | ['projects.closeCycle', string, string]
  | ['projects.update', string, { goal: string }]

export type ProposalRow = { label: string; details: string[] }
export type CheckedAction = ProposalRow & { call: WindowCall; taskId?: string; group?: string; creates?: string; assignmentReason?: string }

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function assignments(ctx: Context, project: Project): Assignment[] {
  const nodes = ctx.nodes
  const roster = ctx.get('roster')?.list() ?? []
  const business = ctx.orgs.list().find(org => org.id === project.orgId)?.name
  const localId = nodes.self().id
  const occupied = new Map<string, Set<string>>()
  const keyOf = (nodeId: string, agentId: string) => JSON.stringify([nodeId, agentId])
  const markBusy = (nodeId: string, agentId: string | undefined, taskId: string) => {
    if (agentId === undefined) return
    const key = keyOf(nodeId, agentId)
    const tasks = occupied.get(key) ?? new Set<string>()
    tasks.add(taskId)
    occupied.set(key, tasks)
  }
  for (const run of ctx.get('work')?.states() ?? []) markBusy(localId, run.agentId, run.taskId)
  for (const current of ctx.projects.list()) {
    for (const task of ctx.projects.board(current.id)) {
      if (task.status === 'Done') continue
      if (task.status === 'In progress' || task.dispatchState === 'queued' || task.dispatchState === 'working') {
        markBusy(task.ownerNode ?? localId, task.agentId, task.id)
      }
      const review = task.reviews?.find(record => record.id === task.reviewAttempt)
      if (review?.state === 'queued' || review?.state === 'reviewing') markBusy(review.nodeId, review.agentId, task.id)
    }
  }
  const computers = [
    {
      ...nodes.self(),
      agents: ctx.bots.list().filter(bot => bot.orgId === undefined || bot.orgId === project.orgId),
      candidates: projectBuilders(ctx, project).candidates,
    },
    ...nodes.list().map(node => {
      const peer = roster.find(entry => entry.nodeId === node.id)
      const agents = peer?.agents.filter(agent => agent.business === undefined || agent.business === business) ?? []
      const { candidates } = buildersFor(agents.map(agent => ({
        ...agent, avatar: agent.sparky === true ? SPARKY_AVATAR : undefined,
      })), project.orgId)
      return {
        ...node, agents,
        candidates: node.state === 'online'
          ? candidates.filter(agent => supportsRemoteAccess(project, peer, agent.runtime, agent.accessLevels)) : [],
      }
    }),
  ]
  return computers.map(node => ({
    ...node,
    candidates: node.candidates.map(bot => ({ ...bot, busyOn: occupied.get(keyOf(node.id, bot.id)) })),
  }))
}

function freeFor(agent: Agent, taskId?: string): boolean {
  return agent.busyOn === undefined || (taskId !== undefined && agent.busyOn.size === 1 && agent.busyOn.has(taskId))
}

type Board = Pick<Task, 'id' | 'name' | 'code' | 'status' | 'parents' | 'agentId' | 'ownerNode' | 'dispatchState'>[]

/** Resolve only project-owned tasks and known assignments. Parent changes are projected in batch order. */
export function checkActions(
  project: Project, tasks: readonly Task[], computers: readonly Assignment[], actions: readonly ProposedAction[],
  created: ReadonlyMap<string, string> = new Map(),
): CheckedAction[] {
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
  const freeOnMerger = computers.find(node => isMergingComputer(project, node.id) && node.candidates.some(bot => freeFor(bot)))
  const freeElsewhere = computers.some(node => !isMergingComputer(project, node.id) && node.candidates.some(bot => freeFor(bot)))
  const onlyMerger = freeOnMerger === undefined || freeElsewhere ? undefined
    : 'The only free fitting builders are on ' + freeOnMerger.name + ', which is reserved for merges and merge checks.'
  let closed = false
  return actions.map((action, index) => {
    try {
      const task = 'task' in action ? get(action.task) : undefined
      const label = task === undefined ? '' : taskLabel(task)
      switch (action.kind) {
        case 'create':
        case 'update': {
          const { name, prompt, acceptance, priority, agent, computer, waits } = action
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
          if (waits !== undefined) {
            const parents = waits.map(get)
            const waiters = task === undefined ? new Set<string>() : waitersOf(board, task.id)
            if (parents.some(parent => parent.id === task?.id || waiters.has(parent.id))) throw new Error('Those waits would create a cycle.')
            patch.parents = [...new Set(parents.map(parent => parent.id))]
            details.push('Waits: ' + (parents.map(taskLabel).join(', ') || 'None'))
          }
          let group: string | undefined
          let assignmentReason: string | undefined
          if (agent !== undefined || computer !== undefined) {
            const choices = computers.filter(each => computer !== undefined
              ? each.id === computer
              : agent !== undefined && each.agents.some(bot => bot.id === agent))
            const chosen = choices[0]
            if (choices.length !== 1 || chosen === undefined) throw new Error('Choose one known computer for the assignment.')
            const bot = agent === undefined ? undefined : chosen.agents.find(each => each.id === agent)
            if (agent !== undefined && bot === undefined) throw new Error('That agent is unavailable on the chosen computer.')
            const merging = isMergingComputer(project, chosen.id)
            const eligible = chosen.candidates.find(each => each.id === bot?.id)
            const available = (node: Assignment) => isMergingComputer(project, node.id)
              ? [] : node.candidates.filter(each => freeFor(each, task?.id))
            const here = available(chosen)
            const destination = here.length > 0 ? chosen : computers.find(node => available(node).length > 0)
            const replacement = here.find(each => each.id === bot?.id)
              ?? (destination === undefined ? undefined : available(destination)[0])
            const router = action.kind === 'create' && project.router?.moves === true ? project.router : undefined
            if (replacement !== undefined && destination !== undefined) {
              patch.ownerNode = destination.id
              patch.agentId = replacement.id
              group = 'on ' + destination.name
              details.push('Assignment: ' + replacement.name + ' on ' + destination.name)
            } else if (router !== undefined) {
              group = 'with the router'
              details.push('Assignment: router (' + router.name + ')')
            }
            const reason = merging ? chosen.name + ' is reserved for merges and merge checks'
              : bot === undefined ? (here.length === 0 ? 'No free fitting builder is available on ' + chosen.name : undefined)
              : eligible === undefined ? bot.name + ' cannot build this task at the project’s access level'
              : !freeFor(eligible, task?.id) ? bot.name + ' is busy with another task' : undefined
            if (reason !== undefined) {
              const choice = replacement?.name ?? (router === undefined ? undefined : 'the router')
              const unavailable = project.merger === undefined ? '' : ' outside the merging computer'
              assignmentReason = reason + (choice === undefined
                ? '. No free fitting builder is available' + unavailable + '.'
                : ', so Sparky chose ' + choice + '.')
              if (replacement === undefined && onlyMerger !== undefined) assignmentReason += ' ' + onlyMerger
            }
          } else if (action.kind === 'create') {
            if (action.router === true && project.router?.moves !== true) throw new Error('Task routing is off for this project.')
            if (project.router?.moves === true) {
              group = 'with the router'
              details.push('Assignment: router (' + project.router.name + ')')
            }
            assignmentReason = onlyMerger
          }
          if (assignmentReason !== undefined) details.push(assignmentReason)
          const explanation = assignmentReason === undefined ? {} : { assignmentReason }
          if (action.kind === 'create') {
            const draft = { ...patch, name: action.name, projectId: project.id }
            const creates = action.key === undefined ? undefined : '@' + action.key
            if (creates !== undefined) {
              if (board.some(each => each.id === creates)) throw new Error('Duplicate task key ' + action.key + '.')
              board.push({ ...draft, id: creates, status: 'Backlog' })
            }
            return {
              label: 'Create ' + action.name, details, ...explanation, ...(group === undefined ? {} : { group }),
              call: ['tasks.create', draft], ...(creates === undefined ? {} : { creates }),
            }
          }
          Object.assign(task!, patch)
          return { label: 'Change ' + label, details, ...explanation, taskId: task!.id, call: ['tasks.update', task!.id, patch, project.id] }
        }
        case 'close-cycle': {
          const cycle = project.cycles?.find(each => each.id === project.currentCycleId && each.number === action.cycle && each.closedAt === undefined)
          if (closed || cycle === undefined) throw new Error('Choose the current open cycle to close.')
          closed = true
          return { label: 'Close Cycle ' + cycle.number, details: ['Starts Cycle ' + (cycle.number + 1) + ' and carries unfinished tasks forward.'], call: ['projects.closeCycle', project.id, cycle.id] }
        }
        case 'goal':
          return { label: 'Change the project goal', details: [action.goal || 'Clear the goal'], call: ['projects.update', project.id, { goal: action.goal }] }
        case 'drop-wait': {
          const parent = get(action.parent)
          if (!task!.parents?.includes(parent.id)) throw new Error(label + ' does not wait for ' + taskLabel(parent) + '.')
          const parents = task!.parents.filter(id => id !== parent.id)
          task!.parents = parents
          return { label: 'Drop the wait for ' + taskLabel(parent) + ' from ' + label, details: [], taskId: task!.id, call: ['tasks.update', task!.id, { parents }, project.id] }
        }
        case 'start':
          if (task!.status === 'Done' || task!.dispatchState === 'awaiting_merge') throw new Error(label + ' has already finished its work.')
          if (!task!.agentId && !task!.ownerNode) throw new Error('Choose a computer or agent for ' + label + ' first.')
          if (task!.parents?.some(id => board.some(parent => parent.id === id && parent.status !== 'Done'))) throw new Error(label + ' still waits for another task.')
          return { label: 'Start ' + label, details: [], taskId: task!.id, call: ['tasks.start', task!.id] }
        case 'stop':
          return { label: 'Stop ' + label, details: [], taskId: task!.id, call: ['tasks.stop', task!.id] }
        case 'review-again':
          if (task!.status !== 'Review') throw new Error(label + ' is not in Review.')
          return { label: 'Review ' + label + ' again', details: [], taskId: task!.id, call: ['tasks.reviewAgain', task!.id] }
        case 'note':
          return { label: 'Send a note to ' + label, details: [action.note], taskId: task!.id, call: ['tasks.note', task!.id, action.note] }
        case 'send-back':
          if (task!.status !== 'Review') throw new Error(label + ' is not in Review.')
          return { label: 'Send back ' + label, details: [action.note], taskId: task!.id, call: ['tasks.sendBack', task!.id, action.note] }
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
    rows.push(batch.length === 1 ? { label: first.label, details: first.details } : {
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
    case 'tasks.note':
    case 'tasks.sendBack': return [call[0], id(call[1]), call[2]]
    default: return call
  }
}

export async function runProposal(
  ctx: Context, projectId: string, proposalId: string, by: Initiator, via: 'button' | 'voice',
  actions: readonly CheckedAction[], preflight: () => void, check: (index: number, created: ReadonlyMap<string, string>) => void,
  invoke: (...call: WindowCall) => unknown,
): Promise<string> {
  const results: string[] = []
  const created = new Map<string, string>()
  let skipped = 0
  let stopped = false
  try {
    preflight()
  } catch (error) {
    stopped = true
    results.push('The proposal could not run. ' + errorText(error))
  }
  for (const [index, action] of actions.entries()) {
    let taskId = action.taskId?.startsWith('@') === true ? created.get(action.taskId) : action.taskId
    let outcome = 'skipped'
    if (!stopped) {
      try {
        check(index, created)
        const result = await invoke(...resolveCall(action.call, created))
        if (action.call[0] === 'tasks.create') {
          taskId = (result as Task | undefined)?.id
          if (taskId === undefined) throw new Error('The window did not return the created task.')
          if (action.creates !== undefined) created.set(action.creates, taskId)
        }
        results.push('Done: ' + action.label + '.')
        outcome = 'done'
      } catch (error) {
        results.push('Could not ' + action.label.charAt(0).toLowerCase() + action.label.slice(1) + ': ' + errorText(error))
        outcome = 'failed'
        stopped = true
      }
    }
    if (outcome === 'skipped') skipped++
    ctx.get('log')?.write(outcome === 'failed' ? 'warn' : 'info', 'sparky.action', {
      by, projectId, taskId, data: { proposalId, action: action.call[0], label: action.label, outcome, via },
    })
  }
  if (skipped > 0) results.push(skipped + (skipped === 1 ? ' remaining action was' : ' remaining actions were') + ' skipped.')
  return results.join('\n')
}
