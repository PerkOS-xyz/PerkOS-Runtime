import { taskScope } from './task-scope'
import { buildNumber, formatBuildVersion } from '../../shared/build-version'
import { partSizeLine } from '../../shared/size-limits'
import { DEFAULT_MERGE_MAX_LINES, DEFAULT_MERGE_MAX_DIFF } from '../../shared/review'
import { APP_OWNS_GIT, beyondAnAgent, stripGitInstructions } from '../../shared/auto-run-check'
import { cycleTasks, pastCycleLine } from '../../shared/cycles'
import { type Asking, BY_ITSELF } from '../../shared/initiator'
import { fileWaits, statedWait, statedWaitReason, waitNote, waitReasons } from '../../shared/file-waits'
/**
 * The `plans` service: a project's plan as shared data. Sparky drafts it from
 * the project's goal, its board and the agents every computer announces (see
 * `roster.ts`); the person edits it and approves it; then it becomes the
 * board's tasks, with what each starts after and the computer and agent that
 * do it. Each plan task becomes the task of the same id, so approving twice,
 * here or on another computer, adds nothing more. From there each computer's
 * scheduler takes its tasks.
 *
 * The plan lives in the project's scope as an entity `plan`; the project's
 * entity points at the current one and says the workflow's phase.
 */
import { randomUUID } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { PlanState, PlanTask, Project, ProjectPlan, RosterNode, TaskPriority } from '../../shared/contract'
import { PROJECT, projectScope, TASK } from './board'
import { listenBoard } from './board-queue'
import type {} from './db'
import { field } from './json'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './projects'
import type {} from './coordinator'
import type {} from './roster'
import type {} from './work'

declare module '@deepseek-ai/cordis' {
  interface Context {
    plans: Plans
  }
  interface Events {
    /** A project's plan changed, here or on a linked computer; undefined when there is none. */
    'plans/changed'(projectId: string, plan: ProjectPlan | undefined): void
  }
}

const PLAN = 'plan'
/** The most tasks one plan holds. */
const MOST_TASKS = 10
const PRIORITIES: readonly TaskPriority[] = ['High', 'Medium', 'Low']
const STATES: readonly PlanState[] = ['plan_proposed', 'approved', 'materialized']

