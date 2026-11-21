import { useEffect, useState } from 'react'
import type { BuilderLimit, BuilderStatus, NodeView } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import { builderLimitOptions } from '../settings/BuilderLimitSetting'
import { SettingRow, SettingSelect } from '../settings/SettingControls'

export function LinkedBuilderLimit({ node }: { node: NodeView }) {
  const onDevice = useOnDevice()
  const { id, state, permissionEnded, builderLimitEditable } = node
  const [limit, setLimit] = useState<BuilderLimit>()
  const [reading, setReading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const denial = state !== 'online' ? 'This computer is offline.'
    : permissionEnded !== undefined ? 'This link’s permission ended.'
    : builderLimitEditable === undefined ? 'This version does not support changing the limit from Nodes.'
    : !builderLimitEditable ? 'This link does not allow changing the builder limit.'
    : onDevice ? 'Change this limit from a linked desktop app.'
    : undefined

  useEffect(() => {
    if (state !== 'online' || permissionEnded !== undefined) return
    let active = true
    setReading(true)
    const read = async () => {
      try {
        const status = await window.perkos.nodes.call<BuilderStatus>(id, 'nodes.builderStatus')
        if (active) setLimit(status?.setting ?? status?.limit)
      } catch {
        // A link may withhold builder status, and older computers may not have it.
        if (active) setLimit(undefined)
      } finally {
        if (active) setReading(false)
      }
    }
    void read()
    return () => { active = false }
  }, [id, state, permissionEnded, builderLimitEditable])

  const save = async (value: string): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      const confirmed = await window.perkos.nodes.call<BuilderLimit>(id, 'nodes.setBuilderLimit', [value === 'auto' ? 'auto' : Number(value)])
      setLimit(confirmed)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }

  return <section aria-label="Builder limit">
    <SettingRow label="Builder limit" help={denial ?? (reading ? 'Waiting for the builder limit.' : limit === undefined
      ? 'The current limit is unavailable. You can still set a new limit.' : 'Builder runs allowed at once.')}>
      {denial === undefined
        ? <SettingSelect label="Builder limit" value={String(limit ?? '')} disabled={saving || reading}
            options={builderLimitOptions} onChange={value => void save(value)} />
        : <span>{limit === 'auto' ? 'Auto' : limit ?? 'Unavailable'}</span>}
    </SettingRow>
    {error && <p role="alert">Could not save the builder limit. {error}</p>}
  </section>
}
