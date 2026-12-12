import { incomingActivity, isBuilderWait, type Activity } from '../../../shared/activity'
import { applyBoardEvent, BOARD_VERSION, type BoardDelta, type BoardSnapshot } from '../../../shared/board-events'
import type { CoreEvent, Task } from '../../../shared/contract'
import { KeyedStore, sameSnapshot } from '../snapshots'

type BoardEvent = BoardSnapshot | BoardDelta
type BoardEntry = { pending: BoardEvent[]; loading?: Promise<void> }
type BoardSource = { online: boolean; listed: Set<string>; boards: Map<string, BoardEntry> }
type ProjectSource = { online: boolean; projects: string[] }

const boardKey = (projectId: string, nodeId?: string): string => JSON.stringify([nodeId, projectId])
const boardSource = (online: boolean): BoardSource => ({ online, listed: new Set(), boards: new Map() })
export const BOARD_POLL_MS = 10_000

function retainTasks(previous: Task[], next: Task[]): Task[] {
  const byId = new Map(previous.map(task => [task.id, task]))
  return next.map(task => {
    const before = byId.get(task.id)
    return before !== undefined && sameSnapshot(before, task) ? before : task
  })
}

function advanceBoard(board: BoardSnapshot, event: BoardEvent): BoardSnapshot | undefined {
  if (event.revision === undefined) {
    // Older hosts publish unversioned full boards.
    return event.type === 'tasks' && board.revision === undefined
      ? { ...event, tasks: retainTasks(board.tasks, event.tasks) } : board
  }
  if (board.epoch !== event.epoch) return undefined
  if (board.revision !== undefined && event.revision <= board.revision) return board
  if (event.type === 'tasks/delta') return applyBoardEvent(board, event)
  if (board.revision === undefined) return undefined

  // Scoped links and paired devices can send full frames. Diff their authorized view against
  // the cached revision so even these frames enter the store as a board change.
  const delta: BoardDelta = {
    type: 'tasks/delta', version: BOARD_VERSION, projectId: event.projectId, epoch: event.epoch,
    baseRevision: board.revision, revision: event.revision, added: [], removed: [], changed: [],
  }
  const previous = new Map(board.tasks.map(task => [task.id, task]))
  for (const task of event.tasks) {
    const before = previous.get(task.id)
    if (before === undefined) delta.added.push(task)
    else if (!sameSnapshot(before, task)) {
      const unset = (Object.keys(before) as Array<keyof Task>).filter(key => !Object.hasOwn(task, key))
      delta.changed.push({ id: task.id, fields: task, unset })
    }
    previous.delete(task.id)
  }
  delta.removed = [...previous.keys()]
  return applyBoardEvent(board, delta)
}

/** One store per window. Revisions are independent for each computer's copy of a project. */
export class BoardStore {
  private readonly snapshots = new KeyedStore<BoardSnapshot>()
  private readonly currentLocalTasks = new KeyedStore<Task[]>()
  private readonly taskIndexes = new WeakMap<Task[], Map<string, Task>>()
  private readonly taskListeners = new Map<string, Map<string, Set<() => void>>>()
  private readonly sources = new Map<string | undefined, BoardSource>()
  private readonly listeners = new Set<(projectId: string, nodeId?: string) => void>()

  constructor(private readonly readSnapshot: (projectId: string, nodeId?: string) => Promise<BoardSnapshot>) {}

  get(projectId: string, nodeId?: string): BoardSnapshot | undefined {
    return this.snapshots.get(boardKey(projectId, nodeId))
  }

  /** Home can fall back to its summary while the local stream has a gap. */
  getCurrentLocalTasks(projectId: string): Task[] | undefined {
    return this.currentLocalTasks.get(projectId)
  }

  subscribeCurrentLocalTasks(projectId: string, listener: () => void): () => void {
    return this.currentLocalTasks.subscribe(projectId, listener)
  }

  subscribe(projectId: string, listener: () => void, nodeId?: string): () => void {
    return this.snapshots.subscribe(boardKey(projectId, nodeId), listener)
  }

  getTask(projectId: string, taskId: string, nodeId?: string): Task | undefined {
    return this.taskIndex(this.get(projectId, nodeId)?.tasks)?.get(taskId)
  }

  private taskIndex(tasks: Task[] | undefined): Map<string, Task> | undefined {
    if (tasks === undefined) return undefined
    let index = this.taskIndexes.get(tasks)
    if (index === undefined) {
      index = new Map(tasks.map(task => [task.id, task]))
      this.taskIndexes.set(tasks, index)
    }
    return index
  }

