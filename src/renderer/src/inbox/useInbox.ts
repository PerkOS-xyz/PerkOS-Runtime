import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CoreEvent, NodeView } from '../../../shared/contract'
import type { BoardSnapshot } from '../../../shared/board-events'
import { BoardStore } from '../work/activity-store'
import { readInbox, type InboxReadApi, type InboxSnapshot } from './readInbox'

const REFRESH_EVENTS = new Set<CoreEvent['type']>([
  'projects', 'coordination', 'plan', 'oplog',
  'turn/start', 'turn/approval', 'turn/message', 'turn/done', 'turn/revised', 'turn/error',
  'computer-name', 'activity/link',
])
const EMPTY: InboxSnapshot = { rows: [], unavailableComputers: [], unavailableNodeIds: [], homeReview: [] }
const REFRESH_DELAY_MS = 100

function nodeScopes(nodes: NodeView[]): string {
  return JSON.stringify(nodes.map(node => [node.id, node.name, node.state, node.linkedAt, node.permissionEnded]).sort())
}

export function useInbox(api: InboxReadApi = window.perkos, boardStore?: BoardStore) {
  const boards = useMemo(() => boardStore ?? new BoardStore(async (id, nodeId) => nodeId === undefined
    ? api.tasks.snapshot(id) : api.nodes.call<BoardSnapshot>(nodeId, 'tasks.snapshot', [id])), [api, boardStore])
  const [snapshot, setSnapshot] = useState({ ...EMPTY, loading: true })
  const requestRefresh = useRef<() => Promise<void>>(async () => {})
  const refresh = useCallback(() => requestRefresh.current(), [])

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined
    let queued = false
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
      if (disposed || active || !queued) return
      queued = false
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
        if (queued) schedule()
        else finish()
      })
    }
    const schedule = (clear = false) => {
      if (disposed) return
      queued = true
      // A previous reconciliation may incorporate records from a revoked peer.
      if (clear) {
        active?.abort()
        project = undefined
        setSnapshot({ ...EMPTY, loading: true })
      }
      // Routine events queue a follow-up instead of discarding every read while agents are active.
      if (!active && timer === undefined) timer = setTimeout(start, REFRESH_DELAY_MS)
    }
    requestRefresh.current = () => new Promise(resolve => {
      waiters.push(resolve)
      schedule()
    })

    const offBoards = boards.subscribeBoards(() => {
      if (project !== undefined) setSnapshot({ ...project(), loading: false })
    })
    const off = api.onEvent(event => {
      if (boardStore === undefined) {
        boards.handle(event)
        if (event.type === 'tasks' || event.type === 'tasks/delta') schedule()
      }
      if (event.type === 'nodes') {
        const next = nodeScopes(event.nodes)
        if (next !== scopes) schedule(true)
        scopes = next
      } else if (event.type === 'node/reset' || event.type === 'link/share' || event.type === 'account') {
        schedule(true)
      } else if (event.type === 'node/event') {
        if (event.event.type === 'link/share' || event.event.type === 'activity/link') schedule(true)
        else if (REFRESH_EVENTS.has(event.event.type)) schedule()
      } else if (REFRESH_EVENTS.has(event.type)) schedule()
    })
    const focus = () => schedule()
    window.addEventListener('focus', focus)
    queued = true
    start()
    return () => {
      disposed = true
      queued = false
      clearTimeout(timer)
      active?.abort()
      off()
      offBoards()
      window.removeEventListener('focus', focus)
      requestRefresh.current = async () => {}
      finish()
    }
  }, [api, boards, boardStore])

  return { ...snapshot, refresh }
}
