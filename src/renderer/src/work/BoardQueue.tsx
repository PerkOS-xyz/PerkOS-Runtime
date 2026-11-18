import { useEffect, useState } from 'react'
import { queueSummary } from '../../../shared/board-pace'
import type { Task, WorkState } from '../../../shared/contract'
import type { Crew } from './crews'

type QueueProps = {
  tasks: readonly Task[]
  crews: readonly Crew[]
  work: readonly Pick<WorkState, 'agentId'>[]
  onOpen: (task: Task) => void
}

export function BoardQueue(props: QueueProps) {
  const peers = JSON.stringify(props.crews.filter(crew => !crew.local && !crew.offline).map(crew => crew.nodeId).sort())
  return <QueueLine key={peers} peers={peers} {...props} />
}

/** Keep linked work events local to this line so they don't redraw the board or App. */
function QueueLine({ peers, tasks, crews, work, onOpen }: QueueProps & { peers: string }) {
  const [busy, setBusy] = useState<Record<string, ReadonlySet<string>>>({})
  useEffect(() => {
    const api = window.perkos
    const ids = new Set<string>(JSON.parse(peers))
    if (ids.size === 0 || api?.nodes?.call === undefined) return
    const pending = new Map<string, Promise<WorkState[]>>()
    const remember = (id: string, runs: readonly WorkState[]) => {
      const agents = new Set(runs.map(run => run.agentId))
      setBusy(current => {
        const previous = current[id]
        return previous?.size === agents.size && [...agents].every(agent => previous.has(agent))
          ? current : { ...current, [id]: agents }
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
      if (event.type === 'node/reset' && ids.has(event.nodeId)) load(event.nodeId)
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

  const queue = queueSummary(tasks, crews.map(crew => crew.local ? crew : { ...crew, busyAgents: busy[crew.nodeId] }), work)
  if (queue === undefined) return null
  return <button type="button" className="board-queue" onClick={() => onOpen(queue.first)}>{queue.line}</button>
}
