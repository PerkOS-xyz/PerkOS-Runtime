import { incomingActivity, isBuilderWait, type Activity } from '../../../shared/activity'
import type { CoreEvent } from '../../../shared/contract'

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
