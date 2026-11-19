import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task, TaskDraft } from '../../shared/contract'
import type { Initiator } from '../../shared/initiator'
import type { ProposedAction } from '../../shared/sparky-proposal'
import { REVIEW_LIMIT } from '../../shared/review-limit'
import { DEFAULT_CHECK_MINUTES, DEFAULT_MERGE_MAX_DIFF, DEFAULT_MERGE_MAX_LINES, REVIEW_ROUND_CAP } from '../../shared/review'
import type { SparkyCard } from '../../shared/sparky-status'
import type { SettingAction } from '../../shared/sparky-settings'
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
  | ['projects.setReview', string, NonNullable<Project['review']>]
  | ['projects.setReviewLimit' | 'projects.setReviewRoundLimit', string, number]
  | ['projects.setAutoRun' | 'projects.setSelfRepair' | 'projects.setRebalanceWaiting' | 'projects.setMergeAfterApproval', string, boolean]
  | ['projects.setRouter', string, true | null | { moves: boolean }]
  | ['projects.setMerger', string, Project['merger']]
  | ['projects.setMergePolicy', string, string[], number, number?, number?]

type ProposalRow = Extract<SparkyCard, { kind: 'proposal' }>['rows'][number]
export type CheckedAction = ProposalRow & { call: WindowCall; taskId?: string; group?: string; before?: unknown }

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

const switchLabel = (value: boolean): string => value ? 'On' : 'Off'
const reviewLabel = (value: Project['review']): string => value === 'reviewer' ? 'Reviewer agent' : 'Person'
const routerLabel = (router: Project['router']): string => router === undefined ? 'Nobody' : router.name + ' (task moves ' + switchLabel(router.moves === true).toLowerCase() + ')'
const mergerLabel = (merger: Project['merger']): string => merger?.name ?? 'You, on GitHub'
const numberLabel = (value: number, unit: string): string => value.toLocaleString('en-US') + unit

function checkSetting(project: Project, computers: readonly Assignment[], action: SettingAction): CheckedAction {
  const { id } = project
  const { field, value } = action
  const queueLimit = (limit: number) => limit === 0 ? '0 (no limit)' : String(limit)
  const row = (label: string, current: string, proposed: string, call: WindowCall, before?: unknown): CheckedAction =>
    ({ label: 'Change ' + label, details: ['Current: ' + current, 'Proposed: ' + proposed], setting: true, call, before })
  switch (field) {
    case 'review':
      return row('who reviews', reviewLabel(project.review), reviewLabel(value), ['projects.setReview', id, value])
    case 'reviewLimit':
      return row('the Review queue limit', queueLimit(project.reviewLimit ?? REVIEW_LIMIT), queueLimit(value), ['projects.setReviewLimit', id, value])
    case 'reviewRoundLimit':
      return row('the review round limit', String(project.reviewRoundLimit ?? REVIEW_ROUND_CAP), String(value), ['projects.setReviewRoundLimit', id, value])
    case 'router': {
      const current = project.router
      const local = computers[0]
      if (value === 'here' && local === undefined) throw new Error('This computer is unavailable.')
      const next = value === 'nobody' ? undefined : {
        nodeId: local!.id, name: local!.name, moves: current?.nodeId === local!.id && current.moves === true,
        ...(current?.settings === undefined ? {} : { settings: current.settings }),
      }
      if (next === undefined) delete project.router
      else project.router = next
      return row('who routes', routerLabel(current), routerLabel(next), ['projects.setRouter', id, value === 'here' ? true : null], current)
    }
    case 'routerMoves': {
      const current = project.router
      if (current === undefined) throw new Error('Choose a routing computer first.')
      project.router = { ...current, moves: value }
      return row('whether the router moves tasks', routerLabel(current), routerLabel(project.router), ['projects.setRouter', id, { moves: value }], current)
    }
    case 'merger': {
      let next: Project['merger']
      if (value !== null) {
        const node = computers.find(each => each.id === value.nodeId)
        const agent = node?.agents.find(each => each.id === value.agentId)
        if (node === undefined || agent === undefined) throw new Error('Choose an available merging agent on a known computer.')
        next = { nodeId: node.id, agentId: agent.id, name: agent.name + ' on ' + node.name.split(' · ')[0] }
      }
      return row('who merges', mergerLabel(project.merger), mergerLabel(next), ['projects.setMerger', id, next], project.merger)
    }
    case 'mergeMaxLines':
    case 'mergeMaxDiff':
    case 'checkMinutes': {
      const paths = project.mergeSensitivePaths ?? []
      const lines = project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES
      if (field === 'mergeMaxLines') {
        project.mergeMaxLines = value
        return row('maximum changed lines', numberLabel(lines, ' lines'), numberLabel(value, ' lines'), ['projects.setMergePolicy', id, paths, value])
      }
      if (field === 'mergeMaxDiff') {
        return row('maximum diff size', numberLabel(project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF, ' characters'), numberLabel(value, ' characters'), ['projects.setMergePolicy', id, paths, lines, value])
      }
      return row('the time limit for one check', numberLabel(project.checkMinutes ?? DEFAULT_CHECK_MINUTES, ' minutes'), numberLabel(value, ' minutes'), ['projects.setMergePolicy', id, paths, lines, undefined, value])
    }
    case 'mergeAfterApproval': {
      const label = (on: boolean) => on ? 'Merge on its own' : 'Ask me to merge'
      return row('what happens after approval', label(project.mergeAfterApproval === true), label(value), ['projects.setMergeAfterApproval', id, value])
    }
    case 'autoRun':
      return row('auto run', switchLabel(project.autoRun === true), switchLabel(value), ['projects.setAutoRun', id, value])
    case 'selfRepair':
      return row('self-repair', switchLabel(project.selfRepair !== false), switchLabel(value), ['projects.setSelfRepair', id, value])
    case 'rebalanceWaiting':
      return row('moving waiting tasks', switchLabel(project.rebalanceWaiting !== false), switchLabel(value), ['projects.setRebalanceWaiting', id, value])
  }
}

type Board = Pick<Task, 'id' | 'name' | 'code' | 'status' | 'parents' | 'agentId' | 'ownerNode' | 'dispatchState'>[]

/** Resolve only project-owned tasks and known assignments. Parent changes are projected in batch order. */
export function checkActions(project: Project, tasks: readonly Task[], computers: readonly Assignment[], actions: readonly ProposedAction[]): CheckedAction[] {
  project = { ...project }
  const settings = new Set<SettingAction['field']>()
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
        case 'setting':
          if (settings.has(action.field)) throw new Error('Propose only one change per setting.')
          settings.add(action.field)
          return checkSetting(project, computers, action)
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
    rows.push(batch.length === 1 ? { label: first.label, details: first.details, ...(first.setting ? { setting: true } : {}) } : {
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
