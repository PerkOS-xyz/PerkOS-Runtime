import type { Context } from '@deepseek-ai/cordis'
import { countBoardQueue, timeBoardListener } from './perf'

export type BoardTopic = 'tasks' | 'reviews' | 'messages' | 'merge-requests' | 'computers' | 'plans'
export type BoardChange = {
  topic: BoardTopic
  /** Omitted for an invalidation of the entire topic. */
  id?: string
  /** Omitted when the changed fields are unknown. */
  fields?: readonly string[]
}
export type BoardNotice = {
  /** Empty for computer changes shared across projects. */
  projectId: string
  revision: number
  changes: readonly BoardChange[]
}
type Topics = Partial<Record<BoardTopic, true | readonly string[]>>
type Batch = readonly BoardNotice[]
type Pending = { revision: number; changes: Map<BoardTopic, Map<string | undefined, BoardChange>> }

declare module '@deepseek-ai/cordis' {
  interface Events {
    'board/changed'(notice: BoardNotice): void
  }
}

type Dispatcher = { listeners: Set<(notice: BoardNotice) => void>; stop: () => void }
const dispatchers = new WeakMap<Context, Dispatcher>()

/** Deliver one batch at a time, with at least intervalMs between starts. readyAt can honor a service's existing cooldown. */
export function listenBoard(ctx: Context, name: string, topics: Topics, intervalMs: number,
  run: (batch: Batch) => void | Promise<void>, readyAt?: () => number): () => void {
  const root = ctx.root ?? ctx
  let dispatcher = dispatchers.get(root)
  if (dispatcher === undefined) {
    const listeners: Dispatcher['listeners'] = new Set()
    const stop = root.on('board/changed', notice => {
      for (const topic of new Set(notice.changes.map(change => change.topic))) countBoardQueue(topic, '', 1)
      for (const accept of listeners) accept(notice)
    })
    dispatcher = { listeners, stop }
    dispatchers.set(root, dispatcher)
  }

  let pending = new Map<string, Pending>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = false
  let disposed = false
  let nextStart = -Infinity
  const earliest = (): number => Math.max(nextStart, readyAt?.() ?? -Infinity)
  const schedule = (): void => {
    if (disposed || active || timer !== undefined || pending.size === 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (earliest() > Date.now()) { schedule(); return }
      const delivered = new Set<BoardTopic>()
      const batch = Array.from(pending, ([projectId, { revision, changes }]) => ({
        projectId, revision, changes: Array.from(changes, ([topic, entries]) => {
          delivered.add(topic)
          return [...entries.values()]
        }).flat(),
      }))
      pending = new Map()
      active = true
      nextStart = Date.now() + intervalMs
      for (const topic of delivered) countBoardQueue(topic, name, 0, 1)
      const invoke = async (): Promise<void> => {
        try {
          const result = timeBoardListener(() => run(batch), ms => {
            // Attribute the time once, shared among the topics in the batch.
            for (const topic of delivered) countBoardQueue(topic, name, 0, 0, ms / delivered.size)
          })
          if (result !== undefined) await result
        } catch (error) {
          ctx.get('log')?.error('io.step', `Board listener ${name}`, error)
        } finally {
          active = false
          schedule()
        }
      }
      void invoke()
    }, Math.max(0, earliest() - Date.now()))
    timer.unref?.()
  }
  const accept = ({ projectId, revision, changes }: BoardNotice): void => {
    const matched = new Set<BoardTopic>()
    for (const change of changes) {
      const { topic, id, fields } = change
      const filter = topics[topic]
      if (filter === undefined || (filter !== true && fields !== undefined
        && !fields.some(field => field === 'deleted' || filter.includes(field)))) continue
      let project = pending.get(projectId)
      if (project === undefined) {
        project = { revision, changes: new Map() }
        pending.set(projectId, project)
      }
      project.revision = Math.max(project.revision, revision)
      let entries = project.changes.get(topic)
      if (entries === undefined) project.changes.set(topic, entries = new Map())
      if (id === undefined) entries.clear()
      entries.set(id, change)
      matched.add(topic)
    }
    for (const topic of matched) countBoardQueue(topic, name, 1)
    schedule()
  }
  dispatcher.listeners.add(accept)
  const stop = (): void => {
    if (disposed) return
    disposed = true
    clearTimeout(timer)
    pending.clear()
    dispatcher.listeners.delete(accept)
    if (dispatcher.listeners.size === 0) {
      dispatcher.stop()
      dispatchers.delete(root)
    }
  }
  ctx.effect?.(() => stop)
  return stop
}
