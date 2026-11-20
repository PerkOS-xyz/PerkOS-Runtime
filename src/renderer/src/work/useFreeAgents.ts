import { useEffect, useState } from 'react'
import { freeAgentsByComputer } from '../../../shared/board-pace'
import type { Task, WorkState } from '../../../shared/contract'
import type { Crew } from './crews'

/** Keep linked work events local to the panel so they don't redraw the board or App. */
export function useFreeAgents(tasks: readonly Task[], crews: readonly Crew[], work: readonly Pick<WorkState, 'agentId'>[]) {
  const peers = JSON.stringify(crews.filter(crew => !crew.local && !crew.offline).map(crew => crew.nodeId).sort())
  const [snapshot, setSnapshot] = useState<{ peers: string; busy: Record<string, ReadonlySet<string>> }>()
  useEffect(() => {
    const api = window.perkos
    const ids = new Set<string>(JSON.parse(peers))
    if (ids.size === 0 || api?.nodes?.call === undefined) return
    const pending = new Map<string, Promise<WorkState[]>>()
    const remember = (id: string, runs: readonly WorkState[]) => {
      const agents = new Set(runs.map(run => run.agentId))
      setSnapshot(current => {
        const busy = current?.peers === peers ? current.busy : {}
        const previous = busy[id]
        return previous?.size === agents.size && [...agents].every(agent => previous.has(agent))
          ? current : { peers, busy: { ...busy, [id]: agents } }
      })
    }
    const load = (id: string) => {
      const request = api.nodes.call<WorkState[]>(id, 'tasks.work')
      pending.set(id, request)
      void request.then(runs => {
        if (pending.get(id) !== request) return
        pending.delete(id)
        if (Array.isArray(runs)) remember(id, runs)
      }, () => {
        if (pending.get(id) === request) pending.delete(id)
      })
    }
    const unsubscribe = api.onEvent(event => {
      if (event.type === 'node/reset' && ids.has(event.nodeId)) {
        if (event.sharingChanged) remember(event.nodeId, [])
        load(event.nodeId)
      }
      else if (event.type === 'node/event' && event.event.type === 'work' && ids.has(event.nodeId)) {
        pending.delete(event.nodeId)
        remember(event.nodeId, event.event.work)
      }
    })
    for (const id of ids) load(id)
    return () => {
      pending.clear()
      unsubscribe()
    }
  }, [peers])

  return freeAgentsByComputer(tasks, crews.map(crew => crew.local ? crew : { ...crew, busyAgents: snapshot?.peers === peers ? snapshot.busy[crew.nodeId] : undefined }), work)
}
