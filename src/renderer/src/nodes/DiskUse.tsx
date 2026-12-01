import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { diskFreeLine } from '../../../shared/computer-watch'
import type { NodeCleanup, NodeView } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import type { NodeLoads, NodeLoadStore } from './useNodeLoad'

function size(bytes: number): string {
  if (bytes >= 1e9) return `${Number((bytes / 1e9).toFixed(1))} GB`
  if (bytes >= 1e6) return `${Number((bytes / 1e6).toFixed(1))} MB`
  if (bytes >= 1e3) return `${Number((bytes / 1e3).toFixed(1))} KB`
  return `${bytes} B`
}

function request(id: string | undefined, action: 'start' | 'status'): Promise<NodeCleanup | null> {
  return id === undefined ? window.perkos.nodes.cleanUp(action) : window.perkos.nodes.call(id, 'nodes.cleanUp', [action])
}

function resultLine(result: NodeCleanup): string {
  if (result.status === 'running') return 'Cleaning up…'
  if (result.status === 'failed') return 'Cleanup could not finish.'
  const freed = result.freedBytes === undefined ? 'Space freed could not be measured.' : `${size(result.freedBytes)} freed.`
  return result.status === 'busy' ? `Cleanup paused while this computer is working. ${freed}` : freed
}

export function DiskUse({ store, node, fixture }: {
  store: NodeLoadStore
  node: NodeView | undefined
  fixture: NodeLoads | undefined
}) {
  const id = node?.id
  const live = useSyncExternalStore(store.subscribe, () => store.get(id))
  const load = fixture === undefined ? live : id === undefined ? fixture.local : fixture.linked[id]
  const disk = node?.state === 'offline' ? undefined : load?.latest
  const usage = disk?.diskUsage
  const onDevice = useOnDevice()
  const hint = useId()
  const denial = onDevice ? 'Open the PerkOS desktop app to run cleanup.'
    : node?.state === 'offline' ? 'This computer is offline.'
    : node?.permissionEnded !== undefined ? 'This link’s permission ended.'
    : node?.cleanupAllowed === false ? 'Allow cleanup for this link in Settings → Devices on that computer.'
    : node !== undefined && node.cleanupAllowed === undefined ? 'Cleanup is unavailable from this link.'
    : undefined
  const [result, setResult] = useState<NodeCleanup | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [statusError, setStatusError] = useState('')
  const error = startError || statusError

  useEffect(() => {
    if (denial !== undefined || starting || (id === undefined && !window.perkos.nodes.cleanUp)) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (): Promise<void> => {
      try {
        const next = await request(id, 'status')
        if (!active) return
        setResult(next)
        setStatusError('')
        if (next?.status === 'running') timer = setTimeout(() => void read(), 2000)
      } catch (failure) {
        if (active) setStatusError(failure instanceof Error ? failure.message : String(failure))
      }
    }
    void read()
    return () => { active = false; clearTimeout(timer) }
  }, [denial, id, starting])

  const clean = async (): Promise<void> => {
    setStarting(true)
    setStartError('')
    setStatusError('')
    try { setResult(await request(id, 'start')) }
    catch (failure) { setStartError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setStarting(false) }
  }

  return <section className="computer-disk" aria-label="Disk use">
    <div className="computer-disk-head">
      <strong>{disk?.diskFreeBytes === undefined ? 'Free disk space unavailable' : diskFreeLine(disk.diskFreeBytes, disk.diskTotalBytes)}</strong>
      <button type="button" className="ghost" disabled={denial !== undefined || starting || (result?.status === 'running' && !error)}
        aria-describedby={denial === undefined ? undefined : hint} onClick={() => void clean()}>Clean up now</button>
    </div>
    {usage === undefined ? <span>PerkOS disk use unavailable</span> : <>
      <strong>PerkOS uses {size(usage.worktreesBytes + usage.databaseBytes + usage.backupsBytes + usage.temporaryBytes)}</strong>
      <dl className="node-load-work">
        <div><dt>Task folders</dt><dd>{usage.worktrees === undefined ? '' : `${usage.worktrees} · `}{size(usage.worktreesBytes)}</dd></div>
        <div><dt>Database</dt><dd>{size(usage.databaseBytes)}</dd></div>
        <div><dt>Database copies</dt><dd>{size(usage.backupsBytes)}</dd></div>
        <div><dt>Temporary copies</dt><dd>{size(usage.temporaryBytes)}</dd></div>
      </dl>
    </>}
    {denial !== undefined ? <span id={hint}>{denial}</span>
      : error ? <span role="alert">{error}</span>
      : starting ? <span role="status">Starting cleanup…</span>
      : result !== null && <span role="status">{resultLine(result)}</span>}
  </section>
}
