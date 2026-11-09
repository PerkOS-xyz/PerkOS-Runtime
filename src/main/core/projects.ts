/**
 * The `projects` service: each business's projects and every project's task
 * board, kept in `<dataDir>/projects.json` and `<dataDir>/tasks.json`. A task
 * can be assigned to one of the business's agents, or to Sparky, who works
 * for every business.
 */
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { AccessMode, Project, Task, TaskDraft, TaskPriority, TaskStatus } from '../../shared/contract'
import { field } from './json'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context {
    projects: Projects
  }
  interface Events {
    /** A project was added, edited or deleted. */
    'projects/changed'(projects: Project[]): void
    /** A project's board changed. */
    'tasks/changed'(projectId: string, tasks: Task[]): void
  }
}

export interface ProjectsConfig {
  dataDir: string
}

export const TASK_STATUSES: readonly TaskStatus[] = ['Backlog', 'In progress', 'Review', 'Done']
export const TASK_PRIORITIES: readonly TaskPriority[] = ['High', 'Medium', 'Low']

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

function readProject(value: unknown): Project | undefined {
  const [id, orgId, name, goal] = ['id', 'orgId', 'name', 'goal'].map(key => text(field(value, key)))
  const createdAt = field(value, 'createdAt')
  const updatedAt = field(value, 'updatedAt')
  if (id === undefined || orgId === undefined || name === undefined || typeof createdAt !== 'number') return undefined
  const folder = text(field(value, 'folder'))
  return {
    id,
    orgId,
    name,
    goal: goal ?? '',
    ...(folder === undefined || folder === '' ? {} : { folder }),
    ...(field(value, 'access') === 'full' ? { access: 'full' as const } : {}),
    createdAt,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : createdAt,
  }
}

function readTask(value: unknown): Task | undefined {
  const [id, projectId, name, prompt, agentId, result, error, feedback, branch, worktree] = ['id', 'projectId', 'name', 'prompt', 'agentId', 'result', 'error', 'feedback', 'branch', 'worktree'].map(key => text(field(value, key)))
  const status = field(value, 'status')
  const priority = field(value, 'priority')
  const createdAt = field(value, 'createdAt')
  const updatedAt = field(value, 'updatedAt')
  if (id === undefined || projectId === undefined || name === undefined || typeof createdAt !== 'number') return undefined
  return {
    id,
    projectId,
    name,
    prompt: prompt ?? '',
    status: TASK_STATUSES.includes(status as TaskStatus) ? (status as TaskStatus) : 'Backlog',
    priority: TASK_PRIORITIES.includes(priority as TaskPriority) ? (priority as TaskPriority) : 'Medium',
    ...(agentId === undefined || agentId === '' ? {} : { agentId }),
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error }),
    ...(feedback === undefined ? {} : { feedback }),
    ...(branch === undefined ? {} : { branch }),
    ...(worktree === undefined ? {} : { worktree }),
    createdAt,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : createdAt,
  }
}

/** What a run of the task's agent records. `null` clears a field. */
export type WorkRecord = Partial<{ status: TaskStatus; result: string | null; error: string | null; feedback: string | null; branch: string | null; worktree: string | null }>

function cleanName(name: string, what: string): string {
  const trimmed = name.trim().slice(0, 120)
  if (trimmed === '') throw new Error(`A ${what} needs a name.`)
  return trimmed
}

export class Projects extends Service {
  static readonly inject = ['orgs', 'bots']

  private readonly projectsFile: string
  private readonly tasksFile: string
  private items: Project[]
  private tasks: Task[]

  constructor(ctx: Context, config: ProjectsConfig) {
    super(ctx, 'projects')
    this.projectsFile = join(config.dataDir, 'projects.json')
    this.tasksFile = join(config.dataDir, 'tasks.json')
    const projects = readJson(this.projectsFile, [])
    const tasks = readJson(this.tasksFile, [])
    this.items = Array.isArray(projects) ? projects.map(readProject).filter((project): project is Project => project !== undefined) : []
    this.tasks = Array.isArray(tasks) ? tasks.map(readTask).filter((task): task is Task => task !== undefined) : []
  }

