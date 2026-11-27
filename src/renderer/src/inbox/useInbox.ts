import { useCallback, useEffect, useRef, useState } from 'react'
import type { CoreEvent, NodeView } from '../../../shared/contract'
import { readInbox, type InboxReadApi, type InboxSnapshot } from './readInbox'

const REFRESH_EVENTS = new Set<CoreEvent['type']>([
  'projects', 'tasks', 'tasks/delta', 'coordination', 'plan', 'oplog',
  'turn/start', 'turn/approval', 'turn/message', 'turn/done', 'turn/revised', 'turn/error',
  'computer-name', 'activity/link',
])
const EMPTY: InboxSnapshot = { rows: [], unavailableComputers: [], unavailableNodeIds: [] }
const REFRESH_DELAY_MS = 100

function nodeScopes(nodes: NodeView[]): string {
  return JSON.stringify(nodes.map(node => [node.id, node.name, node.state, node.linkedAt, node.permissionEnded]).sort())
}

export function useInbox(api: InboxReadApi = window.perkos) {
  const [snapshot, setSnapshot] = useState({ ...EMPTY, loading: true })
  const requestRefresh = useRef<() => Promise<void>>(async () => {})
  const refresh = useCallback(() => requestRefresh.current(), [])

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: AbortController | undefined
    let queued = false
    let scopes: string | undefined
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
      void readInbox(api, { signal: controller.signal }).then(result => {
        if (!disposed && !controller.signal.aborted) setSnapshot({ ...result, loading: false })
      }, () => {
        if (!disposed && !controller.signal.aborted) {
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
        setSnapshot({ ...EMPTY, loading: true })
      }
      // Routine events queue a follow-up instead of discarding every read while agents are active.
      if (!active && timer === undefined) timer = setTimeout(start, REFRESH_DELAY_MS)
    }
    requestRefresh.current = () => new Promise(resolve => {
      waiters.push(resolve)
      schedule()
    })

    const off = api.onEvent(event => {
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
      window.removeEventListener('focus', focus)
      requestRefresh.current = async () => {}
      finish()
    }
  }, [api])

  return { ...snapshot, refresh }
}
