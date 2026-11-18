import { useEffect, useState } from 'react'
import type { ActivityStats } from '../../../shared/activity-stats'
import type { NodeView, PerkosApi } from '../../../shared/contract'
import type { StatFacts } from '../../../shared/stats'
import { activityRange } from './activityFormat'

const HERE = ''
// Keep the last answer when moving between Nodes and Agents in this window.
const saved = new WeakMap<PerkosApi, Map<string, ActivityStats>>()

export function useActivityStats(nodes: NodeView[]) {
  const online = JSON.stringify(nodes.filter(node => node.state === 'online').map(node => node.id).sort())
  const [answers, setAnswers] = useState<Record<string, ActivityStats | undefined>>({})
  useEffect(() => {
    const api = window.perkos
    if (api === undefined) return
    let cache = saved.get(api)
    if (cache === undefined) {
      cache = new Map()
      saved.set(api, cache)
    }
    const last = cache
    const ids = JSON.parse(online) as string[]
    let active = true
    let reading = false
    const refresh = async (): Promise<void> => {
      if (reading) return
      reading = true
      const range = activityRange(Date.now())
      await Promise.all([HERE, ...ids].map(async id => {
        let activity: ActivityStats | undefined
        try {
          const facts = await (id === HERE ? api.stats?.get(range) : api.nodes.call<StatFacts>(id, 'stats.get', [range]))
          activity = facts?.activity
        } catch { /* The online reading is unavailable. */ }
        if (!active) return
        if (activity !== undefined) last.set(id, activity)
        setAnswers(current => ({ ...current, [id]: activity }))
      }))
      reading = false
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [online])
  return (node?: NodeView): ActivityStats | undefined => {
    if (node === undefined) return answers[HERE]
    return node.state === 'online' ? answers[node.id] : saved.get(window.perkos)?.get(node.id)
  }
}