  /** @returns every project in every business, oldest first. */
  list(): Project[] {
    return this.items.map(project => ({ ...project }))
  }

  /**
   * @param draft - the business, a name and an optional goal.
   * @returns the new project.
   */
  create(draft: Pick<Project, 'orgId' | 'name'> & Partial<Pick<Project, 'goal'>>): Project {
    if (!this.ctx.orgs.has(draft.orgId)) throw new Error('That business no longer exists.')
    const now = Date.now()
    const project: Project = { id: randomUUID(), orgId: draft.orgId, name: cleanName(draft.name, 'project'), goal: (draft.goal ?? '').trim().slice(0, 1000), createdAt: now, updatedAt: now }
    this.items.push(project)
    this.saveProjects()
    return { ...project }
  }

  /**
   * Take on a project another computer works on, under the same id, so both
   * computers' work on it shows as one project. It goes into the business of
   * the same name here, or the default one; its folder here is chosen here.
   * A project this computer already has stays as it is.
   * @param shared - the project's id, name and goal, and its business's name.
   * @returns the project here.
   */
  adopt(shared: { id: string; name: string; goal?: string; business?: string }): Project {
    if (!/^[\w-]{1,64}$/.test(shared.id)) throw new Error('Invalid project id.')
    const known = this.items.find(project => project.id === shared.id)
    if (known !== undefined) return { ...known }
    const business = shared.business?.trim().toLowerCase()
    const org = this.ctx.orgs.list().find(item => business !== undefined && item.name.trim().toLowerCase() === business) ?? this.ctx.orgs.defaultOrg()
    const now = Date.now()
    const project: Project = { id: shared.id, orgId: org.id, name: cleanName(shared.name, 'project'), goal: (shared.goal ?? '').trim().slice(0, 1000), createdAt: now, updatedAt: now }
    this.items.push(project)
    this.saveProjects()
    return { ...project }
  }

