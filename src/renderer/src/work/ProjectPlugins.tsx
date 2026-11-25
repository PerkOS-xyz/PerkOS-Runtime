import { useEffect, useState } from 'react'
import { parsePluginsLock, type PluginReviews, type PluginReview, type PluginReviewAction } from '../../../shared/plugin-api'

type Review = Exclude<PluginReview, { status: 'unavailable' }>
const policyText = { bundled: 'Bundled with the release', 'installed-by-person': 'Installed by you', 'not-allowed': 'Distribution prohibited' }

function pluginStatus(plugin: PluginReview): string {
  switch (plugin.status) {
    case 'unavailable': return `${plugin.reason}. Check the published desk lock and release asset.`
    case 'declined': return 'Declined for these seats.'
    case 'ready': return 'Tool requirements met.'
    case 'approved': return plugin.requirements.some(requirement => requirement.readiness)
      ? 'Tool requirements aren’t met.' : 'Tool requirements need checking.'
    default: return plugin.reason ?? 'Review required before detection.'
  }
}

export function ProjectPlugins({ projectId, lock, nodeId, localId, nodeName }: {
  projectId: string; lock: string; nodeId: string; localId: string; nodeName?: string
}) {
  const [state, setState] = useState<PluginReviews>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(true)
  const [selected, setSelected] = useState<Review>()

  async function request(action?: PluginReviewAction) {
    const result = nodeId === localId
      ? await window.perkos.desks.pluginReviews(projectId, lock, action)
      : await window.perkos.nodes.call<PluginReviews>(nodeId, 'desks.pluginReviews', action ? [projectId, lock, action] : [projectId, lock])
    if (result.node.id !== nodeId) throw new Error('The execution computer changed.')
    return result
  }

  useEffect(() => {
    let active = true
    void request().then(found => { if (active) setState(found) }, failure => {
      if (active) setError(String(failure))
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [projectId, lock, nodeId, localId])

  async function update(action?: PluginReviewAction) {
    setBusy(true)
    setError(undefined)
    try {
      setState(await request(action))
      setSelected(undefined)
    } catch (failure) {
      setError(String(failure))
      setState(undefined)
      setSelected(undefined)
    } finally {
      setBusy(false)
    }
  }

  const plugins = state?.plugins
  if (plugins?.length === 0 && !state?.seats?.length) return null
  const computer = state?.node.name ?? nodeName ?? nodeId

  return <section className="board-error" aria-label={`Desk plugins on ${computer}`}>
    {error && <div role="alert">
      {Object.entries(parsePluginsLock(lock).plugins).map(([id, pin]) =>
        <p key={id}>{id}@{typeof pin === 'string' ? pin : pin.version} on {computer} · Unavailable. {error} Open Runtime on that computer to check the pinned release.</p>)}
      <button type="button" className="ghost" disabled={busy} onClick={() => void update()}>Recheck</button>
    </div>}
    {busy && <p className="source" role="status">Checking desk plugins on {computer}…</p>}
    {state?.seats?.map(({ seat, agentName, capability, reason }) => <p className="source" key={`${seat}/${capability}`}>
      <strong>{agentName} ({seat})</strong> · {capability} · {reason ?? 'Ready'}
    </p>)}
    {plugins?.map(plugin => <div key={plugin.id}>
      <p className="source">
        <strong>{plugin.id}@{plugin.version}</strong> on {computer} · {pluginStatus(plugin)}
      </p>
      {plugin.status !== 'unavailable' && plugin.status !== 'review' && plugin.status !== 'declined' &&
        plugin.requirements.filter(requirement => requirement.readiness?.status !== 'ready').map(requirement => {
          const result = requirement.readiness
          const version = result && 'detectedVersion' in result ? result.detectedVersion : 'none'
          return <p key={requirement.id} className="source">
            {requirement.label} · {result?.status ?? 'unchecked'} · Expected {requirement.expected} · Detected {version}.
            {result && 'reason' in result && ` ${result.reason}`} {requirement.guidance || 'Use a supported computer or plugin release.'}
          </p>
        })}
      {plugin.status !== 'unavailable' && <button type="button" className="ghost" disabled={busy}
        onClick={() => setSelected(plugin)}>{plugin.status === 'review' ? 'Review plugin' : 'View plugin review'}</button>}
      {(plugin.status === 'unavailable' || plugin.status === 'approved' || plugin.status === 'blocked' || plugin.status === 'ready') &&
        <button type="button" className="ghost" disabled={busy} onClick={() => void update(plugin.status === 'approved' || plugin.status === 'ready'
          ? { kind: 'recheck', id: plugin.id, token: plugin.token }
          : { kind: 'recheck', id: plugin.id })}>Recheck</button>}
    </div>)}
    {selected && <dialog className="dialog" aria-label={`Review ${selected.id}@${selected.version}`}
      ref={element => { if (element && !element.open) element.showModal() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onCancel={event => { event.preventDefault(); if (!busy) setSelected(undefined) }}>
      <h2>{selected.id}@{selected.version}</h2>
      <p>Published by PerkOS-xyz · {computer} ({nodeId})</p>
      <p className="source">Release SHA-256 <code>{selected.sha256}</code></p>
      <p>{selected.license.name} · {policyText[selected.license.policy]}</p>
      <p>Capabilities · {selected.capabilities.join(', ')}</p>
      <p>Seat grants · {selected.grants.length ? selected.grants.map(grant =>
        `${grant.seat} (${grant.agentName}, ${grant.runtime}): ${grant.capabilities.join(', ')}`).join(', ') : 'None on this computer'}</p>
      <p>Mandatory environment settings</p>
      <pre className="work-text">{Object.keys(selected.settings.env).length ? JSON.stringify(selected.settings.env, null, 2) : 'None'}</pre>
      <p>Version probes{selected.probeFolder && <> in <code>{selected.probeFolder}</code></>}</p>
      <ul>{selected.requirements.map(requirement => <li key={requirement.id}>
        {requirement.label} · {requirement.expected}
        <pre className="work-text">{JSON.stringify([requirement.probe.executable, ...requirement.probe.args])}</pre>
        <p>{requirement.guidance || 'Use a supported computer or plugin release.'}</p>
      </li>)}</ul>
      <div className="dialog-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => setSelected(undefined)}>Close</button>
        {(selected.status === 'approved' || selected.status === 'ready') &&
          <button type="button" className="ghost" disabled={busy} onClick={() => void update({ kind: 'decline', id: selected.id, token: selected.token })}>Revoke approval</button>}
        {selected.status === 'declined' &&
          <button type="button" className="primary" disabled={busy} onClick={() => void update({ kind: 'approve', id: selected.id, token: selected.token })}>Approve and check</button>}
        {selected.status === 'review' && <>
          <button type="button" className="ghost" disabled={busy} onClick={() => void update({ kind: 'decline', id: selected.id, token: selected.token })}>Decline</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void update({ kind: 'approve', id: selected.id, token: selected.token })}>Approve and check</button>
        </>}
      </div>
    </dialog>}
  </section>
}
