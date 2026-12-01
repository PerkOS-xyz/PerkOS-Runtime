import { computerLabel, useComputer } from '../nodes/useComputer'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CoreEvent, NodeView, ProjectOverview } from '../../../shared/contract'
import { type JoinedProject, joinProjectOverviews } from '../../../shared/projects-across-nodes'
import { runAssignments, sameAssignments, type RunAssignment } from '../../../shared/work-assignments'
import { sameSnapshot } from '../snapshots'
import { BOARD_POLL_MS } from './activity-store'

/** Events that refresh the overview outside the chat. */
const AFFECTS_OVERVIEW = new Set<CoreEvent['type']>([
  'turn/start',
  'turn/approval',
  'turn/done',
  'turn/error',
  'projects',
  'tasks',
  'tasks/delta',
  'coordination',
])

/** How long to hold refreshes, so a burst of events reads once, not every tick. */
const SETTLE_MS = 400

type OverviewSource = {
  timer?: ReturnType<typeof setTimeout>
  request: number
  readAt: number
  snapshot: ProjectOverview[]
  assignments: RunAssignment[]
}

function overviewSource(): OverviewSource {
  return { request: 0, readAt: -Infinity, snapshot: [], assignments: [] }
}

function linkedAssignmentsChanged(event: Extract<CoreEvent, { type: 'work' }>, source: OverviewSource): boolean {
  const assignments = runAssignments(event.work)
  const changed = event.assignmentsChanged ?? !sameAssignments(source.assignments, assignments)
  source.assignments = assignments
  return changed
}

function cancelSource(source: OverviewSource): void {
  clearTimeout(source.timer)
  source.timer = undefined
  source.request++
}

/**
 * Join `projects.overview()` from this computer and every linked node into
 * one list of projects, keyed by project id. The list follows live events
 * (this computer's and each node's) and coalesces bursts of refreshes.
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

  const localSource = useRef(overviewSource())
  const remoteSources = useRef(new Map<string, OverviewSource>())

  const read = (source: OverviewSource, nodeId?: string, immediate = false): void => {
    if (source.timer !== undefined) return
    const refresh = () => {
      source.timer = undefined
      source.readAt = Date.now()
      const request = ++source.request
      const answer = nodeId === undefined
        ? window.perkos.projects.overview()
        : window.perkos.nodes.call<ProjectOverview[]>(nodeId, 'projects.overview')
      void answer.then(list => {
        if (source.request !== request || (nodeId !== undefined && !linked.current.has(nodeId))) return
        if (sameSnapshot(source.snapshot, list)) return
        source.snapshot = list
        if (nodeId === undefined) setLocal(list)
        else setRemote(current => ({ ...current, [nodeId]: list }))
      }, () => undefined)
    }
    if (immediate) refresh()
    else source.timer = setTimeout(refresh, Math.max(SETTLE_MS, source.readAt + BOARD_POLL_MS - Date.now()))
  }

  useEffect(() => {
    read(localSource.current, undefined, true)
    const readAll = () => {
      read(localSource.current)
      for (const [id, source] of remoteSources.current) {
        if (linked.current.has(id)) read(source, id)
      }
    }
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'node/reset' || event.type === 'node/event') {
        const source = remoteSources.current.get(event.nodeId)
        if (source === undefined || !linked.current.has(event.nodeId)) return
        if (event.type === 'node/reset') {
          cancelSource(source)
          source.assignments = []
          if (event.sharingChanged) {
            source.readAt = -Infinity
            source.snapshot = []
            setRemote(current => ({ ...current, [event.nodeId]: [] }))
          }
          read(source, event.nodeId)
        } else {
          const inner = event.event
          if (inner.type === 'work') {
            if (linkedAssignmentsChanged(inner, source)) readAll()
          } else if (AFFECTS_OVERVIEW.has(inner.type) || (inner.type === 'activity/link' && inner.online)) {
            read(source, event.nodeId)
          }
        }
      } else if (event.type === 'work') {
        if (event.assignmentsChanged === true) readAll()
      } else if (AFFECTS_OVERVIEW.has(event.type)) {
        read(localSource.current)
      }
    })
    return () => {
      off()
      cancelSource(localSource.current)
      for (const source of remoteSources.current.values()) cancelSource(source)
    }
  }, [])

  // Read linked computers when the list changes and discard unlinked sources.
  useEffect(() => {
    for (const [id, source] of remoteSources.current) {
      if (linked.current.has(id)) continue
      cancelSource(source)
      remoteSources.current.delete(id)
      setRemote(current => {
        if (!Object.hasOwn(current, id)) return current
        const next = { ...current }
        delete next[id]
        return next
      })
    }
    for (const node of nodes) {
      const source = remoteSources.current.get(node.id) ?? overviewSource()
      remoteSources.current.set(node.id, source)
      read(source, node.id)
    }
  }, [nodes.map(node => node.id).join(',')])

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
