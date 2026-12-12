import { watchVisiblePolling } from '../visible-polling'
import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BoardSnapshot } from '../../../shared/board-events'
import type { Bot, NodeView, Org, ProjectDecisions, WorkState } from '../../../shared/contract'
import type { JoinedProject, NodeChip } from '../../../shared/projects-across-nodes'
import type { NodeTeam } from '../nodes/useNodes'
import type { CrossProjectSnapshot } from './crossProjectViews'
import { BOARD_POLL_MS, type BoardStore } from './activity-store'

const DECISIONS_MS = 30_000
const PEER_WORK_MAX_AGE_MS = 2 * BOARD_POLL_MS
const MAX_READS = 4

interface Inputs {
  enabled: boolean
  boards: BoardStore
  projects: readonly JoinedProject[]
  nodes: readonly NodeView[]
  teams: Readonly<Record<string, NodeTeam>>
  localId: string
  localName: string
  bots: readonly Bot[]
  work: readonly WorkState[]
  orgs?: readonly Pick<Org, 'id' | 'name'>[]
}

interface SourceError {
  resource: 'board' | 'decisions' | 'work'
  projectId?: string
  computerId?: string
  error: unknown
}

type Source = Pick<NodeChip, 'nodeId' | 'orgId'>
interface ProjectRead {
  signature: string
  sources: Source[]
  board?: { source: Source; snapshot: BoardSnapshot; stale: boolean }
  decisions?: { source: Source; items: ProjectDecisions['items'] }
  decisionSource?: Source
  decisionGeneration?: object
  boardError?: SourceError
  decisionError?: SourceError
}

interface PeerRead {
  signature: string
  work?: WorkState[]
  expiresAt?: number
  error?: SourceError
}

const sourceKey = (source?: Source) => JSON.stringify(source && [source.nodeId, source.orgId])
const peerKey = (node: NodeView) => JSON.stringify([node.linkedAt, node.state, node.lastSeenAt, node.permissionEnded])
const reachable = (node: NodeView) => node.state === 'online' && node.permissionEnded === undefined

/** Bound the whole queue and keep one running and one pending refresh per resource. */
function createQueue() {
  const running = new Set<string>()
  const waiting = new Map<string, { visit: object; read: () => Promise<void> }>()
  function drain() {
    for (const [key, job] of waiting) {
      if (running.size >= MAX_READS) break
      if (running.has(key)) continue
      waiting.delete(key)
      running.add(key)
      void job.read().finally(() => {
        running.delete(key)
        drain()
      })
    }
  }
  return {
    add(key: string, visit: object, read: () => Promise<void>) {
      waiting.set(key, { visit, read })
      drain()
    },
    cancel(visit: object) {
      for (const [key, job] of waiting) if (job.visit === visit) waiting.delete(key)
    },
  }
}

function emptyReads() {
  return {
    projects: new Map<string, ProjectRead>(),
    peers: new Map<string, PeerRead>(),
    blockedTeams: new Map<string, NodeTeam | undefined>(),
  }
}