const text = (value: unknown, longest: number): string => (typeof value === 'string' ? value.trim().slice(0, longest) : '')
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
/** "Mac Studio" from "zkNexus's Mac Studio". */
const short = (name: string): string => (/[’']s\s+(.+)$/.exec(name)?.[1] ?? name).trim()

/** A plan task as the log holds it, cleaned. */
function readPlanTask(value: unknown): PlanTask | undefined {
  const id = text(field(value, 'id'), 64)
  const name = text(field(value, 'name'), 120)
  if (id === '' || name === '') return undefined
  const priority = field(value, 'priority')
  const deps = field(value, 'deps')
  const reasons = waitReasons(field(value, 'waitReasons'), 1200)
  const files = field(value, 'files')
  const optional: Partial<PlanTask> = {}
  if (Object.keys(reasons).length > 0) optional.waitReasons = reasons
  for (const key of ['ownerNode', 'ownerName', 'agentId', 'agentName'] as const) {
    const each = text(field(value, key), 200)
    if (each !== '') optional[key] = each
  }
  return {
    id,
    name,
    prompt: text(field(value, 'prompt'), 8000),
    acceptance: text(field(value, 'acceptance'), 4000),
    priority: PRIORITIES.includes(priority as TaskPriority) ? (priority as TaskPriority) : 'Medium',
    deps: Array.isArray(deps) ? deps.filter((each): each is string => typeof each === 'string') : [],
    files: Array.isArray(files) ? [...new Set(files.map(file => text(file, 1000)).filter(Boolean))] : [],
    ...optional,
  }
}

/**
 * Keep a plan's tasks sound: at most ten, each one's deps only on tasks
 * before it (so there is no loop), and no task twice.
 * @param tasks - the tasks as they came.
 * @returns the tasks to keep.
 */
export function cleanPlanTasks(tasks: readonly unknown[]): PlanTask[] {
  const kept: PlanTask[] = []
  for (const value of tasks) {
    const task = readPlanTask(value)
    if (task === undefined || kept.some(each => each.id === task.id) || kept.length >= MOST_TASKS) continue
    const before = new Set(kept.map(each => each.id))
    const deps = [...new Set(task.deps)].filter(id => before.has(id))
    const reasons = Object.entries(task.waitReasons ?? {}).filter(([id]) => deps.includes(id))
    const { waitReasons: _reasons, ...rest } = task
    kept.push({ ...rest, deps, ...(reasons.length > 0 && { waitReasons: Object.fromEntries(reasons) }) })
  }
  return kept
}

/** A computer and the agents on it that may take a project's tasks, as Sparky reads them. */
export interface TeamComputer {
  name: string
  version?: string
  online: boolean
  busy: number
  agents: Array<{ name: string; role: string }>
}

/** @returns the computers and their agents, one block each, for a prompt to Sparky. */
export function describeComputers(computers: readonly TeamComputer[]): string {
  return `The computers and their agents, as "name: role":\n${computers.map(computer => `${short(computer.name)}${buildNumber(computer.version) === undefined ? '' : ` ${formatBuildVersion(computer.version)}`} (${computer.online ? 'online' : 'offline'}, ${computer.busy} ${computer.busy === 1 ? 'task' : 'tasks'} running):\n${computer.agents.map(agent => `- ${agent.name}: ${agent.role || 'generalist'}`).join('\n') || '- no agents'}`).join('\n')}`
}

/**
 * The prompt Sparky drafts a plan from.
 * @param input - the project, its business, the board's task names, every computer's agents for that business, and what the person asks to plan.
 * @returns the prompt.
 */
export function planPrompt(input: { project: Project; business: string; board: Array<{ name: string; status: string; code?: string; cycleId?: string }>; pastFinished?: string; computers: TeamComputer[]; brief?: string }): string {
  const { project, business, board, computers } = input
  const brief = input.brief?.trim() ?? ''
  return [
    `You are Sparky, the coordinator. Plan the work for the project "${project.name}" of ${business}.`,
    project.goal === '' ? 'The project has no written goal; infer it from the name.' : `Goal: ${project.goal}`,
    brief === '' ? '' : `The person asks you to plan this, and only this:\n${brief}`,
    input.pastFinished ?? 'Past cycles finished 0 tasks.',
    board.length === 0 ? 'The board is empty.' : `Tasks already on the board:\n${board.map(task => `- ${task.code === undefined ? '' : `${task.code} `}${task.name} (${task.status})`).join('\n')}`,
    describeComputers(computers),
    `Propose up to ${MOST_TASKS - 2} new tasks that ${brief === '' ? 'move the project toward its goal' : 'do what the person asks'} without repeating the board. Give each one to the agent whose role fits best on an online computer that is not too busy; keep the coordinating for yourself. Say what must be true for each to count as done. A task can start after earlier tasks of your list only.`,
    'An agent with the role reviewer gets no task of the plan, since it reviews what the others build.',
    APP_OWNS_GIT,
    'The plan holds no task that publishes or releases anything to a server: the person does that after the merge.',
    'List the repository-relative files where each task starts its changes in files (use [] if unknown). The app adds importing files and related tests from the project folder.',
    'The app orders tasks that share files. In "needs", map an earlier task key to the exact words that say this task needs its result. Quote the person’s request, or the project goal when there is no request. Omit entries for sequence, numbered lists and block order.',
    partSizeLine(project.mergeMaxLines ?? DEFAULT_MERGE_MAX_LINES, project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF),
    'Reply with JSON only, no other text, in this form:',
    '{"tasks":[{"key":"t1","name":"short title","prompt":"what to do and what to hand back","acceptance":"what must be true when it is done","priority":"High","files":["path of each file the task changes"],"needs":{},"agent":"agent name","computer":"computer name"}]}',
  ].filter(part => part !== '').join('\n\n')
}

/**
 * Read Sparky's draft: the first JSON object in the reply, with a `tasks`
 * list, each matched to a computer and an agent by name.
 * @param reply - what Sparky answered.
 * @param roster - the computers and their agents that may take the tasks.
 * @param selfId - this computer, the one tried first for an agent named without a computer.
 * @param notes - collects explanations for any changes made to the draft.
 * @param request - the person's wording for dependencies on another task's result.
 * @param expand - includes related files in each task's scope before comparing them.
 * @returns the plan's tasks.
 */
export function readDraft(reply: string, roster: readonly RosterNode[], selfId: string, notes: string[] = [], request = '', expand = (files: string[]) => files): PlanTask[] {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  let parsed: unknown
  try {
    parsed = start < 0 || end <= start ? undefined : JSON.parse(reply.slice(start, end + 1))
  } catch {
    parsed = undefined
  }
  const items = field(parsed, 'tasks')
  if (!Array.isArray(items)) throw new Error('Sparky\'s plan could not be read. Ask again, or add tasks by hand.')
  const ordered = [...roster].sort((a, b) => (a.nodeId === selfId ? -1 : b.nodeId === selfId ? 1 : 0))
  const tasks = items.slice(0, MOST_TASKS).map((item, index) => {
    const id = randomUUID()
    const computerName = text(field(item, 'computer'), 200)
    const agentName = text(field(item, 'agent'), 120)
    const computer = computerName === '' ? undefined : ordered.find(node => same(node.name, computerName) || same(short(node.name), computerName))
    const found = (computer === undefined ? ordered : [computer]).flatMap(node => node.agents.filter(agent => same(agent.name, agentName)).map(agent => ({ node, agent })))[0]
    const assigned = found !== undefined && same(found.agent.role, 'reviewer')
      ? found.node.agents.find(agent => !same(agent.role, 'reviewer'))
      : found?.agent
    const owner = found?.node ?? computer
    return {
      key: text(field(item, 'key'), 60) || `#${index}`,
      id,
      name: text(field(item, 'name'), 120),
      prompt: text(field(item, 'prompt'), 8000),
      acceptance: text(field(item, 'acceptance'), 4000),
      priority: field(item, 'priority'),
      needs: waitReasons(field(item, 'needs')),
      files: field(item, 'files'),
      ...(owner === undefined ? {} : { ownerNode: owner.nodeId, ownerName: owner.name }),
      ...(assigned === undefined ? {} : { agentId: assigned.id, agentName: assigned.name }),
    }
  })
  const doable = tasks.flatMap(task => {
    const cleaned = { ...task, ...stripGitInstructions(task, notes) }
    const problems = beyondAnAgent(`${cleaned.name}\n${cleaned.prompt}\n${cleaned.acceptance}`).filter(problem => problem.what !== 'git commands')
    if (problems.length === 0) return [cleaned]
    notes.push(`Sparky omitted “${task.name}” because it asked for ${problems.map(problem => problem.what).join(' and ')}.`)
    return []
  })
  const keys = new Map<string, string>(doable.map(task => [task.id, task.key]))
  const needs = new Map<string, Record<string, string>>(doable.map(task => [task.id, task.needs]))
  const kept: PlanTask[] = []
  for (const task of cleanPlanTasks(doable)) {
    const files = expand((task.files ?? []).filter(file => !same(file, 'path of each file the task changes')))
    const overlaps = new Map(fileWaits(files, kept).map(({ id, file }) => [id, file]))
    const reasons = kept.flatMap(parent => {
      const file = overlaps.get(parent.id)
      const quote = needs.get(task.id)?.[keys.get(parent.id)!]
      const why = file !== undefined ? 'both change `' + file + '`.'
        : typeof quote === 'string' && statedWait(quote, request) ? statedWaitReason(quote) : undefined
      return why === undefined ? [] : [[parent.id, 'Waits for ' + parent.name + ': ' + why] as const]
    })
    kept.push({ ...task, files, deps: reasons.map(([id]) => id),
      ...(reasons.length > 0 && { waitReasons: Object.fromEntries(reasons) }) })
  }
  return kept
}

export class Plans extends Service {
  static readonly inject = ['projects', 'oplog', 'nodes', 'work', 'roster', 'orgs', 'db', 'coordinator']

  constructor(ctx: Context) {
    super(ctx, 'plans')
    listenBoard(ctx, 'plans', { plans: true }, 1_000, batch => {
      for (const { projectId } of batch) ctx.emit('plans/changed', projectId, this.get(projectId))
    })
  }

  private pointer(projectId: string): string | undefined {
    const planId = this.ctx.oplog.get(projectScope(projectId), PROJECT, projectId)?.['planId']
    return typeof planId === 'string' && planId !== '' ? planId : undefined
  }

  private read(projectId: string, planId: string): ProjectPlan | undefined {
    const fields = this.ctx.oplog.get(projectScope(projectId), PLAN, planId)
    if (fields === undefined) return undefined
    const state = fields['state']
    const notes = fields['notes']
    return {
      id: planId,
      projectId,
      state: STATES.includes(state as PlanState) ? (state as PlanState) : 'plan_proposed',
      tasks: cleanPlanTasks(Array.isArray(fields['tasks']) ? fields['tasks'] : []),
      ...(Array.isArray(notes) ? { notes: notes.filter((note): note is string => typeof note === 'string') } : {}),
      byName: typeof fields['byName'] === 'string' ? fields['byName'] : 'A computer',
      createdAt: typeof fields['createdAt'] === 'number' ? fields['createdAt'] : 0,
    }
  }

  /**
   * @param projectId - the project.
   * @returns its plan waiting for the person, if there is one.
   */
  get(projectId: string): ProjectPlan | undefined {
    const planId = this.pointer(projectId)
    const plan = planId === undefined ? undefined : this.read(projectId, planId)
    return plan?.state === 'plan_proposed' ? plan : undefined
  }

  private project(projectId: string): Project {
    const project = this.ctx.projects.project(projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    return project
  }

  private plan(projectId: string, planId: string): ProjectPlan {
    const plan = this.read(projectId, planId)
    if (plan === undefined || this.pointer(projectId) !== planId) throw new Error('That plan was replaced or dropped. Look at the current one.')
    return plan
  }

  /**
   * Have this computer's Sparky draft a plan, replacing the one waiting.
   * @param projectId - the project.
   * @param signal - aborts the request.
   * @param asking - who asked for the plan, said to the lead when the request goes to it.
   * @returns the plan.
   */
  async draft(projectId: string, options: { signal?: AbortSignal; forwarded?: boolean; brief?: string; asking?: Asking } = {}): Promise<ProjectPlan> {
    const brief = (options.brief ?? '').trim().slice(0, 4000)
    const project = this.project(projectId)
    // The lead plans: asked here, the request goes to it when this computer can reach it.
    const lead = this.ctx.coordinator.route(projectId, options.forwarded === true)
    if (lead !== undefined) return await this.ctx.nodes.call(lead, 'plans.draft', [projectId, brief], options.asking ?? BY_ITSELF) as ProjectPlan
    this.ctx.coordinator.take(projectId)
    const business = this.ctx.orgs.list().find(org => org.id === project.orgId)?.name ?? 'the business'
    const self = this.ctx.nodes.self()
    const { roster, computers } = this.ctx.coordinator.team(project)
    const allTasks = this.ctx.projects.board(projectId)
    const board = cycleTasks(project, allTasks).map(task => ({ name: task.name, status: task.status, code: task.code }))
    const reply = await this.ctx.work.consult(planPrompt({ project, business, board, computers, brief, pastFinished: pastCycleLine(project, allTasks) }), options.signal)
    const notes: string[] = []
    const tasks = readDraft(reply, roster, self.id, notes, brief || project.goal, taskScope(project.folder))
    const id = randomUUID()
    this.ctx.oplog.write(projectScope(projectId), PLAN, id, { state: 'plan_proposed', tasks, ...(notes.length > 0 ? { notes } : {}), byName: self.name, createdAt: Date.now() })
    this.ctx.oplog.write(projectScope(projectId), PROJECT, projectId, { planId: id, phase: 'planning' })
    return this.read(projectId, id) as ProjectPlan
  }

  /**
   * Change the plan's tasks: the person's, before approving.
   * @returns the plan.
   */
  update(projectId: string, planId: string, tasks: readonly unknown[]): ProjectPlan {
    this.project(projectId)
    const plan = this.plan(projectId, planId)
    if (plan.state !== 'plan_proposed') throw new Error('That plan is already on the board.')
    this.ctx.oplog.write(projectScope(projectId), PLAN, planId, { tasks: cleanPlanTasks(tasks) })
    return this.read(projectId, planId) as ProjectPlan
  }

  /**
   * Turn the plan into the board's tasks. Each plan task becomes the task of
   * the same id, with the same values everywhere, so approving it again here
   * or on another computer adds nothing.
   * @param autoRun - also let each computer start its tasks as they get ready.
   * @returns the plan, now materialized.
   */
  approve(projectId: string, planId: string, autoRun: boolean): ProjectPlan {
    this.project(projectId)
    if (this.ctx.projects.boardColumns(projectId)) throw new Error('Add tasks through this board’s workflow.')
    const plan = this.read(projectId, planId)
    if (plan === undefined) throw new Error('That plan was replaced or dropped. Look at the current one.')
    if (plan.state !== 'materialized') {
      // A plan the person dropped, or that a new draft replaced, is no longer the project's plan: it adds nothing.
      if (this.pointer(projectId) !== planId) throw new Error('That plan was replaced or dropped. Look at the current one.')
      const scope = projectScope(projectId)
      // One step and one value per field, so two computers approving at once write the same thing.
      this.ctx.db.transaction(() => {
        plan.tasks.forEach((task, index) => {
          if (this.ctx.oplog.get(scope, TASK, task.id) !== undefined) return
          const reasons = Object.values(task.waitReasons ?? {}).join('\n')
          this.ctx.oplog.write(scope, TASK, task.id, {
            cycleId: this.ctx.projects.currentCycleId(projectId),
            name: task.name,
            prompt: task.prompt,
            status: 'Backlog',
            priority: task.priority,
            ...(task.acceptance === '' ? {} : { acceptance: task.acceptance }),
            ...(task.files?.length ? { files: task.files } : {}),
            ...(task.deps.length === 0 ? {} : { parents: task.deps }),
            ...(reasons === '' ? {} : { notes: [waitNote(task.id, reasons, plan.createdAt + index)] }),
            ...(task.ownerNode === undefined ? {} : { ownerNode: task.ownerNode, ownerName: task.ownerName ?? 'Another computer' }),
            ...(task.agentId === undefined ? {} : { agentId: task.agentId, agentName: task.agentName ?? 'An agent' }),
            // From the plan, not the clock: the same on every computer that approves it.
            createdAt: plan.createdAt + index,
          })
        })
        this.ctx.oplog.write(scope, PLAN, planId, { state: 'materialized' })
        this.ctx.oplog.write(scope, PROJECT, projectId, { phase: 'working' })
      })
    }
    if (autoRun) this.ctx.projects.setAutoRun(projectId, true)
    return this.read(projectId, planId) as ProjectPlan
  }

  /** Drop the plan waiting; nothing is added. */
  discard(projectId: string, planId: string): void {
    this.project(projectId)
    if (this.pointer(projectId) !== planId) return
    this.ctx.oplog.write(projectScope(projectId), PROJECT, projectId, { planId: null })
  }
}
