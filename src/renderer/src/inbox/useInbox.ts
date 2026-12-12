import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { CoreEvent, NodeView } from '../../../shared/contract'
import type { BoardSnapshot } from '../../../shared/board-events'
import { BOARD_POLL_MS, BoardStore } from '../work/activity-store'
import { sameSnapshot } from '../snapshots'
import { watchWindowVisibility } from '../visible-polling'
import { readInbox, type InboxReadApi, type InboxSnapshot } from './readInbox'

const REFRESH_EVENTS = new Set<CoreEvent['type']>([
  'projects', 'coordination', 'plan', 'oplog',
  'turn/start', 'turn/approval', 'turn/message', 'turn/done', 'turn/revised', 'turn/error',
  'computer-name', 'activity/link',
])
const EMPTY: InboxSnapshot = { rows: [], unavailableComputers: [], unavailableNodeIds: [], homeReview: [] }
const REFRESH_DELAY_MS = 100

function affectsInbox(event: CoreEvent): boolean {
  // Board writes arrive separately, as do changes to plans and coordination.
  return REFRESH_EVENTS.has(event.type) && (event.type !== 'oplog' || !event.scope?.startsWith('project:'))
}

function nodeScopes(nodes: NodeView[]): string {
  return JSON.stringify(nodes.map(node => [node.id, node.name, node.state, node.linkedAt, node.permissionEnded]).sort())
}

function createInboxSource() {
  let snapshot = { ...EMPTY, loading: true }
  const listeners = new Set<() => void>()
  return {
    get: () => snapshot,
    set(next: typeof snapshot) {
      if (sameSnapshot(snapshot, next)) return
      snapshot = next
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function useInboxSelection<T>(source: ReturnType<typeof createInboxSource>, select: (snapshot: ReturnType<typeof source.get>) => T): T {
  const read = useMemo(() => {
    let previous: ReturnType<typeof source.get> | undefined
    let selection: T
    return () => {
      const next = source.get()
      if (previous !== next) {
        const selected = select(next)
        if (previous === undefined || !sameSnapshot(selection, selected)) selection = selected
        previous = next
      }
      return selection
    }
  }, [source, select])
  return useSyncExternalStore(source.subscribe, read)
}

export function useInboxSource(api: InboxReadApi = window.perkos, boardStore?: BoardStore) {
  const boards = useMemo(() => boardStore ?? new BoardStore(async (id, nodeId) => nodeId === undefined
    ? api.tasks.snapshot(id) : api.nodes.call<BoardSnapshot>(nodeId, 'tasks.snapshot', [id])), [api, boardStore])
  const source = useMemo(createInboxSource, [api, boards])
  const setSnapshot = source.set
  const requestRefresh = useRef<() => Promise<void>>(async () => {})
  const refresh = useCallback(() => requestRefresh.current(), [])

  useEffect(() => {
    let disposed = false
    let visible = false
    let wasVisible = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let proposalTimer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined
    let queued = false
    let urgent = false
    let lastRead = -Infinity
    let scopes: string | undefined
    let project: (() => InboxSnapshot) | undefined
    let waiters: (() => void)[] = []

    const finish = () => {
      const completed = waiters
      waiters = []
      completed.forEach(resolve => resolve())
    }
    const start = () => {
      timer = undefined
      if (disposed || !visible || active || !queued) return
      clearTimeout(proposalTimer)
      proposalTimer = undefined
      queued = false
      urgent = false
      lastRead = Date.now()
      const controller = new AbortController()
      active = controller
      void readInbox(api, boards, controller.signal).then(result => {
        if (!disposed && !controller.signal.aborted) {
          project = result
          setSnapshot({ ...project(), loading: false })
        }
      }, () => {
        if (!disposed && !controller.signal.aborted) {
          project = undefined
          setSnapshot({ ...EMPTY, loading: false, unavailableComputers: ['This computer'] })
        }
      }).finally(() => {
        active = undefined
        if (queued) arm()
        else finish()
      })
    }
    const arm = () => {
      if (!visible || active || timer !== undefined) return
      // Let the roster and permission events settle before reading after a scope change.
      const delay = urgent ? REFRESH_DELAY_MS : Math.max(REFRESH_DELAY_MS, lastRead + BOARD_POLL_MS - Date.now())
      timer = setTimeout(start, delay)
    }
    const schedule = (clear = false, immediate = clear) => {
      if (disposed) return
      queued = true
      if (immediate && !urgent) {
        urgent = true
        clearTimeout(timer)
        timer = undefined
      }
      // A previous reconciliation may incorporate records from a revoked peer.
      if (clear) {
        active?.abort()
        project = undefined
        setSnapshot({ ...EMPTY, loading: true })
      }
      // Routine events queue a follow-up instead of discarding every read while agents are active.
      arm()
    }
    requestRefresh.current = () => {
      if (!visible) {
        schedule(false, true)
        return Promise.resolve()
      }
      return new Promise(resolve => {
        waiters.push(resolve)
        schedule(false, true)
      })
    }

    const offBoards = boards.subscribeBoards((id, nodeId) => {
      if (!visible || project === undefined) return
      const next = project()
      setSnapshot({ ...next, loading: false })
      // A proposal can expire when its target changes, without a new chat event.
      if (next.rows.some(row => row.kind === 'proposal' && row.sourceNode === (nodeId ?? next.localId)
        && (row.project === undefined || row.project.id === id))) {
        proposalTimer ??= setTimeout(() => {
          proposalTimer = undefined
          schedule()
        }, BOARD_POLL_MS)
      }
    })
    const off = api.onEvent(event => {
      if (boardStore === undefined) {
        boards.handle(event)
      }
      if (event.type === 'nodes') {
        const next = nodeScopes(event.nodes)
        if (next !== scopes) schedule(true)
        scopes = next
      } else if (event.type === 'node/reset' || event.type === 'link/share' || event.type === 'account') {
        schedule(true)
      } else if (event.type === 'node/event') {
        if (event.event.type === 'link/share' || event.event.type === 'activity/link') schedule(true)
        else if (affectsInbox(event.event)) schedule()
      } else if (affectsInbox(event)) schedule()
    })
    const focus = () => schedule(false, true)
    window.addEventListener('focus', focus)
    const stopVisibility = watchWindowVisibility(window, isVisible => {
      visible = isVisible
      if (visible) {
        if (wasVisible) schedule(false, true)
        else {
          wasVisible = true
          queued = true
          start()
        }
        return
      }
      clearTimeout(timer)
      timer = undefined
      clearTimeout(proposalTimer)
      proposalTimer = undefined
      active?.abort()
      queued = true
      // Deferred reads pick up on restore. Release controls waiting on a refresh.
      finish()
    })
    return () => {
      disposed = true
      queued = false
      clearTimeout(timer)
      clearTimeout(proposalTimer)
      active?.abort()
      off()
      offBoards()
      stopVisibility()
      window.removeEventListener('focus', focus)
      requestRefresh.current = async () => {}
      finish()
    }
  }, [api, boards, boardStore, setSnapshot])

  return useMemo(() => ({ ...source, refresh }), [source, refresh])
}

export function useInbox(api: InboxReadApi = window.perkos, boardStore?: BoardStore) {
  const source = useInboxSource(api, boardStore)
  return { ...useSyncExternalStore(source.subscribe, source.get), refresh: source.refresh }
}