export function useCrossProjectViews(input: Inputs) {
  const { enabled, boards, projects, nodes, teams, localId, localName, bots, work, orgs } = input
  const queue = useMemo(createQueue, [])
  const [reads, setReads] = useState(emptyReads)
  const actions = useRef<{ sync: () => void; refresh: () => void } | undefined>(undefined)
  const latest = useEffectEvent(() => input)
  const refresh = useCallback(() => actions.current?.refresh(), [])

  useLayoutEffect(() => {
    if (!enabled) return
    const visit = {}
    const { projects, peers, blockedTeams } = emptyReads()
    let links = new Map<string, number>()
    let active = true
    let visible = false
    let expiryTimer: ReturnType<typeof setTimeout> | undefined

    function clearPeerExpiry() {
      clearTimeout(expiryTimer)
      expiryTimer = undefined
    }

    function updatePeerExpiry() {
      const now = Date.now()
      let next = Infinity
      let expired = false
      for (const read of peers.values()) {
        if (read.expiresAt === undefined) continue
        if (read.expiresAt <= now) {
          read.expiresAt = undefined
          read.work = undefined
          expired = true
        } else {
          next = Math.min(next, read.expiresAt)
        }
      }
      clearPeerExpiry()
      if (visible && Number.isFinite(next)) expiryTimer = setTimeout(publish, next - now)
      return expired
    }

    function publishSnapshot() {
      setReads({
        projects: new Map([...projects].map(([id, read]) => [id, { ...read }])),
        peers: new Map([...peers].map(([id, read]) => [id, { ...read }])),
        blockedTeams: new Map(blockedTeams),
      })
    }

    function publish() {
      if (!active) return
      updatePeerExpiry()
      publishSnapshot()
    }

    function loadDecisions(id: string, read: ProjectRead, source: Source) {
      if (sourceKey(read.decisionSource) !== sourceKey(source)) {
        read.decisionSource = source
        read.decisionGeneration = {}
        read.decisions = undefined
        read.decisionError = undefined
      }
      const generation = read.decisionGeneration
      const valid = () => active && projects.get(id) === read && read.decisionGeneration === generation
      queue.add(JSON.stringify(['decisions', id]), visit, async () => {
        if (!valid()) return
        try {
          const result = source.nodeId === undefined
            ? await window.perkos.projects.sparky.decisions(id)
            : await window.perkos.nodes.call<ProjectDecisions>(source.nodeId, 'projects.sparky.decisions', [id])
          if (!valid()) return
          read.decisions = { source, items: result.items }
          read.decisionError = undefined
        } catch (error) {
          if (!valid()) return
          read.decisions = undefined
          read.decisionError = { resource: 'decisions', projectId: id, computerId: source.nodeId ?? localId, error }
        }
        publish()
      })
    }

    function loadBoard(id: string, read: ProjectRead) {
      const first = read.sources[0]
      if (!first) return
      queue.add(JSON.stringify(['board', id]), visit, async () => {
        const valid = () => active && projects.get(id) === read
        if (!valid()) return
        if (read.sources.length === 1) {
          if (read.board?.stale) {
            read.decisions = undefined
            read.decisionGeneration = {}
          }
          loadDecisions(id, read, first)
        }
        let failure: SourceError | undefined
        for (const source of read.sources) {
          const nodeId = source.nodeId
          try {
            const previous = read.board
            const loaded = await boards.ensure(id, nodeId)
            if (!valid()) return
            const snapshot = loaded && boards.get(id, nodeId)
            if (snapshot === undefined) throw new Error('Board unavailable')
            const wasStale = read.board?.stale
            const publishedDuringLoad = read.board !== previous && read.board?.snapshot === snapshot
            read.board = { source, snapshot, stale: false }
            read.boardError = undefined
            if (read.sources.length > 1 && !publishedDuringLoad) {
              if (wasStale) {
                read.decisions = undefined
                read.decisionGeneration = {}
              }
              loadDecisions(id, read, source)
            }
            publish()
            return
          } catch (error) {
            if (!valid()) return
            failure ??= { resource: 'board', projectId: id, computerId: nodeId ?? localId, error }
          }
        }
        read.boardError = failure
        if (read.board) {
          read.board = { ...read.board, stale: true }
          read.decisions = undefined
        } else if (read.sources.length > 1) loadDecisions(id, read, first)
        publish()
      })
    }

    function loadPeer(id: string, read: PeerRead) {
      queue.add(JSON.stringify(['work', id]), visit, async () => {
        const valid = () => active && peers.get(id) === read
        if (!valid()) return
        try {
          const work = await window.perkos.nodes.call<WorkState[]>(id, 'tasks.work')
          if (!valid()) return
          read.work = work
          read.expiresAt = Date.now() + PEER_WORK_MAX_AGE_MS
          read.error = undefined
        } catch (error) {
          if (!valid()) return
          read.error = { resource: 'work', computerId: id, error }
        }
        publish()
      })
    }

    function sync(resetId?: string, sharingChanged = false) {
      const current = latest()
      const linked = new Map(current.nodes.map(node => [node.id, node]))
      const online = new Map(current.nodes.filter(reachable).map(node => [node.id, node]))
      for (const [id, linkedAt] of links) {
        if (linked.get(id)?.linkedAt !== linkedAt) blockedTeams.set(id, current.teams[id])
      }
      for (const id of peers.keys()) if (!online.has(id)) peers.delete(id)
      for (const [id, node] of online) {
        const signature = peerKey(node)
        if (peers.get(id)?.signature === signature && id !== resetId) continue
        const read = { signature }
        peers.set(id, read)
        loadPeer(id, read)
      }
      for (const [id, blocked] of blockedTeams) {
        if (current.teams[id] !== blocked) blockedTeams.delete(id)
      }

      const visible = new Set(current.projects.map(project => project.projectId))
      for (const id of projects.keys()) if (!visible.has(id)) projects.delete(id)
      for (const project of current.projects) {
        const id = project.projectId
        const members = project.nodes.filter(chip => chip.nodeId === undefined || linked.has(chip.nodeId))
          .sort((a, b) => (a.nodeId ?? '').localeCompare(b.nodeId ?? ''))
        const local = members.find(chip => chip.nodeId === undefined)
        const sources = local ? [local] : members.filter(chip => online.has(chip.nodeId!) && !chip.offline)
        const signature = JSON.stringify([
          members.map(chip => [sourceKey(chip), chip.nodeId && linked.get(chip.nodeId)?.linkedAt]),
          sources.map(source => [sourceKey(source), source.nodeId && peerKey(online.get(source.nodeId)!)]),
        ])
        const previous = projects.get(id)
        const reset = resetId !== undefined && members.some(chip => chip.nodeId === resetId)
        if (previous?.signature === signature && !reset) continue
        const board = previous?.board
        const keepBoard = board && members.some(chip => sourceKey(chip) === sourceKey(board.source)
          && (chip.nodeId === undefined || (
            linked.get(chip.nodeId)?.permissionEnded === undefined
            && linked.get(chip.nodeId)?.linkedAt === links.get(chip.nodeId)
          ))
          && !(sharingChanged && chip.nodeId === resetId))
        const read: ProjectRead = {
          signature, sources,
          board: keepBoard ? { ...board, stale: true } : undefined,
          boardError: sources.length === 0
            ? { resource: 'board', projectId: id, computerId: board?.source.nodeId, error: 'No reachable board source' }
            : undefined,
          decisionError: sources.length === 0
            ? { resource: 'decisions', projectId: id, computerId: board?.source.nodeId, error: 'No reachable decision source' }
            : undefined,
        }
        projects.set(id, read)
        loadBoard(id, read)
      }
      links = new Map(current.nodes.map(node => [node.id, node.linkedAt]))
      publish()
    }

    function refreshProjects() {
      for (const [id, read] of projects) loadBoard(id, read)
    }
    function refreshPeers() {
      for (const [id, read] of peers) loadPeer(id, read)
    }

    actions.current = { sync, refresh: () => { refreshProjects(); refreshPeers() } }
    sync()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'node/reset') {
        if (event.sharingChanged) blockedTeams.set(event.nodeId, latest().teams[event.nodeId])
        sync(event.nodeId, event.sharingChanged)
      }
    })
    const offBoards = boards.subscribeBoards((id, nodeId) => {
      const read = projects.get(id)
      if (!read) return
      if (read.board?.source.nodeId === nodeId && !boards.get(id, nodeId)) {
        read.board = undefined
        read.decisions = undefined
        read.decisionGeneration = {}
        publish()
      }
      const source = read.sources.find(source => boards.get(id, source.nodeId) !== undefined)
      const snapshot = source && boards.get(id, source.nodeId)
      if (source && snapshot && read.board?.snapshot !== snapshot) {
        const refreshDecisions = read.board?.stale || sourceKey(read.decisionSource) !== sourceKey(source)
        read.board = { source, snapshot, stale: false }
        read.boardError = undefined
        if (refreshDecisions) loadDecisions(id, read, source)
        publish()
      }
    })
    const refreshDecisions = () => {
      for (const [id, read] of projects) {
        const source = read.board?.stale ? undefined : read.board?.source
        if (source) loadDecisions(id, read, source)
        else loadBoard(id, read)
      }
    }
    let refreshOnShow = false
    const stopPolling = watchVisiblePolling(() => {
      visible = true
      if (updatePeerExpiry()) publishSnapshot()
      if (refreshOnShow) {
        refreshDecisions()
        refreshPeers()
      }
      refreshOnShow = true
      const decisionTimer = setInterval(refreshDecisions, DECISIONS_MS)
      const workTimer = setInterval(refreshPeers, BOARD_POLL_MS)
      return () => {
        visible = false
        clearPeerExpiry()
        clearInterval(decisionTimer)
        clearInterval(workTimer)
      }
    }, () => { refreshOnShow = true })
    return () => {
      active = false
      actions.current = undefined
      queue.cancel(visit)
      off()
      offBoards()
      stopPolling()
      setReads(emptyReads())
    }
  }, [enabled, boards, localId, queue])

  // Display-only changes to the overviews and nodes do not trigger reads.
  const topology = JSON.stringify([
    projects.map(project => [project.projectId, project.nodes.map(chip => [sourceKey(chip), chip.offline]).sort()]).sort(),
    nodes.map(node => [node.id, peerKey(node)]).sort(),
  ])
  useLayoutEffect(() => { actions.current?.sync() }, [topology])

  const errors: SourceError[] = []
  const snapshot: CrossProjectSnapshot = {
    localComputerId: localId,
    projects: enabled ? projects.map(project => {
      const read = reads.projects.get(project.projectId)
      const board = read?.board
      const source = board?.source ?? read?.decisions?.source ?? read?.sources[0]
      if (read?.boardError) errors.push(read.boardError)
      if (read?.decisionError) errors.push(read.decisionError)
      return {
        project,
        businessName: orgs?.find(org => org.id === (source?.orgId ?? project.orgId))?.name,
        sourceComputerId: source === undefined ? undefined : source.nodeId ?? localId,
        board: board && { tasks: board.snapshot.tasks, stale: board.stale },
        decisions: !board?.stale ? read?.decisions?.items : undefined,
      }
    }) : [],
    computers: enabled ? [
      { id: localId, name: localName, agents: bots, work },
      ...nodes.map(node => {
        const offline = !reachable(node)
        const peer = reads.peers.get(node.id)
        if (!offline && peer?.error) errors.push(peer.error)
        const team = teams[node.id]
        return {
          id: node.id, name: node.name, offline,
          agents: node.permissionEnded !== undefined ||
            (reads.blockedTeams.has(node.id) && reads.blockedTeams.get(node.id) === team) ? undefined : team?.bots,
          work: !offline && peer?.signature === peerKey(node) ? peer.work : undefined,
        }
      }),
    ] : [],
  }
  return { snapshot, refresh, errors }
}
