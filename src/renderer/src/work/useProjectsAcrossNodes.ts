import { computerLabel, useComputer } from '../nodes/useComputer'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CoreEvent, NodeView, ProjectOverview } from '../../../shared/contract'
import { type JoinedProject, joinProjectOverviews } from '../../../shared/projects-across-nodes'

/** Inner events that change what `projects.overview()` would return. */
const AFFECTS_OVERVIEW = new Set<CoreEvent['type']>([
  'turn/start',
  'turn/done',
  'turn/error',
  'turn/approval',
  'projects',
  'tasks',
  'tasks/delta',
  'coordination',
  'work',
])

/** How long to hold refreshes, so a burst of events reads once, not every tick. */
const SETTLE_MS = 400

/**
 * Join `projects.overview()` from this computer and every linked node into
 * one list of projects, keyed by project id. The list follows live events
 * (this computer's and each node's) and refreshes at most every few seconds.
 */
export function useProjectsAcrossNodes(nodes: NodeView[]): { projects: JoinedProject[]; localName: string; localId: string } {
  const computer = useComputer()
  const [local, setLocal] = useState<ProjectOverview[]>([])
  const [remote, setRemote] = useState<Record<string, ProjectOverview[]>>({})
  const [localName, setLocalName] = useState<string>('')
  const [localId, setLocalId] = useState<string>('')

  useEffect(() => {
    void window.perkos.nodes.self().then(self => {
      setLocalName(self.name)
      setLocalId(self.id)
    }).catch(() => undefined)
    // The person gave this computer another name.
    return window.perkos.onEvent(event => { if (event.type === 'computer-name') setLocalName(event.name) })
  }, [])

  const nodeIds = JSON.stringify(nodes.map(node => node.id).sort())
  const linked = useRef(new Set<string>())
  const remoteRefresh = useRef<(nodeId: string) => void>(() => {})

  useEffect(() => {
    const timers = new Map<string | undefined, ReturnType<typeof setTimeout>>()
    const requests = new Map<string | undefined, number>()
    let active = true
    let requestNumber = 0

    const read = (nodeId?: string): void => {
      if (nodeId !== undefined && !linked.current.has(nodeId)) return
      const request = ++requestNumber
      requests.set(nodeId, request)
      const response = nodeId === undefined
        ? window.perkos.projects.overview()
        : window.perkos.nodes.call<ProjectOverview[]>(nodeId, 'projects.overview')
      void response.then(list => {
        if (!active || requests.get(nodeId) !== request) return
        if (nodeId === undefined) {
          setLocal(list)
        } else if (linked.current.has(nodeId)) {
          setRemote(current => ({ ...current, [nodeId]: list }))
        }
      }, () => undefined)
    }
    const refresh = (nodeId?: string): void => {
      if ((nodeId !== undefined && !linked.current.has(nodeId)) || timers.has(nodeId)) return
      timers.set(nodeId, setTimeout(() => {
        timers.delete(nodeId)
        read(nodeId)
      }, SETTLE_MS))
    }
    read()
    remoteRefresh.current = refresh
    const off = window.perkos.onEvent(event => {
      if (event.type === 'node/reset') {
        refresh(event.nodeId)
      } else if (event.type === 'node/event') {
        if (AFFECTS_OVERVIEW.has(event.event.type) || (event.event.type === 'activity/link' && event.event.online)) refresh(event.nodeId)
      } else if (AFFECTS_OVERVIEW.has(event.type)) refresh()
    })
    return () => {
      active = false
      remoteRefresh.current = () => {}
      linked.current = new Set()
      off()
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    const ids = new Set(JSON.parse(nodeIds) as string[])
    const previous = linked.current
    linked.current = ids
    for (const id of ids) if (!previous.has(id)) remoteRefresh.current(id)
    setRemote(current => {
      const entries = Object.entries(current)
      const kept = entries.filter(([id]) => ids.has(id))
      return kept.length === entries.length ? current : Object.fromEntries(kept)
    })
  }, [nodeIds])

  const projects = useMemo(() => joinProjectOverviews({
    local,
    localName: computerLabel(localName, computer),
    remote: nodes.map(node => ({
      nodeId: node.id,
      nodeName: computerLabel(node.name, node),
      offline: node.state !== 'online',
      overviews: remote[node.id] ?? [],
    })),
  }), [local, remote, nodes, localName, computer])

  return { projects, localName: computerLabel(localName, computer), localId }
}
