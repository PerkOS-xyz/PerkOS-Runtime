import { useEffect, useState, useSyncExternalStore } from 'react'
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
  const canRead = node?.state !== 'offline' && node?.permissionEnded === undefined
  const disk = canRead ? load?.latest : undefined
  const usage = disk?.diskUsage
  const onDevice = useOnDevice()
  const canStart = !onDevice && node === undefined
  const [result, setResult] = useState<NodeCleanup | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [statusError, setStatusError] = useState('')
  const error = startError || statusError

  useEffect(() => {
    if (!canRead || starting || !window.perkos.nodes.cleanupStatus) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (): Promise<void> => {
      try {
        const next: NodeCleanup | null | undefined = id === undefined ? await window.perkos.nodes.cleanupStatus()
          : await window.perkos.nodes.call(id, 'nodes.cleanupStatus', [])
        if (!active) return
        setResult(next ?? null)
        setStatusError('')
        // Recurring reads stay ten seconds apart, also while a cleanup runs.
        if (next?.status === 'running' || id !== undefined) timer = setTimeout(() => void read(), 10_000)
      } catch (failure) {
        if (!active) return
        const message = failure instanceof Error ? failure.message : String(failure)
        if (id === undefined) setStatusError(message)
        else setResult(null)
        if (!/\b(?:unknown call|not allowed|no handler registered)\b/i.test(message)) timer = setTimeout(() => void read(), 10_000)
      }
    }
    void read()
    return () => { active = false; clearTimeout(timer) }
  }, [canRead, id, starting])

  const clean = async (): Promise<void> => {
    setStarting(true)
    setStartError('')
    setStatusError('')
    try { setResult(await window.perkos.nodes.cleanUp()) }
    catch (failure) { setStartError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setStarting(false) }
  }

  return <section className="computer-disk" aria-label="Disk use">
    <div className="computer-disk-head">
      <strong>{disk?.diskFreeBytes === undefined ? 'Free disk space unavailable' : diskFreeLine(disk.diskFreeBytes, disk.diskTotalBytes)}</strong>
      {canStart && <button type="button" className="ghost" disabled={starting || (result?.status === 'running' && !error)}
        onClick={() => void clean()}>Clean up now</button>}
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
    {node !== undefined && <span>Run Clean up now in PerkOS Runtime on that computer</span>}
    {onDevice && node === undefined && <span>Open the PerkOS desktop app to run cleanup.</span>}
    {error ? <span role="alert">{error}</span>
      : starting ? <span role="status">Starting cleanup…</span>
      : canRead && result !== null && <span role="status">{resultLine(result)}</span>}
  </section>
}
