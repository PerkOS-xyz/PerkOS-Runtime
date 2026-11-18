import { computerLabel, useComputer } from '../nodes/useComputer'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CoreEvent, NodeView, ProjectOverview } from '../../../shared/contract'
import { type JoinedProject, joinProjectOverviews } from '../../../shared/projects-across-nodes'
import { runAssignments, sameAssignments, type RunAssignment } from '../../../shared/work-assignments'
import { sameSnapshot } from '../snapshots'

/** Events that refresh the overview outside the chat. */
const AFFECTS_OVERVIEW = new Set<CoreEvent['type']>([
  'turn/start',
  'turn/done',
  'turn/error',
  'projects',
  'tasks',
  'tasks/delta',
  'coordination',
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

  // The computers linked from here: only they can be asked for their projects.
  const linked = useRef(new Set<string>())
  linked.current = new Set(nodes.map(node => node.id))

  // One pending refresh per source, so a burst of events reads once.
  const localTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const remoteTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  const readLocal = (): void => {
    if (localTimer.current !== undefined) return
    localTimer.current = setTimeout(() => {
      localTimer.current = undefined
      window.perkos.projects.overview().then(list => setLocal(current => sameSnapshot(current, list) ? current : list), () => undefined)
    }, SETTLE_MS)
  }
  const readRemote = (nodeId: string): void => {
    if (remoteTimers.current.has(nodeId)) return
    const timer = setTimeout(() => {
      remoteTimers.current.delete(nodeId)
      window.perkos.nodes.call<ProjectOverview[]>(nodeId, 'projects.overview').then(
        list => setRemote(current => sameSnapshot(current[nodeId], list) ? current : { ...current, [nodeId]: list }),
        () => undefined,
      )
    }, SETTLE_MS)
    remoteTimers.current.set(nodeId, timer)
  }

  useEffect(() => {
    void window.perkos.projects.overview().then(setLocal, () => undefined)
  }, [])

  // The linked nodes: read each on mount and whenever the list changes.
  useEffect(() => {
    const ids = new Set(nodes.map(node => node.id))
    for (const node of nodes) readRemote(node.id)
    // Drop a node that was unlinked, so stale overviews do not haunt the list.
    setRemote(current => {
      const next: Record<string, ProjectOverview[]> = {}
      for (const [id, list] of Object.entries(current)) if (ids.has(id)) next[id] = list
      return next
    })
  }, [nodes.map(node => node.id).join(',')])

  useEffect(() => {
    const assignments = new Map<string | undefined, RunAssignment[]>()
    const affectsOverview = (event: CoreEvent, nodeId?: string): boolean => {
      if (event.type !== 'work') return AFFECTS_OVERVIEW.has(event.type)
      const next = runAssignments(event.work)
      const previous = assignments.get(nodeId)
      if (previous !== undefined && sameAssignments(previous, next)) return false
      assignments.set(nodeId, next)
      return true
    }
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if (affectsOverview(event)) readLocal()
      else if (event.type === 'node/reset') readRemote(event.nodeId)
      else if (event.type === 'node/event' && affectsOverview(event.event, event.nodeId)) readRemote(event.nodeId)
      // A linked computer that was off when its projects were read has them now: read them again. A computer that
      // only links into this one says it is online too, and it cannot be asked.
      else if (event.type === 'node/event' && event.event.type === 'activity/link' && event.event.online && linked.current.has(event.nodeId)) readRemote(event.nodeId)
    })
    return () => {
      off()
      if (localTimer.current !== undefined) clearTimeout(localTimer.current)
      for (const timer of remoteTimers.current.values()) clearTimeout(timer)
      remoteTimers.current.clear()
    }
  }, [])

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
