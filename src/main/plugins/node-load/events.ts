import type { Context } from '@deepseek-ai/cordis'
import { NODE_LOAD_INTERVAL_MS, type CoreEvent, type NodeLoad } from '../../../shared/contract'
import type { Handler } from '../../api'
import type {} from '../../core/nodes'
import type { NodeLoadSampler } from './sampler'

/** One window's stream. Remote reads run independently so slow links cannot delay local samples. */
export function nodeLoadEvents(ctx: Context, sampler: Pick<NodeLoadSampler, 'read'>, call: Handler, send: (event: CoreEvent) => void) {
  let stop: (() => void) | undefined
  let refresh: (() => void) | undefined
  const watch: Handler = open => {
    if (open !== true) {
      stop?.()
      stop = undefined
      refresh = undefined
      return
    }
    if (stop !== undefined) return

    let active = true
    let localAt: number | undefined
    const links = new Map<string, { at?: number | undefined; pending?: NodeLoad; reading?: boolean; history?: boolean; unavailable?: boolean }>()
    const readLinks = (ids: Iterable<string>): void => {
      for (const id of ids) {
        let link = links.get(id)
        if (!link) links.set(id, link = {})
        if (link.reading) continue
        const reading = link
        reading.reading = true
        const history = reading.history === true
        reading.history = false
        const markUnavailable = (): void => {
          if (!active || (reading.unavailable && !history)) return
          reading.pending = { latest: null, series: [] }
          reading.at = undefined
          reading.unavailable = true
        }
        void Promise.resolve().then(async () => {
          if (active) return call(id, 'nodes.load', history || reading.at === undefined ? [] : [reading.at])
        }).then(result => {
          const load = result as NodeLoad | undefined
          if (active && load?.latest && (history || load.latest.at !== reading.at)) {
            reading.pending = load
            reading.at = load.latest.at
            reading.unavailable = false
          } else if (active && !load?.latest) markUnavailable()
        }).catch(markUnavailable).finally(() => { reading.reading = false })
      }
    }
    const timer = setInterval(() => {
      const local = sampler.read(localAt)
      localAt = local.latest?.at
      const connected = new Set(ctx.nodes.onlineIds())
      const linked: Record<string, NodeLoad> = Object.create(null)
      for (const [id, link] of links) {
        if (!connected.has(id)) links.delete(id)
        else if (link.pending) {
          linked[id] = link.pending
          delete link.pending
        }
      }
      send({ type: 'nodes/load', local, linked })
      readLinks(connected)
    }, NODE_LOAD_INTERVAL_MS).unref()
    stop = ctx.effect(() => () => { active = false; clearInterval(timer) })
    refresh = () => {
      localAt = undefined
      for (const link of links.values()) link.history = true
    }
    readLinks(ctx.nodes.onlineIds())
  }
  return { watch, refreshHistory: () => refresh?.(), dispose: () => watch(false) }
}
