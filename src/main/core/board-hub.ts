import { isDeepStrictEqual } from 'node:util'
import type { Task, TaskStatus } from '../../shared/contract'

export const BOARD_CHECK_MS = 10_000
const BOARD_AUDIT_MS = 5 * 60_000
const BOARD_REPAIR_MS = 4 * 60_000

export type BoardFields = Record<string, unknown>
export type BoardRow = { id: string; fields: BoardFields }
export type BoardEntry = BoardRow & { task?: Task }
export type TaskFilter = { status?: TaskStatus; owner?: string; agent?: string }
type BoardRead = { entries: BoardEntry[]; merges: Map<string, BoardFields> }
export type BoardView = { tasks: Task[]; byId: ReadonlyMap<string, Task> }

function oldestFirst(a: Task, b: Task): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)
}

/** Owns one board's store projection. Published arrays and tasks are replaced on change. */
export class BoardHub {
  private readonly entries = new Map<string, BoardEntry>()
  private merges = new Map<string, BoardFields>()
  private readonly indexes = {
    status: new Map<string, Set<Task>>(),
    owner: new Map<string, Set<Task>>(),
    agent: new Map<string, Set<Task>>(),
  }
  private sorted?: Task[]
  private view?: BoardView
  private checkedAt = -Infinity
  private generation = 0
  private currentRevision = 0

  constructor(private readonly read: () => BoardRead, private readonly scopeGeneration: () => number) {
    this.check()
  }

  get revision(): number { return this.currentRevision }

  advance(): void { this.currentRevision += 1 }

  markPatched(): void {
    const generation = this.scopeGeneration()
    // A later patch only covers its own changes; an earlier gap still needs an audit.
    if (generation === this.generation + 1) this.generation = generation
  }

  row(id: string): BoardEntry | undefined { return this.entries.get(id) }

  rows(): IterableIterator<BoardEntry> { return this.entries.values() }

  merge(id: string): BoardFields | undefined { return this.merges.get(id) }

  mergeRows(): Iterable<[string, BoardFields]> { return this.merges }

  setMerge(id: string, fields: BoardFields | undefined): void {
    if (fields === undefined) this.merges.delete(id)
    else this.merges.set(id, fields)
  }

  private index(task: Task, add: boolean): void {
    const keys = { status: task.status, owner: task.ownerNode, agent: task.agentId }
    for (const kind of ['status', 'owner', 'agent'] as const) {
      const key = keys[kind]
      if (key === undefined) continue
      const index = this.indexes[kind]
      const tasks = index.get(key)
      if (add) {
        if (tasks) tasks.add(task)
        else index.set(key, new Set([task]))
      } else if (tasks) {
        tasks.delete(task)
        if (tasks.size === 0) index.delete(key)
      }
    }
  }

  patch(id: string, entry?: BoardEntry): boolean {
    const before = this.entries.get(id)?.task
    const after = entry?.task
    const same = isDeepStrictEqual(before, after)
    if (entry === undefined) this.entries.delete(id)
    else this.entries.set(id, same ? { ...entry, task: before } : entry)
    if (same) return false
    if (before) this.index(before, false)
    if (after) this.index(after, true)
    this.sorted = undefined
    this.view = undefined
    return true
  }

  snapshot(): BoardView {
    if (this.view) return this.view
    const tasks = this.tasks()
    return this.view = { tasks, byId: new Map(tasks.map(task => [task.id, task])) }
  }

  tasks({ status, owner, agent }: TaskFilter = {}): Task[] {
    const filters = { status, owner, agent }
    let selected: Set<Task> | undefined
    for (const kind of ['status', 'owner', 'agent'] as const) {
      const key = filters[kind]
      if (key === undefined) continue
      const candidates = this.indexes[kind].get(key)
      if (candidates === undefined) return []
      if (!selected || candidates.size < selected.size) selected = candidates
    }
    if (selected) return [...selected].filter(task => (status === undefined || task.status === status)
      && (owner === undefined || task.ownerNode === owner) && (agent === undefined || task.agentId === agent)).sort(oldestFirst)
    return this.sorted ??= [...this.entries.values()].flatMap(row => row.task ? [row.task] : []).sort(oldestFirst)
  }

  clear(): void {
    this.entries.clear()
    this.merges.clear()
    for (const index of Object.values(this.indexes)) index.clear()
    this.sorted = undefined
    this.view = undefined
    this.generation = this.scopeGeneration()
    this.advance()
  }

  /** Compare with the store, retaining unchanged task objects and previously published snapshots. */
  check(onDrift?: (id: string, topic: 'tasks' | 'merge-requests') => void): number {
    const now = performance.now()
    const elapsed = now - this.checkedAt
    if (elapsed < BOARD_REPAIR_MS) return 0
    const generation = this.scopeGeneration()
    // A write can bypass the generation counter, so even a clean scope eventually gets a full audit.
    if (elapsed < BOARD_AUDIT_MS && generation === this.generation) return 0
    const initial = this.checkedAt === -Infinity
    this.checkedAt = now
    const { entries, merges } = this.read()
    const absent = new Set(this.entries.keys())
    const drift = new Set<string>()
    const changed = (id: string, topic: 'tasks' | 'merge-requests'): void => {
      drift.add(id)
      if (!initial) onDrift?.(id, topic)
    }
    for (const entry of entries) {
      const before = this.entries.get(entry.id)
      if (this.patch(entry.id, entry) || !isDeepStrictEqual(before?.fields, entry.fields)) changed(entry.id, 'tasks')
      absent.delete(entry.id)
    }
    for (const id of absent) {
      this.patch(id)
      changed(id, 'tasks')
    }
    for (const [id, fields] of merges) {
      if (!isDeepStrictEqual(fields, this.merges.get(id))) changed(id, 'merge-requests')
    }
    for (const id of this.merges.keys()) {
      if (!merges.has(id)) changed(id, 'merge-requests')
    }
    this.merges = merges
    this.generation = generation
    if (initial || drift.size === 0) return 0
    this.advance()
    return drift.size
  }
}