  /**
   * @param id - the project.
   * @param patch - a new name or goal.
   * @returns the updated project.
   */
  update(id: string, patch: Partial<Pick<Project, 'name' | 'goal'>>): Project {
    const index = this.items.findIndex(project => project.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That project no longer exists.')
    const next: Project = {
      ...current,
      ...(patch.name === undefined ? {} : { name: cleanName(patch.name, 'project') }),
      ...(patch.goal === undefined ? {} : { goal: patch.goal.trim().slice(0, 1000) }),
      updatedAt: Date.now(),
    }
    this.items[index] = next
    this.saveProjects()
    return { ...next }
  }

  /**
   * Let the project's agents work in a folder, or only talk again.
   * @param id - the project.
   * @param folder - an absolute path to an existing folder, or undefined.
   * @returns the updated project.
   */
  setFolder(id: string, folder: string | undefined): Project {
    if (folder !== undefined && (!isAbsolute(folder) || statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true)) throw new Error('That folder does not exist.')
    return this.change(id, current => {
      const { folder: _old, ...rest } = current
      return folder === undefined ? rest : { ...rest, folder }
    })
  }

  /**
   * @param id - the project.
   * @param access - how far its agents may reach in its folder.
   * @returns the updated project.
   */
  setAccess(id: string, access: AccessMode): Project {
    return this.change(id, current => {
      const { access: _old, ...rest } = current
      return access === 'full' ? { ...rest, access: 'full' } : rest
    })
  }

  private change(id: string, edit: (current: Project) => Project): Project {
    const index = this.items.findIndex(project => project.id === id)
    const current = this.items[index]
    if (current === undefined) throw new Error('That project no longer exists.')
    const next = { ...edit(current), updatedAt: Date.now() }
    this.items[index] = next
    this.saveProjects()
    return { ...next }
  }

  /** @param id - the project to delete, with its whole board. */
  remove(id: string): void {
    this.items = this.items.filter(project => project.id !== id)
    this.tasks = this.tasks.filter(task => task.projectId !== id)
    this.saveProjects()
    this.saveTasks(id)
  }

  /**
   * @param projectId - the project.
   * @returns its board, oldest first.
   */
  board(projectId: string): Task[] {
    return this.tasks.filter(task => task.projectId === projectId).map(task => ({ ...task }))
  }

  /**
   * @param draft - the project, a name, and optionally what to do, a column, a priority and an agent.
   * @returns the new task.
   */
  createTask(draft: TaskDraft): Task {
    const project = this.items.find(item => item.id === draft.projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    const now = Date.now()
    const task: Task = {
      id: randomUUID(),
      projectId: project.id,
      name: cleanName(draft.name, 'task'),
      prompt: (draft.prompt ?? '').trim().slice(0, 8000),
      status: draft.status ?? 'Backlog',
      priority: draft.priority ?? 'Medium',
      ...this.assignee(project, draft.agentId),
      createdAt: now,
      updatedAt: now,
    }
    this.tasks.push(task)
    this.saveTasks(project.id)
    return { ...task }
  }

  /**
   * @param id - the task.
   * @param patch - fields to change; an empty `agentId` unassigns it.
   * @returns the updated task.
   */
  updateTask(id: string, patch: Partial<Omit<TaskDraft, 'projectId'>>): Task {
    const index = this.tasks.findIndex(task => task.id === id)
    const current = this.tasks[index]
    if (current === undefined) throw new Error('That task no longer exists.')
    const project = this.items.find(item => item.id === current.projectId)
    if (project === undefined) throw new Error('That project no longer exists.')
    const { agentId: _previous, ...rest } = current
    const next: Task = {
      ...(patch.agentId === undefined ? current : rest),
      ...(patch.name === undefined ? {} : { name: cleanName(patch.name, 'task') }),
      ...(patch.prompt === undefined ? {} : { prompt: patch.prompt.trim().slice(0, 8000) }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.priority === undefined ? {} : { priority: patch.priority }),
      ...(patch.agentId === undefined ? {} : this.assignee(project, patch.agentId)),
      updatedAt: Date.now(),
    }
    this.tasks[index] = next
    this.saveTasks(project.id)
    return { ...next }
  }

  /**
   * @param id - a task id.
   * @returns the task, or undefined.
   */
  task(id: string): Task | undefined {
    const task = this.tasks.find(item => item.id === id)
    return task === undefined ? undefined : { ...task }
  }

  /**
   * @param id - a project id.
   * @returns the project, or undefined.
   */
  project(id: string): Project | undefined {
    const project = this.items.find(item => item.id === id)
    return project === undefined ? undefined : { ...project }
  }

  /**
   * Record what a run of the task's agent produced. Only the work service calls this.
   * @param id - the task.
   * @param record - the new column, result, error or note.
   * @returns the updated task.
   */
  record(id: string, record: WorkRecord): Task {
    const index = this.tasks.findIndex(task => task.id === id)
    const current = this.tasks[index]
    if (current === undefined) throw new Error('That task no longer exists.')
    const next: Task = { ...current, ...(record.status === undefined ? {} : { status: record.status }), updatedAt: Date.now() }
    for (const key of ['result', 'error', 'feedback', 'branch', 'worktree'] as const) {
      const value = record[key]
      if (value === null) delete next[key]
      else if (value !== undefined) next[key] = value.slice(0, 40_000)
    }
    this.tasks[index] = next
    this.saveTasks(current.projectId)
    return { ...next }
  }

  /** @param id - the task to delete. */
  removeTask(id: string): void {
    const task = this.tasks.find(item => item.id === id)
    if (task === undefined) return
    this.tasks = this.tasks.filter(item => item.id !== id)
    this.saveTasks(task.projectId)
  }

  /** Only an agent of the project's business, or one who works for every business, can take its tasks. */
  private assignee(project: Project, agentId: string | undefined): { agentId?: string } {
    if (agentId === undefined || agentId === '') return {}
    const agent = this.ctx.bots.get(agentId)
    if (agent === undefined) throw new Error('That agent no longer exists.')
    if (agent.orgId !== undefined && agent.orgId !== project.orgId) throw new Error(`${agent.name} works for another business.`)
    return { agentId }
  }

  private saveProjects(): void {
    writeJson(this.projectsFile, this.items)
    this.ctx.emit('projects/changed', this.list())
  }

  private saveTasks(projectId: string): void {
    writeJson(this.tasksFile, this.tasks)
    this.ctx.emit('tasks/changed', projectId, this.board(projectId))
  }
}
