import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { HomeSummary, LiveTurnView, NodeView, WorkState } from '../../../shared/contract'
import type { AgentActivity } from './agentActivity'
import { BOARD_POLL_MS } from '../work/activity-store'

interface NodeActivitySnapshot {
  lastSeenAt: NodeView['lastSeenAt']
  activity: AgentActivity
}

/** Read each linked computer's activity while the Agents or Nodes page is open. */
export function useNodeAgentActivity(nodes: NodeView[], enabled: boolean): Record<string, AgentActivity> {
  const [snapshots, setSnapshots] = useState<Record<string, NodeActivitySnapshot>>({})
  const requestedAt = useRef(new Map<string, number>())
  const pending = useRef(new Set<string>())
  const refresh = useEffectEvent(() => {
    if (!enabled) return
    const now = Date.now()
    for (const { id, state, lastSeenAt } of nodes) {
      if (state !== 'online' || pending.current.has(id) || now - (requestedAt.current.get(id) ?? -Infinity) < BOARD_POLL_MS) continue
      requestedAt.current.set(id, now)
      pending.current.add(id)
      void Promise.all([
        window.perkos.nodes.call<HomeSummary>(id, 'home.summary'),
        window.perkos.nodes.call<WorkState[]>(id, 'tasks.work'),
        window.perkos.nodes.call<LiveTurnView[]>(id, 'chats.live').catch(() => []),
      ]).then(([summary, work, turns]) => {
        const activity = { loads: summary.agents, work, live: new Set(turns.map(turn => turn.botId)) }
        setSnapshots(current => ({ ...current, [id]: { lastSeenAt, activity } }))
      }).catch(() => undefined).finally(() => pending.current.delete(id))
    }
  })
  useEffect(() => {
    refresh()
  }, [enabled, nodes])
  useEffect(() => {
    if (!enabled) return
    const timer = setInterval(refresh, BOARD_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled])
  const current: Record<string, AgentActivity> = {}
  for (const node of nodes) {
    const snapshot = snapshots[node.id]
    if (node.state === 'online' && snapshot !== undefined && snapshot.lastSeenAt === node.lastSeenAt) current[node.id] = snapshot.activity
  }
  return current
}
