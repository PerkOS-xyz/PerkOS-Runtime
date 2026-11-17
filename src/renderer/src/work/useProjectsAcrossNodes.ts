import { sameSnapshot } from '../snapshots'
import { type RunAssignment, runAssignments, sameAssignments } from '../../../shared/work-assignments'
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
  const lastLocal = useRef<ProjectOverview[]>(local)
  const lastRemote = useRef(remote)
  const remoteRefresh = useRef<(nodeId: string) => void>(() => {})

  useEffect(() => {
    const timers = new Map<string | undefined, ReturnType<typeof setTimeout>>()
    const requests = new Map<string | undefined, number>()
    // Older linked computers send full work snapshots without the assignment flag.
    const assignments = new Map<string | undefined, RunAssignment[]>()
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
          if (sameSnapshot(lastLocal.current, list)) return
          lastLocal.current = list
          setLocal(list)
        } else if (linked.current.has(nodeId) && !sameSnapshot(lastRemote.current[nodeId], list)) {
          lastRemote.current = { ...lastRemote.current, [nodeId]: list }
          setRemote(lastRemote.current)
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
    const eventChangesOverview = (event: CoreEvent, nodeId?: string): boolean => {
      if (event.type !== 'work') return AFFECTS_OVERVIEW.has(event.type)
      if (nodeId !== undefined && !linked.current.has(nodeId)) return false
      if (event.assignmentsChanged !== undefined) return event.assignmentsChanged
      const before = assignments.get(nodeId)
      const next = runAssignments(event.work)
      assignments.set(nodeId, next)
      return before !== undefined && !sameAssignments(before, next)
    }

    read()
    remoteRefresh.current = refresh
    const off = window.perkos.onEvent(event => {
      if (event.type === 'node/reset') {
        assignments.delete(event.nodeId)
        refresh(event.nodeId)
      } else if (event.type === 'node/event') {
        if (eventChangesOverview(event.event, event.nodeId) || (event.event.type === 'activity/link' && event.event.online)) refresh(event.nodeId)
      } else if (eventChangesOverview(event)) refresh()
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
    const current = Object.entries(lastRemote.current)
    const kept = current.filter(([id]) => ids.has(id))
    if (kept.length !== current.length) {
      lastRemote.current = Object.fromEntries(kept)
      setRemote(lastRemote.current)
    }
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
