import { useCallback, useEffect, useRef, useState } from 'react'
import type { Bot, CoreEvent, NodeView, RuntimeStatus } from '../../../shared/contract'

/** What shows of one linked computer: its agents and models, live while it is online and as last saved while it is not. */
export interface NodeTeam {
  bots: Bot[]
  runtimes: RuntimeStatus[]
}

/**
 * The linked computers, each with its agents and models, kept current from
 * their events and reloaded whenever one comes back online.
 * @returns the computers and each one's team, by computer id.
 */
export function useNodes() {
  const [nodes, setNodes] = useState<NodeView[]>([])
  const [teams, setTeams] = useState<Record<string, NodeTeam>>({})
  const online = useRef(new Map<string, boolean>())

  const loadTeam = useCallback((nodeId: string): void => {
    void Promise.all([
      window.perkos.nodes.call<Bot[]>(nodeId, 'bots.list').catch(() => undefined),
      window.perkos.nodes.call<RuntimeStatus[]>(nodeId, 'runtimes.list').catch(() => undefined),
    ]).then(([bots, runtimes]) => setTeams(current => ({
      ...current,
      [nodeId]: { bots: bots ?? current[nodeId]?.bots ?? [], runtimes: runtimes ?? current[nodeId]?.runtimes ?? [] },
    })))
  }, [])

  useEffect(() => {
    const take = (list: NodeView[]): void => {
      setNodes(list)
      for (const node of list) {
        const was = online.current.get(node.id)
        const now = node.state === 'online'
        online.current.set(node.id, now)
        // New here, or just back online: read its team again.
        if (was === undefined || (now && !was)) loadTeam(node.id)
      }
    }
    void window.perkos.nodes.list().then(take).catch(() => undefined)
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'nodes') take(event.nodes)
      else if (event.type === 'node/reset') {
        loadTeam(event.nodeId)
        void window.perkos.nodes.list().then(take).catch(() => undefined)
      }
      else if (event.type === 'node/event') {
        const inner = event.event
        if (inner.type === 'computer') {
          setNodes(current => current.map(node => {
            if (node.id !== event.nodeId) return node
            // Version reports are snapshots: discard update status left by the old process.
            const { version, updatesSupported, keepLatest, updateEvenWhenBusy, updateDraining, updatePending, updatingTo, updateError, ...identity } = node
            return { ...identity, ...inner.computer }
          }))
        }
        else if (inner.type === 'bots') setTeams(current => ({ ...current, [event.nodeId]: { bots: inner.bots, runtimes: current[event.nodeId]?.runtimes ?? [] } }))
        else if (inner.type === 'runtimes') setTeams(current => ({ ...current, [event.nodeId]: { bots: current[event.nodeId]?.bots ?? [], runtimes: inner.runtimes } }))
      }
    })
  }, [loadTeam])

  const updateBot = (nodeId: string, previous: Bot, bot: Bot): void => {
    setTeams(current => {
      const team = current[nodeId]
      if (team === undefined || !team.bots.includes(previous)) return current
      return { ...current, [nodeId]: { ...team, bots: team.bots.map(item => item === previous ? bot : item) } }
    })
  }

  return { nodes, teams, updateBot }
}

/**
 * @param at - when something last happened.
 * @returns how long ago, in a few words.
 */
export function ago(at: number | undefined): string {
  if (at === undefined) return 'not yet'
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString()
}