  subscribeTask(projectId: string, taskId: string, listener: () => void, nodeId?: string): () => void {
    const key = boardKey(projectId, nodeId)
    const tasks = this.taskListeners.get(key) ?? new Map<string, Set<() => void>>()
    const listeners = tasks.get(taskId) ?? new Set<() => void>()
    listeners.add(listener)
    tasks.set(taskId, listeners)
    this.taskListeners.set(key, tasks)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) tasks.delete(taskId)
      if (tasks.size === 0) this.taskListeners.delete(key)
    }
  }

  subscribeBoards(listener: (projectId: string, nodeId?: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The caller discovers the project through a permission-filtered list. */
  async ensure(projectId: string, nodeId?: string): Promise<BoardSnapshot | undefined> {
    const source = this.sources.get(nodeId) ?? boardSource(true)
    this.sources.set(nodeId, source)
    if (!source.online) return undefined
    const entry = source.boards.get(projectId) ?? { pending: [] }
    source.boards.set(projectId, entry)
    const cached = this.get(projectId, nodeId)
    if (cached !== undefined && entry.pending.length === 0 && entry.loading === undefined) return cached
    await this.load(source, entry, projectId, nodeId)
    if (this.sources.get(nodeId) === source && source.boards.get(projectId) === entry && entry.pending.length === 0) {
      return this.get(projectId, nodeId)
    }
  }

  setLocalProjects(projects: string[]): void {
    this.setProjects({ projects, online: true })
  }

  setLinkedProjects(linked: ReadonlyMap<string, ProjectSource>): void {
    for (const nodeId of this.sources.keys()) {
      if (nodeId !== undefined && !linked.has(nodeId)) this.forgetNode(nodeId)
    }
    for (const [nodeId, projects] of linked) this.setProjects(projects, nodeId)
  }

  handle(event: CoreEvent): void {
    if (event.type === 'node/reset') {
      if (event.sharingChanged) this.forgetNode(event.nodeId)
      else {
        // A reset can skip changes while the stream reconnects.
        const source = this.sources.get(event.nodeId)
        if (source?.online) for (const [id, entry] of source.boards) void this.load(source, entry, id, event.nodeId)
      }
    }
    const nodeId = event.type === 'node/event' ? event.nodeId : undefined
    const update = event.type === 'node/event' ? event.event : event
    if (update.type !== 'tasks' && update.type !== 'tasks/delta') return
    const source = this.sources.get(nodeId)
    const entry = source?.boards.get(update.projectId)
    if (source === undefined || entry === undefined) return
    const board = this.get(update.projectId, nodeId)
    if (!entry.loading && entry.pending.length === 0 && board !== undefined) {
      const next = advanceBoard(board, update)
      if (next !== undefined) {
        this.publish(next, nodeId)
        return
      }
    }
    entry.pending.push(update)
    if (nodeId === undefined) this.currentLocalTasks.set(update.projectId, undefined)
    if (source.online) void this.load(source, entry, update.projectId, nodeId)
  }

  private setProjects({ projects, online }: ProjectSource, nodeId?: string): void {
    const source = this.sources.get(nodeId) ?? boardSource(false)
    this.sources.set(nodeId, source)
    const reconnected = online && !source.online
    source.online = online
    const visible = new Set(projects)
    // A project discovered on demand can arrive before the overview includes it.
    for (const id of source.listed) {
      if (visible.has(id)) continue
      source.boards.delete(id)
      this.remove(id, nodeId)
    }
    source.listed = visible
    for (const id of visible) {
      let entry = source.boards.get(id)
      if (entry === undefined) {
        entry = { pending: [] }
        source.boards.set(id, entry)
        if (online) void this.load(source, entry, id, nodeId)
      } else if (reconnected && (this.get(id, nodeId) === undefined || entry.pending.length > 0)) {
        void this.load(source, entry, id, nodeId)
      }
    }
  }

  private forgetNode(nodeId: string): void {
    const source = this.sources.get(nodeId)
    if (source === undefined) return
    this.sources.delete(nodeId)
    for (const id of source.boards.keys()) this.remove(id, nodeId)
  }

  private remove(projectId: string, nodeId?: string): void {
    const key = boardKey(projectId, nodeId)
    const before = this.snapshots.get(key)
    if (before === undefined) return
    this.snapshots.set(key, undefined)
    if (nodeId === undefined) this.currentLocalTasks.set(projectId, undefined)
    this.notifyTasks(key, before.tasks, undefined)
    for (const listener of this.listeners) listener(projectId, nodeId)
  }

  private load(source: BoardSource, entry: BoardEntry, projectId: string, nodeId?: string): Promise<void> {
    return entry.loading ??= this.read(source, entry, projectId, nodeId)
  }

  private async read(source: BoardSource, entry: BoardEntry, projectId: string, nodeId?: string): Promise<void> {
    const through = entry.pending.at(-1)
    const current = () => this.sources.get(nodeId) === source && source.boards.get(projectId) === entry
    try {
      // Silent: a change or reconnection can retry an unavailable host while the last board stays visible.
      const snapshot = await this.readSnapshot(projectId, nodeId).catch(() => undefined)
      if (!current() || snapshot?.projectId !== projectId) return
      const before = this.get(projectId, nodeId)
      let board = before?.epoch === snapshot.epoch && before?.revision !== undefined
        && (snapshot.revision ?? -1) <= before.revision ? before : snapshot
      if (board !== before && before !== undefined) board = { ...board, tasks: retainTasks(before.tasks, board.tasks) }

      // A reply can arrive after more changes or span a restart. Replay only from its epoch onwards.
      const matching = entry.pending.findIndex(event => event.epoch === board.epoch)
      if (matching > 0) entry.pending = entry.pending.slice(matching)
      else if (matching < 0 && before !== undefined && before.epoch !== board.epoch) {
        entry.pending = entry.pending.filter(event => event.epoch !== before.epoch)
      }
      let applied = 0
      for (const event of entry.pending) {
        const next = advanceBoard(board, event)
        if (next === undefined) break
        board = next
        applied++
      }
      entry.pending = entry.pending.slice(applied)
      this.publish(board, nodeId, entry.pending.length === 0)
    } finally {
      entry.loading = undefined
      const newest = entry.pending.at(-1)
      // An additional gap observed during the call may be newer than the reply.
      if (current() && source.online && newest !== undefined && newest !== through) {
        void this.load(source, entry, projectId, nodeId)
      }
    }
  }

  private publish(board: BoardSnapshot, nodeId?: string, current = true): void {
    const key = boardKey(board.projectId, nodeId)
    const tasks = this.snapshots.get(key)?.tasks
    if (tasks !== board.tasks && tasks?.length === board.tasks.length && tasks.every((task, index) => task === board.tasks[index])) {
      board = { ...board, tasks }
    }
    this.snapshots.set(key, board)
    if (nodeId === undefined) this.currentLocalTasks.set(board.projectId, current ? board.tasks : undefined)
    if (tasks === board.tasks) return
    this.notifyTasks(key, tasks, board.tasks)
    for (const listener of this.listeners) listener(board.projectId, nodeId)
  }

  private notifyTasks(key: string, before: Task[] | undefined, after: Task[] | undefined): void {
    const listeners = this.taskListeners.get(key)
    if (listeners === undefined) return
    const previous = this.taskIndex(before)
    const next = this.taskIndex(after)
    for (const [id, subscribers] of listeners) {
      if (previous?.get(id) !== next?.get(id)) for (const subscriber of subscribers) subscriber()
    }
  }
}

/** Small external store: only subscribers to the changed task are notified. */
export class ActivityStore {
  private entries = new Map<string, Activity>()
  private listeners = new Map<string, Set<() => void>>()
  private links = new Map<string, boolean>()
  private owners = new Map<string, string>()
  get = (id: string): Activity | undefined => this.entries.get(id)
  online(node: string, fallback: boolean): boolean { return this.links.get(node) ?? fallback }
  subscribe(id: string, listener: () => void): () => void {
    const set = this.listeners.get(id) ?? new Set()
    set.add(listener); this.listeners.set(id, set)
    return () => { set.delete(listener); if (set.size === 0) this.listeners.delete(id) }
  }
  private notify(id: string): void { for (const listener of this.listeners.get(id) ?? []) listener() }
  handle(event: CoreEvent): void {
    if (event.type === 'node/reset' && event.sharingChanged) {
      for (const [id, node] of this.owners) if (node === event.nodeId) this.clear(id)
    }
    if (event.type === 'node/event') {
      const e = event.event
      if (e.type === 'activity/link') {
        this.links.set(event.nodeId, e.online)
        for (const [id, node] of this.owners) if (node === event.nodeId) this.notify(id)
      }
      if (e.type !== 'activity') return
      if (!this.links.has(event.nodeId)) this.links.set(event.nodeId, true)
      this.owners.set(e.taskId, event.nodeId)
      const before = this.entries.get(e.taskId)
      const next = incomingActivity(before, e.text, e.at ?? NaN)
      if (next === undefined) { this.entries.delete(e.taskId); this.owners.delete(e.taskId) }
      else this.entries.set(e.taskId, next)
      // A heartbeat refreshes age without rendering the whole app or unchanged text.
      if (before?.text !== next?.text || (before === undefined) !== (next === undefined)) this.notify(e.taskId)
    }
    if (event.type === 'tasks') this.clearStopped(event.tasks)
    if (event.type === 'tasks/delta') {
      this.clearStopped(event.added)
      for (const id of event.removed) this.clear(id)
      for (const { id, fields, unset } of event.changed) {
        if ((fields.status !== undefined && fields.status !== 'In progress')
          || (fields.dispatchState !== undefined && !this.keepActivity(id, fields.dispatchState))
          || unset.includes('dispatchState')) this.clear(id)
      }
    }
  }

  private clearStopped(tasks: Extract<CoreEvent, { type: 'tasks' }>['tasks']): void {
    for (const task of tasks) if (task.status !== 'In progress' || !this.keepActivity(task.id, task.dispatchState)) this.clear(task.id)
  }

  private keepActivity(id: string, state: string | undefined): boolean {
    return state === 'working' || (state === 'queued' && isBuilderWait(this.entries.get(id)?.text))
  }

  private clear(id: string): void {
    const had = this.entries.delete(id)
    this.owners.delete(id)
    if (had) this.notify(id)
  }
}
export const activityStore = new ActivityStore()
