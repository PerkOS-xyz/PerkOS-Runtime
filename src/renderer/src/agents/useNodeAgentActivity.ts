import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { HomeSummary, LiveTurnView, NodeView, WorkState } from '../../../shared/contract'
import type { AgentActivity } from './agentActivity'
import { watchVisiblePolling } from '../visible-polling'
import { BOARD_POLL_MS } from '../work/activity-store'

type Connection = Pick<NodeView, 'linkedAt' | 'lastSeenAt'>

interface NodeActivitySnapshot {
  connection: Connection
  activity: AgentActivity
}

interface ActivityRead {
  connection: Connection
  startedAt: number
  stale: boolean
}

function sameConnection(current: NodeView | undefined, previous: Connection): boolean {
  return current?.state === 'online' && current.linkedAt === previous.linkedAt && current.lastSeenAt === previous.lastSeenAt
}

/** Read linked activity only while the Agents or Nodes page is visible. */
export function useNodeAgentActivity(nodes: NodeView[], enabled: boolean): Record<string, AgentActivity> {
  const [snapshots, setSnapshots] = useState<Record<string, NodeActivitySnapshot>>({})
  const visible = useRef(false)
  const lastReads = useRef(new Map<string, ActivityRead>())
  const pending = useRef(new Map<string, ActivityRead>())
  const save = useEffectEvent((id: string, { connection, stale }: ActivityRead, activity: AgentActivity) => {
    if (!enabled || !visible.current || stale || !sameConnection(nodes.find(node => node.id === id), connection)) return
    setSnapshots(current => ({ ...current, [id]: { connection, activity } }))
  })
  const refresh = useEffectEvent(() => {
    if (!enabled || !visible.current) return
    const now = Date.now()
    for (const node of nodes) {
      const { id, state, linkedAt, lastSeenAt } = node
      const last = lastReads.current.get(id)
      if (state !== 'online' || pending.current.has(id)) continue
      if (last !== undefined && sameConnection(node, last.connection) && now - last.startedAt < BOARD_POLL_MS) continue
      const read: ActivityRead = { connection: { linkedAt, lastSeenAt }, startedAt: now, stale: false }
      lastReads.current.set(id, read)
      pending.current.set(id, read)
      void Promise.allSettled([
        window.perkos.nodes.call<HomeSummary>(id, 'home.summary'),
        window.perkos.nodes.call<WorkState[]>(id, 'tasks.work'),
        window.perkos.nodes.call<LiveTurnView[]>(id, 'chats.live'),
      ]).then(([summary, work, chats]) => {
        if (summary.status !== 'fulfilled' || work.status !== 'fulfilled') return
        const live = new Set(chats.status === 'fulfilled' ? chats.value.map(turn => turn.botId) : [])
        save(id, read, { loads: summary.value.agents, work: work.value, live })
      }).catch(() => undefined).finally(() => {
        pending.current.delete(id)
        // Reopening or reconnecting can request a fresh read after this one settles.
        if (!lastReads.current.has(id)) refresh()
      })
    }
  })
  const reconcile = useEffectEvent(() => {
    const byId = new Map(nodes.map(node => [node.id, node]))
    for (const [id, read] of lastReads.current) {
      if (!sameConnection(byId.get(id), read.connection)) lastReads.current.delete(id)
    }
    for (const [id, read] of pending.current) {
      if (!sameConnection(byId.get(id), read.connection)) read.stale = true
    }
    const live = ([id, snapshot]: [string, NodeActivitySnapshot]) => sameConnection(byId.get(id), snapshot.connection)
    if (Object.entries(snapshots).some(entry => !live(entry))) {
      setSnapshots(current => Object.fromEntries(Object.entries(current).filter(live)))
    }
    refresh()
  })
  useEffect(() => {
    if (!enabled) return
    let resume = false
    return watchVisiblePolling(() => {
      visible.current = true
      if (resume) lastReads.current.clear()
      refresh()
      const timer = setInterval(refresh, BOARD_POLL_MS)
      return () => {
        visible.current = false
        clearInterval(timer)
      }
    }, () => { resume = true })
  }, [enabled])
  useEffect(() => { reconcile() }, [nodes])
  const current: Record<string, AgentActivity> = {}
  for (const node of nodes) {
    const snapshot = snapshots[node.id]
    if (snapshot !== undefined && sameConnection(node, snapshot.connection)) current[node.id] = snapshot.activity
  }
  return current
}
