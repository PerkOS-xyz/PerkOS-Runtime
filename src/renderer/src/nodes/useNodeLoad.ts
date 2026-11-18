import { useEffect, useState } from 'react'
import { NODE_LOAD_HISTORY_MS, type NodeLoad } from '../../../shared/contract'

export interface NodeLoads {
  local?: NodeLoad
  linked: Record<string, NodeLoad>
}

function append(previous: NodeLoad | undefined, update: NodeLoad): NodeLoad {
  if (!previous?.latest || !update.latest || update.latest.at < previous.latest.at) return update
  const cutoff = update.latest.at - NODE_LOAD_HISTORY_MS
  const start = update.series[0]?.at ?? Infinity
  return {
    latest: update.latest,
    series: [...previous.series.filter(sample => sample.at >= cutoff && sample.at < start), ...update.series],
  }
}

export function useNodeLoad(open: boolean): NodeLoads | undefined {
  const [loads, setLoads] = useState<NodeLoads>()
  useEffect(() => {
    if (!open) return
    let active = true
    const stop = window.perkos.onEvent(event => {
      if (event.type === 'nodes/load') {
        setLoads(current => {
          const linked = Object.assign(Object.create(null) as Record<string, NodeLoad>, current?.linked)
          for (const [id, update] of Object.entries(event.linked)) linked[id] = append(linked[id], update)
          return { local: append(current?.local, event.local), linked }
        })
      } else if (event.type === 'nodes') {
        const ids = new Set(event.nodes.map(node => node.id))
        setLoads(current => {
          if (current === undefined) return current
          const entries = Object.entries(current.linked)
          return entries.every(([id]) => ids.has(id)) ? current : {
            ...current, linked: Object.fromEntries(entries.filter(([id]) => ids.has(id))),
          }
        })
      }
    })
    void window.perkos.nodes.watchLoad?.(true).then(available => {
      if (active) setLoads(current => available === false ? undefined : current ?? { linked: {} })
    }).catch(() => undefined)
    return () => {
      active = false
      stop()
      void window.perkos.nodes.watchLoad?.(false).catch(() => undefined)
    }
  }, [open])
  return loads
}
