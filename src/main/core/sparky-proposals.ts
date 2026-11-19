import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task, TaskDraft } from '../../shared/contract'
import type { Initiator } from '../../shared/initiator'
import type { ProposedAction } from '../../shared/sparky-proposal'
import { taskLabel, waitersOf } from '../../shared/tasks'

type Assignment = { id: string; name: string; agents: Array<{ id: string; name: string }> }
type Patch = Partial<Omit<TaskDraft, 'projectId' | 'status' | 'healthCause' | 'pin'>>
type WindowCall =
  | ['tasks.create', TaskDraft]
  | ['tasks.update', string, Patch, string]
  | ['tasks.start' | 'tasks.stop' | 'tasks.reviewAgain', string]
  | ['tasks.note' | 'tasks.sendBack', string, string]
  | ['projects.closeCycle', string, string]
  | ['projects.update', string, { goal: string }]

export type ProposalRow = { label: string; details: string[] }
export type CheckedAction = ProposalRow & { call: WindowCall; taskId?: string; group?: string }

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function assignments(ctx: Context, project: Project): Assignment[] {
  const nodes = ctx.nodes
  const roster = ctx.get('roster')?.list() ?? []
  const business = ctx.orgs.list().find(org => org.id === project.orgId)?.name
  return [
    { ...nodes.self(), agents: ctx.bots.list().filter(bot => bot.orgId === undefined || bot.orgId === project.orgId) },
    ...nodes.list().map(node => ({
      ...node,
      agents: roster.find(entry => entry.nodeId === node.id)?.agents.filter(agent => agent.business === undefined || agent.business === business) ?? [],
    })),
  ]
}

type Board = Pick<Task, 'id' | 'name' | 'code' | 'status' | 'parents' | 'agentId' | 'ownerNode' | 'dispatchState'>[]

/** Resolve only project-owned tasks and known assignments. Parent changes are projected in batch order. */
export function checkActions(project: Project, tasks: readonly Task[], computers: readonly Assignment[], actions: readonly ProposedAction[]): CheckedAction[] {
  const board: Board = tasks.map(task => ({ ...task }))
  const get = (ref: string) => {
    const task = board.find(each => each.id === ref || each.code?.toUpperCase() === ref.toUpperCase())
    if (task === undefined) throw new Error('Task ' + ref + ' is not in this project.')
    return task
  }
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
          if (action.kind === 'create' && action.router === true) {
            if (project.router?.moves !== true) throw new Error('Task routing is off for this project.')
            group = 'with the router'
            details.push('Assignment: router (' + project.router.name + ')')
          } else if (agent !== undefined || computer !== undefined) {
            const choices = computers.filter(each => computer !== undefined
              ? each.id === computer
              : agent !== undefined && each.agents.some(bot => bot.id === agent))
            const chosen = choices[0]
            if (choices.length !== 1 || chosen === undefined) throw new Error('Choose one known computer for the assignment.')
            const bot = agent === undefined ? undefined : chosen.agents.find(each => each.id === agent)
            if (agent !== undefined && bot === undefined) throw new Error('That agent is unavailable on the chosen computer.')
            patch.ownerNode = chosen.id
            patch.agentId = bot?.id ?? ''
            group = 'on ' + chosen.name
            details.push('Assignment: ' + (bot?.name ?? 'Agent chosen when started') + ' on ' + chosen.name)
          } else if (action.kind === 'create' && project.router?.moves === true) {
            group = 'with the router'
            details.push('Assignment: router (' + project.router.name + ')')
          }
          if (action.kind === 'create') return {
            label: 'Create ' + action.name, details, ...(group === undefined ? {} : { group }),
            call: ['tasks.create', { ...patch, name: action.name, projectId: project.id }],
          }
          Object.assign(task!, patch)
          return { label: 'Change ' + label, details, taskId: task!.id, call: ['tasks.update', task!.id, patch, project.id] }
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

export async function runProposal(
  ctx: Context, projectId: string, proposalId: string, by: Initiator, via: 'button' | 'voice',
  actions: readonly CheckedAction[], preflight: () => void, check: (index: number) => void,
  invoke: (...call: WindowCall) => unknown,
): Promise<string> {
  const results: string[] = []
  let skipped = 0
  let stopped = false
  try {
    preflight()
  } catch (error) {
    stopped = true
    results.push('The proposal could not run. ' + errorText(error))
  }
  for (const [index, action] of actions.entries()) {
    let taskId = action.taskId
    let outcome = 'skipped'
    if (!stopped) {
      try {
        check(index)
        const result = await invoke(...action.call)
        if (action.call[0] === 'tasks.create') taskId = (result as Task).id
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
