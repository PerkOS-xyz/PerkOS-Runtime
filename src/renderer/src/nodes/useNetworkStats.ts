import { useEffect, useState } from 'react'
import type { NodeView, PerkosApi } from '../../../shared/contract'
import type { StatFacts } from '../../../shared/stats'
import { activityRange } from '../agents/activityFormat'

export type NetworkStatsRange = 'today' | '7d' | '30d'

const HERE = ''
const DAY = 86_400_000
interface SavedAnswer { facts: StatFacts; savedAt: number }

// Keep answers when leaving the map, for the lifetime of this renderer session.
const session = new WeakMap<PerkosApi, Map<NetworkStatsRange, Map<string, SavedAnswer>>>()

function answersFor(api: PerkosApi, range: NetworkStatsRange): Map<string, SavedAnswer> {
  const ranges = session.get(api) ?? new Map<NetworkStatsRange, Map<string, SavedAnswer>>()
  session.set(api, ranges)
  const answers = ranges.get(range) ?? new Map<string, SavedAnswer>()
  ranges.set(range, answers)
  return answers
}

export function seedNetworkStats(api: PerkosApi, range: NetworkStatsRange, facts: StatFacts, savedAt: number): void {
  answersFor(api, range).set(facts.nodeId, { facts, savedAt })
}

export function useNetworkStats(range: NetworkStatsRange, nodes: readonly NodeView[], enabled: boolean) {
  const api = window.perkos
  const online = JSON.stringify(nodes.filter(node => node.state === 'online').map(node => node.id).sort())
  const [{ pending }, setReading] = useState({ pending: 0 })

  useEffect(() => {
    if (!enabled || api === undefined) {
      setReading({ pending: 0 })
      return
    }
    const answers = answersFor(api, range)

    const ids = [HERE, ...JSON.parse(online) as string[]]
    const inFlight = new Set<string>()
    let active = true

    const read = async (id: string, request: { from: number; to: number }) => {
      try {
        const facts = await (id === HERE ? api.stats?.get(request) : api.nodes.call<StatFacts>(id, 'stats.get', [request]))
        if (active && facts && Number.isFinite(facts.from) && Number.isFinite(facts.to)
          && Array.isArray(facts.steps) && Array.isArray(facts.reviews) && Array.isArray(facts.tasks)
          && Array.isArray(facts.projects) && Array.isArray(facts.agents)) {
          answers.set(id, { facts, savedAt: Date.now() })
        }
      } catch {
        // Keep the most recent successful answer for this computer and range.
      } finally {
        inFlight.delete(id)
        if (active) setReading({ pending: inFlight.size })
      }
    }

    const refresh = () => {
      const { to, todayFrom } = activityRange(Date.now())
      const from = range === 'today' ? todayFrom : to - (range === '7d' ? 7 : 30) * DAY
      const ready = ids.filter(id => !inFlight.has(id))
      for (const id of ready) inFlight.add(id)
      setReading({ pending: inFlight.size })
      for (const id of ready) void read(id, { from, to })
    }

    refresh()
    const timer = window.setInterval(refresh, 60_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [api, enabled, online, range])

  const answers = api === undefined ? undefined : session.get(api)?.get(range)
  const facts: StatFacts[] = []
  const saved = new Map<string, number>()
  const unavailable: string[] = []
  const todayFrom = range === 'today' ? activityRange(Date.now()).todayFrom : undefined
  for (const { id, isOnline } of [{ id: HERE, isOnline: true }, ...nodes.map(node => ({ id: node.id, isOnline: node.state === 'online' }))]) {
    const answer = answers?.get(id)
    if (answer === undefined || (todayFrom !== undefined && answer.facts.from < todayFrom)) {
      unavailable.push(id)
    } else {
      facts.push(answer.facts)
      if (!isOnline) saved.set(id, answer.savedAt)
    }
  }

  return { facts, saved, unavailable, loading: enabled && pending > 0 }
}
