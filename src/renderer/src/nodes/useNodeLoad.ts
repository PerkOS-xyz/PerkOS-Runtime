import { useEffect, useState } from 'react'
import { NODE_LOAD_HISTORY_MS, type CoreEvent, type NodeLoad } from '../../../shared/contract'

export interface NodeLoads {
  local?: NodeLoad
  linked: Record<string, NodeLoad>
}

function append(previous: NodeLoad | undefined, update: NodeLoad): NodeLoad {
  if (previous?.latest === null && update.latest === null) return previous
  if (!previous?.latest || !update.latest || update.latest.at < previous.latest.at) return update
  if (update.series.length === 0 && update.latest.at === previous.latest.at
    && update.memoryPressure === previous.memoryPressure) return previous
  const cutoff = update.latest.at - NODE_LOAD_HISTORY_MS
  const start = update.series[0]?.at ?? Infinity
  return {
    ...update,
    series: [...previous.series.filter(sample => sample.at >= cutoff && sample.at < start), ...update.series],
  }
}

function createLoadStore() {
  const loads = new Map<string | undefined, NodeLoad>()
  const listeners = new Set<() => void>()
  const empty: NodeLoad = { latest: null, series: [] }
  let available = false
  return {
    get: (id?: string) => available ? loads.get(id) ?? empty : undefined,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setAvailable(value: boolean) {
      available = value
      for (const listener of listeners) listener()
    },
    receive(event: CoreEvent) {
      if (event.type === 'nodes/load') {
        loads.set(undefined, append(loads.get(undefined), event.local))
        for (const [id, update] of Object.entries(event.linked)) loads.set(id, append(loads.get(id), update))
      } else if (event.type === 'nodes') {
        const ids = new Set(event.nodes.filter(node => node.state === 'online').map(node => node.id))
        for (const id of loads.keys()) if (id !== undefined && !ids.has(id)) loads.delete(id)
      } else return
      for (const listener of listeners) listener()
    },
  }
}

export type NodeLoadStore = ReturnType<typeof createLoadStore>

export function useNodeLoad(enabled: boolean): NodeLoadStore {
  const [store] = useState(createLoadStore)
  useEffect(() => {
    if (!enabled || !window.perkos.nodes.watchLoad) return
    let active = true
    const stop = window.perkos.onEvent(store.receive)
    void window.perkos.nodes.watchLoad(true).then(available => {
      if (active) store.setAvailable(available !== false)
    }).catch(() => { if (active) store.setAvailable(true) })
    return () => {
      active = false
      stop()
      void window.perkos.nodes.watchLoad?.(false).catch(() => undefined)
    }
  }, [enabled, store])
  return store
}
